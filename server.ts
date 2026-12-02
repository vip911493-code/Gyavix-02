import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type GravityDir = 'down' | 'up' | 'left' | 'right';
type RoomStatus = 'waiting' | 'playing' | 'finished';

interface PlayerAppearanceWire {
  skinId: string;
  armorId: string;
  effectId: string;
  primaryColorId: string;
  accentColorId: string;
}

interface Vec3Wire {
  x: number;
  y: number;
  z: number;
}

interface ServerMember {
  clientId: string;
  name: string;
  isHost: boolean;
  ready: boolean;
  connected: boolean;
  appearance: PlayerAppearanceWire;
  score: number;
  finished: boolean;
  finishTime: number | null;
  deaths: number;
}

interface ServerRoom {
  code: string;
  status: RoomStatus;
  levelNumber: number;
  hostId: string;
  startedAt: number | null;
  winnerId: string | null;
  members: ServerMember[];
  createdAt: number;
  lastActivityAt: number;
}

interface ClientSession {
  clientId: string;
  ws: WebSocket;
  roomCode: string | null;
  isAlive: boolean;
}

const DEFAULT_APPEARANCE_WIRE: PlayerAppearanceWire = {
  skinId: 'vanguard',
  armorId: 'standard-mk1',
  effectId: 'cryo-cyan',
  primaryColorId: 'skin-default',
  accentColorId: 'effect-default',
};

const PORT = Number(process.env.PORT) || 3000;
const MAX_PLAYERS_PER_ROOM = 2;

const clients = new Map<string, ClientSession>();
const rooms = new Map<string, ServerRoom>();

let nextClientSeq = 1;

function makeClientId(): string {
  nextClientSeq += 1;
  return `p_${Date.now().toString(36)}_${nextClientSeq}_${Math.random().toString(36).slice(2, 6)}`;
}

function sanitizeName(raw: unknown, fallback = 'Pilot'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 18);
  return cleaned.length > 0 ? cleaned : fallback;
}

function sanitizeAppearance(raw: unknown): PlayerAppearanceWire {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_APPEARANCE_WIRE };
  const obj = raw as Record<string, unknown>;
  return {
    skinId: typeof obj.skinId === 'string' ? obj.skinId : DEFAULT_APPEARANCE_WIRE.skinId,
    armorId: typeof obj.armorId === 'string' ? obj.armorId : DEFAULT_APPEARANCE_WIRE.armorId,
    effectId: typeof obj.effectId === 'string' ? obj.effectId : DEFAULT_APPEARANCE_WIRE.effectId,
    primaryColorId:
      typeof obj.primaryColorId === 'string'
        ? obj.primaryColorId
        : DEFAULT_APPEARANCE_WIRE.primaryColorId,
    accentColorId:
      typeof obj.accentColorId === 'string'
        ? obj.accentColorId
        : DEFAULT_APPEARANCE_WIRE.accentColorId,
  };
}

function clampLevelNumber(raw: unknown, fallback = 1): number {
  const n = typeof raw === 'number' ? Math.round(raw) : fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(100, n));
}

function generateUniqueRoomCode(): string {
  for (let attempt = 0; attempt < 200; attempt++) {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    if (!rooms.has(code)) return code;
  }
  // Fallback scan if dense
  for (let codeNum = 100000; codeNum <= 999999; codeNum++) {
    const code = String(codeNum);
    if (!rooms.has(code)) return code;
  }
  return String(Math.floor(100000 + Math.random() * 900000));
}

function serializeRoom(room: ServerRoom) {
  return {
    code: room.code,
    status: room.status,
    levelNumber: room.levelNumber,
    hostId: room.hostId,
    startedAt: room.startedAt,
    winnerId: room.winnerId,
    members: room.members.map((m) => ({ ...m })),
  };
}

function sendJson(ws: WebSocket, payload: unknown) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoom(room: ServerRoom, payload: unknown, excludeClientId?: string) {
  const text = JSON.stringify(payload);
  for (const m of room.members) {
    if (excludeClientId && m.clientId === excludeClientId) continue;
    const client = clients.get(m.clientId);
    if (client && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(text);
    }
  }
}

function removeClientFromRoom(session: ClientSession, reason: 'left' | 'disconnected') {
  const code = session.roomCode;
  if (!code) return;
  session.roomCode = null;

  const room = rooms.get(code);
  if (!room) return;

  const idx = room.members.findIndex((m) => m.clientId === session.clientId);
  if (idx === -1) return;

  const [removed] = room.members.splice(idx, 1);
  room.lastActivityAt = Date.now();

  if (room.members.length === 0) {
    rooms.delete(code);
    return;
  }

  // Promote remaining player to host if host left
  if (room.hostId === session.clientId) {
    room.hostId = room.members[0].clientId;
  }
  room.members.forEach((m, i) => {
    m.isHost = m.clientId === room.hostId || (i === 0 && !room.hostId);
  });

  // If a match was active and peer left, return room safely to waiting lobby state
  if (room.status === 'playing') {
    room.status = 'waiting';
    room.startedAt = null;
    room.winnerId = null;
    room.members.forEach((m) => {
      m.ready = false;
      m.finished = false;
      m.finishTime = null;
      m.score = 0;
      m.deaths = 0;
    });
  }

  broadcastRoom(room, {
    type: 'peer_disconnected',
    clientId: removed.clientId,
    name: removed.name,
    reason,
  });
  broadcastRoom(room, {
    type: 'room_state',
    room: serializeRoom(room),
  });
}

function handleMessage(session: ClientSession, rawText: string) {
  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object') return;
    msg = parsed as Record<string, unknown>;
  } catch {
    sendJson(session.ws, {
      type: 'room_error',
      code: 'BAD_MESSAGE',
      message: 'Invalid multiplayer message payload.',
    });
    return;
  }

  const type = typeof msg.type === 'string' ? msg.type : '';

  if (type === 'ping') {
    sendJson(session.ws, {
      type: 'pong',
      ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
      serverTs: Date.now(),
    });
    return;
  }

  if (type === 'create_room') {
    removeClientFromRoom(session, 'left');
    const code = generateUniqueRoomCode();
    const levelNumber = clampLevelNumber(msg.levelNumber, 1);
    const member: ServerMember = {
      clientId: session.clientId,
      name: sanitizeName(msg.name, 'Host Pilot'),
      isHost: true,
      ready: false,
      connected: true,
      appearance: sanitizeAppearance(msg.appearance),
      score: 0,
      finished: false,
      finishTime: null,
      deaths: 0,
    };
    const now = Date.now();
    const room: ServerRoom = {
      code,
      status: 'waiting',
      levelNumber,
      hostId: session.clientId,
      startedAt: null,
      winnerId: null,
      members: [member],
      createdAt: now,
      lastActivityAt: now,
    };
    rooms.set(code, room);
    session.roomCode = code;

    const snapshot = serializeRoom(room);
    sendJson(session.ws, {
      type: 'room_joined',
      clientId: session.clientId,
      room: snapshot,
    });
    sendJson(session.ws, {
      type: 'room_state',
      room: snapshot,
    });
    return;
  }

  if (type === 'join_room') {
    const code = typeof msg.code === 'string' ? msg.code.trim() : '';
    if (!/^\d{6}$/.test(code)) {
      sendJson(session.ws, {
        type: 'room_error',
        code: 'INVALID_ROOM_CODE',
        message: 'Please enter a valid 6-digit Room Code.',
      });
      return;
    }

    const room = rooms.get(code);
    if (!room) {
      sendJson(session.ws, {
        type: 'room_error',
        code: 'ROOM_NOT_FOUND',
        message: `Room ${code} was not found. Check the code or create a new room.`,
      });
      return;
    }

    if (room.status !== 'waiting') {
      sendJson(session.ws, {
        type: 'room_error',
        code: 'MATCH_IN_PROGRESS',
        message: 'That room already has a match in progress.',
      });
      return;
    }

    const alreadyInRoom = room.members.some((m) => m.clientId === session.clientId);
    if (!alreadyInRoom && room.members.length >= MAX_PLAYERS_PER_ROOM) {
      sendJson(session.ws, {
        type: 'room_error',
        code: 'ROOM_FULL',
        message: `Room ${code} is full (2/2 players already connected).`,
      });
      return;
    }

    if (!alreadyInRoom) {
      removeClientFromRoom(session, 'left');
      const member: ServerMember = {
        clientId: session.clientId,
        name: sanitizeName(msg.name, 'Pilot 2'),
        isHost: false,
        ready: false,
        connected: true,
        appearance: sanitizeAppearance(msg.appearance),
        score: 0,
        finished: false,
        finishTime: null,
        deaths: 0,
      };
      room.members.push(member);
      session.roomCode = code;
    }

    room.lastActivityAt = Date.now();
    const snapshot = serializeRoom(room);
    sendJson(session.ws, {
      type: 'room_joined',
      clientId: session.clientId,
      room: snapshot,
    });
    broadcastRoom(room, {
      type: 'room_state',
      room: snapshot,
    });
    return;
  }

  if (type === 'leave_room') {
    removeClientFromRoom(session, 'left');
    sendJson(session.ws, { type: 'left_room' });
    return;
  }

  const room = session.roomCode ? rooms.get(session.roomCode) : undefined;
  if (!room) {
    sendJson(session.ws, {
      type: 'room_error',
      code: 'NOT_IN_ROOM',
      message: 'You are not connected to an active multiplayer room.',
    });
    return;
  }

  const member = room.members.find((m) => m.clientId === session.clientId);
  if (!member) return;
  room.lastActivityAt = Date.now();

  if (type === 'set_ready') {
    if (room.status !== 'waiting') return;
    member.ready = Boolean(msg.ready);
    broadcastRoom(room, { type: 'room_state', room: serializeRoom(room) });
    return;
  }

  if (type === 'update_profile') {
    if (typeof msg.name === 'string') {
      member.name = sanitizeName(msg.name, member.name);
    }
    if (msg.appearance) {
      member.appearance = sanitizeAppearance(msg.appearance);
    }
    broadcastRoom(room, { type: 'room_state', room: serializeRoom(room) });
    return;
  }

  if (type === 'select_level') {
    if (room.hostId !== session.clientId) {
      sendJson(session.ws, {
        type: 'room_error',
        code: 'HOST_ONLY',
        message: 'Only the room host can change the sector.',
      });
      return;
    }
    if (room.status !== 'waiting') return;
    room.levelNumber = clampLevelNumber(msg.levelNumber, room.levelNumber);
    broadcastRoom(room, { type: 'room_state', room: serializeRoom(room) });
    return;
  }

  if (type === 'start_game') {
    if (room.hostId !== session.clientId) {
      sendJson(session.ws, {
        type: 'room_error',
        code: 'HOST_ONLY',
        message: 'Only the room host can start the match.',
      });
      return;
    }
    if (room.members.length < MAX_PLAYERS_PER_ROOM) {
      sendJson(session.ws, {
        type: 'room_error',
        code: 'NEED_TWO_PLAYERS',
        message: 'Invite a friend with the 6-digit Room Code — 2 players are required to start.',
      });
      return;
    }
    const allReady = room.members.every((m) => m.ready && m.connected);
    if (!allReady) {
      sendJson(session.ws, {
        type: 'room_error',
        code: 'PLAYERS_NOT_READY',
        message: 'Both players must click Ready before starting.',
      });
      return;
    }

    if (typeof msg.levelNumber === 'number') {
      room.levelNumber = clampLevelNumber(msg.levelNumber, room.levelNumber);
    }
    room.status = 'playing';
    room.startedAt = Date.now();
    room.winnerId = null;
    for (const m of room.members) {
      m.score = 0;
      m.finished = false;
      m.finishTime = null;
      m.deaths = 0;
    }

    const snapshot = serializeRoom(room);
    broadcastRoom(room, {
      type: 'game_started',
      levelNumber: room.levelNumber,
      startedAt: room.startedAt,
      room: snapshot,
    });
    return;
  }

  if (type === 'return_to_lobby') {
    room.status = 'waiting';
    room.startedAt = null;
    room.winnerId = null;
    for (const m of room.members) {
      m.ready = false;
      m.finished = false;
      m.finishTime = null;
      m.score = 0;
      m.deaths = 0;
    }
    const snapshot = serializeRoom(room);
    broadcastRoom(room, { type: 'returned_to_lobby', room: snapshot });
    broadcastRoom(room, { type: 'room_state', room: snapshot });
    return;
  }

  if (type === 'player_state') {
    if (room.status !== 'playing' || !msg.state || typeof msg.state !== 'object') return;
    const raw = msg.state as Record<string, unknown>;
    const pos = raw.pos as Vec3Wire | undefined;
    const vel = raw.vel as Vec3Wire | undefined;
    const gravity = raw.gravity as GravityDir | undefined;
    if (
      !pos ||
      typeof pos.x !== 'number' ||
      typeof pos.y !== 'number' ||
      typeof pos.z !== 'number'
    ) {
      return;
    }

    const relayed = {
      clientId: member.clientId,
      name: member.name,
      pos: { x: pos.x, y: pos.y, z: pos.z },
      vel:
        vel && typeof vel.x === 'number' && typeof vel.y === 'number' && typeof vel.z === 'number'
          ? { x: vel.x, y: vel.y, z: vel.z }
          : { x: 0, y: 0, z: 0 },
      gravity:
        gravity === 'down' || gravity === 'up' || gravity === 'left' || gravity === 'right'
          ? gravity
          : 'down',
      grounded: Boolean(raw.grounded),
      facingYaw: typeof raw.facingYaw === 'number' ? raw.facingYaw : Math.PI / 2,
      squash: typeof raw.squash === 'number' ? raw.squash : 1,
      appearance: raw.appearance ? sanitizeAppearance(raw.appearance) : member.appearance,
      shieldActive: Boolean(raw.shieldActive),
      timeFrozen: Boolean(raw.timeFrozen),
      dashActive: Boolean(raw.dashActive),
      dead: Boolean(raw.dead),
      score: typeof raw.score === 'number' ? raw.score : member.score,
      crystalsCollected: typeof raw.crystalsCollected === 'number' ? raw.crystalsCollected : 0,
      ts: typeof raw.ts === 'number' ? raw.ts : Date.now(),
    };

    if (typeof raw.score === 'number') {
      member.score = raw.score;
    }

    broadcastRoom(
      room,
      {
        type: 'peer_state',
        state: relayed,
      },
      session.clientId,
    );
    return;
  }

  if (type === 'player_event') {
    if (!msg.event || typeof msg.event !== 'object') return;
    const ev = msg.event as Record<string, unknown>;
    const kind = typeof ev.kind === 'string' ? ev.kind : '';

    if (kind === 'finish' && room.status === 'playing') {
      member.finished = true;
      member.finishTime =
        typeof ev.elapsedTime === 'number' ? Math.max(0, ev.elapsedTime) : null;
      member.score = typeof ev.score === 'number' ? ev.score : member.score;
      member.deaths = typeof ev.deaths === 'number' ? ev.deaths : member.deaths;
      if (!room.winnerId) {
        room.winnerId = member.clientId;
      }

      broadcastRoom(
        room,
        {
          type: 'peer_event',
          clientId: member.clientId,
          name: member.name,
          event: ev,
        },
        session.clientId,
      );

      if (room.members.every((m) => m.finished)) {
        room.status = 'finished';
        broadcastRoom(room, { type: 'match_result', room: serializeRoom(room) });
      }
      broadcastRoom(room, { type: 'room_state', room: serializeRoom(room) });
      return;
    }

    broadcastRoom(
      room,
      {
        type: 'peer_event',
        clientId: member.clientId,
        name: member.name,
        event: ev,
      },
      session.clientId,
    );
  }
}

async function startServer() {
  const app = express();
  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      rooms: rooms.size,
      clients: clients.size,
    });
  });

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws) => {
    const clientId = makeClientId();
    const session: ClientSession = {
      clientId,
      ws,
      roomCode: null,
      isAlive: true,
    };
    clients.set(clientId, session);
    sendJson(ws, { type: 'welcome', clientId });

    ws.on('pong', () => {
      session.isAlive = true;
    });

    ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      handleMessage(session, text);
    });

    ws.on('close', () => {
      clients.delete(clientId);
      removeClientFromRoom(session, 'disconnected');
    });

    ws.on('error', () => {
      clients.delete(clientId);
      removeClientFromRoom(session, 'disconnected');
    });
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const pathname = (req.url || '').split('?')[0];
    if (pathname === '/ws/multiplayer') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } else {
      socket.destroy();
    }
  });

  // Periodic WebSocket heartbeat and stale room garbage collection
  const heartbeatInterval = setInterval(() => {
    for (const [id, session] of clients.entries()) {
      if (!session.isAlive) {
        clients.delete(id);
        removeClientFromRoom(session, 'disconnected');
        session.ws.terminate();
        continue;
      }
      session.isAlive = false;
      if (session.ws.readyState === WebSocket.OPEN) {
        session.ws.ping();
      }
    }

    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const [code, room] of rooms.entries()) {
      if (room.members.length === 0 || room.lastActivityAt < cutoff) {
        rooms.delete(code);
      }
    }
  }, 15000);

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(__dirname, 'dist');

  if (!isProd || !fs.existsSync(distDir)) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`GRAVYX server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
