import {
  ClientToServerMessage,
  ConnectionStatus,
  MultiplayerGameEvent,
  MultiplayerRoom,
  RemotePlayerSyncState,
  ServerToClientMessage,
} from './multiplayerTypes';
import { PlayerAppearance } from './types';

const PLAYER_NAME_KEY = 'gravyx_player_name';

export function getSavedPlayerName(): string {
  try {
    const existing = localStorage.getItem(PLAYER_NAME_KEY)?.trim();
    if (existing) return existing.slice(0, 18);
    const generated = `Pilot-${Math.floor(1000 + Math.random() * 9000)}`;
    localStorage.setItem(PLAYER_NAME_KEY, generated);
    return generated;
  } catch {
    return 'Pilot-1024';
  }
}

export function setSavedPlayerName(name: string): string {
  const cleaned = name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 18) || 'Pilot';
  try {
    localStorage.setItem(PLAYER_NAME_KEY, cleaned);
  } catch {
    // ignore storage errors
  }
  return cleaned;
}

export interface MultiplayerSnapshot {
  connectionStatus: ConnectionStatus;
  clientId: string | null;
  room: MultiplayerRoom | null;
  lastError: string | null;
  notice: string | null;
  latencyMs: number | null;
}

type SnapshotListener = (snap: MultiplayerSnapshot) => void;
type PeerStateListener = (state: RemotePlayerSyncState) => void;
type PeerEventListener = (ev: {
  clientId: string;
  name: string;
  event: MultiplayerGameEvent;
}) => void;
type GameStartListener = (payload: {
  levelNumber: number;
  startedAt: number;
  room: MultiplayerRoom;
}) => void;
type LobbyReturnListener = (room: MultiplayerRoom) => void;
type MatchResultListener = (room: MultiplayerRoom) => void;

function resolveWebSocketUrl(): string {
  const envUrl = import.meta.env.VITE_MULTIPLAYER_WS_URL;
  if (typeof envUrl === 'string' && envUrl.trim().length > 0) {
    return envUrl.trim();
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/multiplayer`;
}

class MultiplayerClient {
  private ws: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private manualDisconnect = false;
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempts = 0;

  private snapshot: MultiplayerSnapshot = {
    connectionStatus: 'disconnected',
    clientId: null,
    room: null,
    lastError: null,
    notice: null,
    latencyMs: null,
  };

  private listeners = new Set<SnapshotListener>();
  private peerStateListeners = new Set<PeerStateListener>();
  private peerEventListeners = new Set<PeerEventListener>();
  private gameStartListeners = new Set<GameStartListener>();
  private lobbyReturnListeners = new Set<LobbyReturnListener>();
  private matchResultListeners = new Set<MatchResultListener>();

  public getSnapshot(): MultiplayerSnapshot {
    return this.snapshot;
  }

  private setSnapshot(patch: Partial<MultiplayerSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((fn) => fn(this.snapshot));
  }

  public subscribe(fn: SnapshotListener): () => void {
    this.listeners.add(fn);
    fn(this.snapshot);
    return () => {
      this.listeners.delete(fn);
    };
  }

  public onPeerState(fn: PeerStateListener): () => void {
    this.peerStateListeners.add(fn);
    return () => {
      this.peerStateListeners.delete(fn);
    };
  }

  public onPeerEvent(fn: PeerEventListener): () => void {
    this.peerEventListeners.add(fn);
    return () => {
      this.peerEventListeners.delete(fn);
    };
  }

  public onGameStarted(fn: GameStartListener): () => void {
    this.gameStartListeners.add(fn);
    return () => {
      this.gameStartListeners.delete(fn);
    };
  }

  public onReturnedToLobby(fn: LobbyReturnListener): () => void {
    this.lobbyReturnListeners.add(fn);
    return () => {
      this.lobbyReturnListeners.delete(fn);
    };
  }

  public onMatchResult(fn: MatchResultListener): () => void {
    this.matchResultListeners.add(fn);
    return () => {
      this.matchResultListeners.delete(fn);
    };
  }

  public clearError() {
    if (this.snapshot.lastError) {
      this.setSnapshot({ lastError: null });
    }
  }

  public clearNotice() {
    if (this.snapshot.notice) {
      this.setSnapshot({ notice: null });
    }
  }

  public async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.snapshot.clientId) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.manualDisconnect = false;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.setSnapshot({
      connectionStatus: this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting',
      lastError: null,
    });

    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const url = resolveWebSocketUrl();
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        this.connectPromise = null;
        this.setSnapshot({
          connectionStatus: 'error',
          lastError: 'Unable to open WebSocket connection to multiplayer server.',
        });
        reject(new Error('WebSocket construction failed'));
        return;
      }

      this.ws = ws;

      const timeoutId = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          try {
            ws.close();
          } catch {
            // ignore
          }
          this.setSnapshot({
            connectionStatus: 'error',
            lastError: 'Timed out connecting to multiplayer server. Check your connection and retry.',
          });
          reject(new Error('Connection timeout'));
        }
      }, 6500);

      ws.onopen = () => {
        this.reconnectAttempts = 0;
        this.startHeartbeat();
      };

      ws.onmessage = (evt) => {
        let msg: ServerToClientMessage;
        try {
          msg = JSON.parse(String(evt.data)) as ServerToClientMessage;
        } catch {
          return;
        }

        if (msg.type === 'welcome') {
          this.setSnapshot({
            connectionStatus: 'connected',
            clientId: msg.clientId,
            lastError: null,
          });
          if (!settled) {
            settled = true;
            clearTimeout(timeoutId);
            this.connectPromise = null;
            resolve();
          }
          this.send({ type: 'ping', ts: performance.now() });
          return;
        }

        this.handleServerMessage(msg);
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timeoutId);
          this.connectPromise = null;
          this.setSnapshot({
            connectionStatus: 'error',
            lastError: 'Connection error reaching multiplayer server.',
          });
          reject(new Error('WebSocket error'));
        }
      };

      ws.onclose = () => {
        clearTimeout(timeoutId);
        this.stopHeartbeat();
        if (this.ws === ws) {
          this.ws = null;
        }
        this.connectPromise = null;

        if (!settled) {
          settled = true;
          reject(new Error('WebSocket closed before handshake'));
        }

        const hadRoom = Boolean(this.snapshot.room);
        this.setSnapshot({
          connectionStatus: this.manualDisconnect ? 'disconnected' : 'disconnected',
          clientId: null,
          room: null,
          latencyMs: null,
          lastError: !this.manualDisconnect && hadRoom
            ? 'Disconnected from server — the multiplayer room session ended.'
            : this.snapshot.lastError,
        });

        if (!this.manualDisconnect && this.reconnectAttempts < 3) {
          this.reconnectAttempts += 1;
          const delay = 1000 * this.reconnectAttempts;
          this.setSnapshot({ connectionStatus: 'reconnecting' });
          this.reconnectTimer = window.setTimeout(() => {
            this.reconnectTimer = null;
            void this.connect().catch(() => {
              // handled by snapshot state
            });
          }, delay);
        }
      };
    });

    return this.connectPromise;
  }

  public disconnect() {
    this.manualDisconnect = true;
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client disconnected');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connectPromise = null;
    this.setSnapshot({
      connectionStatus: 'disconnected',
      clientId: null,
      room: null,
      latencyMs: null,
    });
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.pingTimer = window.setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.send({ type: 'ping', ts: performance.now() });
      }
    }, 6000);
  }

  private stopHeartbeat() {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private send(msg: ClientToServerMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private handleServerMessage(msg: ServerToClientMessage) {
    switch (msg.type) {
      case 'pong': {
        const rtt = Math.max(1, Math.round(performance.now() - msg.ts));
        this.setSnapshot({ latencyMs: rtt });
        break;
      }
      case 'room_joined': {
        this.setSnapshot({
          clientId: msg.clientId,
          room: msg.room,
          lastError: null,
          notice: null,
        });
        break;
      }
      case 'room_state': {
        this.setSnapshot({
          room: msg.room,
          lastError: null,
        });
        break;
      }
      case 'left_room': {
        this.setSnapshot({
          room: null,
          lastError: null,
        });
        break;
      }
      case 'room_error': {
        this.setSnapshot({
          lastError: msg.message,
        });
        break;
      }
      case 'game_started': {
        this.setSnapshot({
          room: msg.room,
          lastError: null,
          notice: null,
        });
        this.gameStartListeners.forEach((fn) =>
          fn({
            levelNumber: msg.levelNumber,
            startedAt: msg.startedAt,
            room: msg.room,
          }),
        );
        break;
      }
      case 'returned_to_lobby': {
        this.setSnapshot({
          room: msg.room,
          lastError: null,
        });
        this.lobbyReturnListeners.forEach((fn) => fn(msg.room));
        break;
      }
      case 'peer_state': {
        this.peerStateListeners.forEach((fn) => fn(msg.state));
        break;
      }
      case 'peer_event': {
        this.peerEventListeners.forEach((fn) =>
          fn({
            clientId: msg.clientId,
            name: msg.name,
            event: msg.event,
          }),
        );
        break;
      }
      case 'peer_disconnected': {
        const verb = msg.reason === 'left' ? 'left the room' : 'disconnected';
        this.setSnapshot({
          notice: `${msg.name} ${verb}.`,
        });
        break;
      }
      case 'match_result': {
        this.setSnapshot({
          room: msg.room,
        });
        this.matchResultListeners.forEach((fn) => fn(msg.room));
        break;
      }
    }
  }

  public async createRoom(
    name: string,
    appearance: PlayerAppearance,
    levelNumber = 1,
  ): Promise<boolean> {
    try {
      await this.connect();
    } catch {
      return false;
    }
    this.clearError();
    this.clearNotice();
    return this.send({
      type: 'create_room',
      name: setSavedPlayerName(name),
      appearance,
      levelNumber,
    });
  }

  public async joinRoom(
    code: string,
    name: string,
    appearance: PlayerAppearance,
  ): Promise<boolean> {
    const cleanedCode = code.replace(/\D+/g, '').slice(0, 6);
    if (!/^\d{6}$/.test(cleanedCode)) {
      this.setSnapshot({
        lastError: 'Please enter a valid 6-digit Room Code.',
      });
      return false;
    }
    try {
      await this.connect();
    } catch {
      return false;
    }
    this.clearError();
    this.clearNotice();
    return this.send({
      type: 'join_room',
      code: cleanedCode,
      name: setSavedPlayerName(name),
      appearance,
    });
  }

  public leaveRoom() {
    this.send({ type: 'leave_room' });
    this.setSnapshot({ room: null, notice: null, lastError: null });
  }

  public setReady(ready: boolean) {
    this.send({ type: 'set_ready', ready });
  }

  public updateProfile(name: string, appearance: PlayerAppearance) {
    this.send({
      type: 'update_profile',
      name: setSavedPlayerName(name),
      appearance,
    });
  }

  public selectLevel(levelNumber: number) {
    this.send({ type: 'select_level', levelNumber });
  }

  public startGame(levelNumber?: number) {
    this.clearError();
    this.send({ type: 'start_game', levelNumber });
  }

  public returnToLobby() {
    this.send({ type: 'return_to_lobby' });
  }

  public sendPlayerState(state: Omit<RemotePlayerSyncState, 'clientId' | 'name'>) {
    this.send({ type: 'player_state', state });
  }

  public sendPlayerEvent(event: MultiplayerGameEvent) {
    this.send({ type: 'player_event', event });
  }
}

export const multiplayerClient = new MultiplayerClient();
