import { GravityDir, PlayerAppearance, Vec3Tuple } from './types';

export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export type RoomStatus = 'waiting' | 'playing' | 'finished';

export interface MultiplayerMember {
  clientId: string;
  name: string;
  isHost: boolean;
  ready: boolean;
  connected: boolean;
  appearance: PlayerAppearance;
  score: number;
  finished: boolean;
  finishTime: number | null;
  deaths: number;
}

export interface MultiplayerRoom {
  code: string;
  status: RoomStatus;
  levelNumber: number;
  hostId: string;
  startedAt: number | null;
  winnerId: string | null;
  members: MultiplayerMember[];
}

export interface RemotePlayerSyncState {
  clientId: string;
  name: string;
  pos: Vec3Tuple;
  vel: Vec3Tuple;
  gravity: GravityDir;
  grounded: boolean;
  facingYaw: number;
  squash: number;
  appearance: PlayerAppearance;
  shieldActive?: boolean;
  timeFrozen?: boolean;
  dashActive?: boolean;
  dead?: boolean;
  score?: number;
  crystalsCollected?: number;
  ts: number;
}

export type MultiplayerGameEvent =
  | { kind: 'jump'; pos: Vec3Tuple; gravity: GravityDir }
  | { kind: 'gravity_shift'; pos: Vec3Tuple; gravity: GravityDir }
  | { kind: 'crystal'; crystalId: string; pos: Vec3Tuple }
  | { kind: 'respawn'; pos: Vec3Tuple; gravity: GravityDir; deaths: number }
  | { kind: 'finish'; elapsedTime: number; score: number; deaths: number; crystalsCollected: number };

export type ClientToServerMessage =
  | {
      type: 'create_room';
      name: string;
      appearance: PlayerAppearance;
      levelNumber?: number;
    }
  | {
      type: 'join_room';
      code: string;
      name: string;
      appearance: PlayerAppearance;
    }
  | { type: 'leave_room' }
  | { type: 'set_ready'; ready: boolean }
  | { type: 'update_profile'; name?: string; appearance?: PlayerAppearance }
  | { type: 'select_level'; levelNumber: number }
  | { type: 'start_game'; levelNumber?: number }
  | { type: 'return_to_lobby' }
  | { type: 'player_state'; state: Omit<RemotePlayerSyncState, 'clientId' | 'name'> }
  | { type: 'player_event'; event: MultiplayerGameEvent }
  | { type: 'ping'; ts: number };

export type ServerToClientMessage =
  | { type: 'welcome'; clientId: string }
  | { type: 'room_joined'; clientId: string; room: MultiplayerRoom }
  | { type: 'room_state'; room: MultiplayerRoom }
  | { type: 'left_room' }
  | { type: 'room_error'; code: string; message: string }
  | { type: 'game_started'; levelNumber: number; startedAt: number; room: MultiplayerRoom }
  | { type: 'returned_to_lobby'; room: MultiplayerRoom }
  | { type: 'peer_state'; state: RemotePlayerSyncState }
  | { type: 'peer_event'; clientId: string; name: string; event: MultiplayerGameEvent }
  | { type: 'peer_disconnected'; clientId: string; name: string; reason: 'left' | 'disconnected' }
  | { type: 'match_result'; room: MultiplayerRoom }
  | { type: 'pong'; ts: number; serverTs: number };
