import http from 'http';
import { WebSocketServer } from 'ws';
import { pathToFileURL } from 'url';

const DEFAULT_PORT = Number(process.env.PORT || 3001);
const MAX_PLAYERS = 5;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const LIVERIES = [
  { id: 'red',    label: 'Red',    texture: 'car_you_red',      color: '#e03b31', number: '1' },
  { id: 'blue',   label: 'Blue',   texture: 'car_ace_blue',     color: '#2563eb', number: '7' },
  { id: 'yellow', label: 'Yellow', texture: 'car_blaze_yellow', color: '#f2b705', number: '4' },
  { id: 'green',  label: 'Green',  texture: 'car_moss_green',   color: '#2e8b57', number: '2' },
  { id: 'purple', label: 'Purple', texture: 'car_nova_purple',  color: '#7c3aed', number: '8' }
];

const AI_NAMES = ['ACE', 'BLAZE', 'MOSS', 'NOVA'];

const rooms = new Map();
let nextClientId = 1;

function makeRoomCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return `R${Date.now().toString(36).slice(-3).toUpperCase()}`;
}

function send(ws, msg) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(msg));
  }
}

function broadcast(room, msg, excludeId = null) {
  const data = JSON.stringify(msg);
  for (const p of room.players) {
    if (p.id !== excludeId && p.ws && p.ws.readyState === 1) {
      p.ws.send(data);
    }
  }
}

function pickUnusedLivery(room, preferredId = null) {
  const used = new Set(room.players.map((p) => p.liveryId));
  if (preferredId && !used.has(preferredId)) {
    const match = LIVERIES.find((l) => l.id === preferredId);
    if (match) return match;
  }
  return LIVERIES.find((l) => !used.has(l.id)) || LIVERIES[0];
}

function sanitizeRoomState(room) {
  return {
    type: 'room_state',
    code: room.code,
    hostId: room.hostId,
    status: room.status,
    trackId: room.trackId || 'forest',
    stageLength: room.stageLength || 'medium',
    laps: 1,
    difficulty: room.difficulty,
    includeAI: !!room.includeAI,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      slot: p.slot,
      liveryId: p.liveryId,
      color: p.color,
      texture: p.texture,
      number: p.number,
      platform: p.platform || 'web',
      isHost: p.id === room.hostId
    }))
  };
}

function buildRoster(room) {
  const roster = [];
  const usedLiveries = new Set();

  room.players.forEach((p, idx) => {
    p.slot = idx;
    usedLiveries.add(p.liveryId);
    roster.push({
      id: p.id,
      name: p.name,
      slot: idx,
      isHuman: true,
      color: p.color,
      texture: p.texture,
      number: p.number
    });
  });

  if (room.includeAI) {
    const availLiveries = LIVERIES.filter((l) => !usedLiveries.has(l.id));
    let aiIdx = 0;
    for (let slot = room.players.length; slot < MAX_PLAYERS; slot++) {
      const liv = availLiveries[aiIdx] || LIVERIES[slot % LIVERIES.length];
      const aiName = AI_NAMES[aiIdx % AI_NAMES.length];
      roster.push({
        id: `ai_${aiIdx}`,
        name: aiName,
        slot,
        isHuman: false,
        color: liv.color,
        texture: liv.texture,
        number: liv.number
      });
      aiIdx++;
    }
  }
  return roster;
}

export function startRaceServer(port = DEFAULT_PORT) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const path = (req.url || '/').split('?')[0];
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (path === '/' || path === '/health' || path === '/status') {
        let playerCount = 0;
        for (const r of rooms.values()) playerCount += r.players.length;
        res.writeHead(200);
        res.end(JSON.stringify({
          ok: true,
          game: 'Mini Rally Rush',
          service: 'worldwide-multiplayer-relay',
          rooms: rooms.size,
          players: playerCount,
          uptimeSec: Math.floor(process.uptime())
        }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
    });

    const wss = new WebSocketServer({ server });

    server.once('error', (err) => {
      reject(err);
    });
    wss.once('error', (err) => {
      reject(err);
    });

    server.listen(port, '0.0.0.0', () => {
      console.log(`Mini Rally Rush Relay Server listening on http/ws://0.0.0.0:${port}`);
      resolve({
        port,
        server,
        wss,
        close: () => {
          try { wss.close(); } catch { /* ignore */ }
          try { server.close(); } catch { /* ignore */ }
        }
      });
    });

    wss.on('connection', (ws) => {
  const clientId = `p_${nextClientId++}`;
  let currentRoom = null;

  send(ws, { type: 'welcome', id: clientId, liveries: LIVERIES });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'ping') {
      send(ws, { type: 'pong', t: msg.t });
      return;
    }

    if (msg.type === 'create_room') {
      leaveCurrent();
      const code = makeRoomCode();
      const liv = LIVERIES.find((l) => l.id === msg.liveryId) || LIVERIES[0];
      const player = {
        id: clientId,
        name: cleanName(msg.name, 'HOST'),
        slot: 0,
        liveryId: liv.id,
        color: liv.color,
        texture: liv.texture,
        number: liv.number,
        platform: ['win', 'android', 'web'].includes(msg.platform) ? msg.platform : 'web',
        ws
      };
      const room = {
        code,
        hostId: clientId,
        status: 'lobby',
        trackId: ['forest', 'snow', 'desert', 'coastal', 'grassland', 'city'].includes(msg.trackId) ? msg.trackId : 'forest',
        stageLength: ['short', 'medium', 'long'].includes(msg.stageLength) ? msg.stageLength : 'medium',
        laps: 1,
        difficulty: ['easy', 'normal', 'hard'].includes(msg.difficulty) ? msg.difficulty : 'normal',
        includeAI: msg.includeAI === true, // Disabled by default in multiplayer!
        players: [player]
      };
      rooms.set(code, room);
      currentRoom = room;
      send(ws, sanitizeRoomState(room));
      console.log(`[ROOM ${code}] Created by ${player.name} (${clientId})`);
      return;
    }

    if (msg.type === 'join_room') {
      leaveCurrent();
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        send(ws, { type: 'error', message: `Room "${code}" not found.` });
        return;
      }
      if (room.players.length >= MAX_PLAYERS) {
        send(ws, { type: 'error', message: `Room "${code}" is full (5/5).` });
        return;
      }
      if (room.status === 'racing') {
        send(ws, { type: 'error', message: `Room "${code}" is already racing. Wait for next start!` });
        return;
      }
      const liv = pickUnusedLivery(room, msg.liveryId);
      const player = {
        id: clientId,
        name: cleanName(msg.name, `P${room.players.length + 1}`),
        slot: room.players.length,
        liveryId: liv.id,
        color: liv.color,
        texture: liv.texture,
        number: liv.number,
        platform: ['win', 'android', 'web'].includes(msg.platform) ? msg.platform : 'web',
        ws
      };
      room.players.push(player);
      currentRoom = room;
      broadcast(room, sanitizeRoomState(room));
      console.log(`[ROOM ${code}] ${player.name} joined (${room.players.length}/${MAX_PLAYERS})`);
      return;
    }

    if (!currentRoom) return;

    if (msg.type === 'update_profile') {
      const p = currentRoom.players.find((pl) => pl.id === clientId);
      if (!p) return;
      if (msg.name) p.name = cleanName(msg.name, p.name);
      if (msg.liveryId) {
        const taken = currentRoom.players.some((pl) => pl.id !== clientId && pl.liveryId === msg.liveryId);
        const match = LIVERIES.find((l) => l.id === msg.liveryId);
        if (match && !taken) {
          p.liveryId = match.id;
          p.color = match.color;
          p.texture = match.texture;
          p.number = match.number;
        }
      }
      broadcast(currentRoom, sanitizeRoomState(currentRoom));
      return;
    }

    if (msg.type === 'update_settings' && currentRoom.hostId === clientId) {
      if (['forest', 'snow', 'desert', 'coastal', 'grassland', 'city'].includes(msg.trackId)) currentRoom.trackId = msg.trackId;
      if (['short', 'medium', 'long'].includes(msg.stageLength)) currentRoom.stageLength = msg.stageLength;
      if (['easy', 'normal', 'hard'].includes(msg.difficulty)) currentRoom.difficulty = msg.difficulty;
      if (typeof msg.includeAI === 'boolean') currentRoom.includeAI = msg.includeAI;
      broadcast(currentRoom, sanitizeRoomState(currentRoom));
      return;
    }

    if ((msg.type === 'start_race' || msg.type === 'restart_race') && currentRoom.hostId === clientId) {
      currentRoom.status = 'racing';
      const roster = buildRoster(currentRoom);
      const startAt = Date.now() + 3400;
      const trackSeed = Math.floor(Math.random() * 900000) + 100000;
      broadcast(currentRoom, {
        type: 'race_start',
        code: currentRoom.code,
        hostId: currentRoom.hostId,
        trackId: currentRoom.trackId || 'forest',
        stageLength: currentRoom.stageLength || 'medium',
        trackSeed,
        laps: 1,
        difficulty: currentRoom.difficulty,
        includeAI: !!currentRoom.includeAI,
        startAt,
        roster
      });
      const aiCount = currentRoom.includeAI ? Math.max(0, 5 - currentRoom.players.length) : 0;
      console.log(`[ROOM ${currentRoom.code}] Race started (${currentRoom.players.length} humans + ${aiCount} AI)`);
      return;
    }

    if (msg.type === 'return_lobby' && currentRoom.hostId === clientId) {
      currentRoom.status = 'lobby';
      broadcast(currentRoom, sanitizeRoomState(currentRoom));
      return;
    }

    if (msg.type === 'state') {
      broadcast(currentRoom, {
        type: 'player_state',
        id: clientId,
        s: msg.s
      }, clientId);
      return;
    }

    if (msg.type === 'ai_states' && currentRoom.hostId === clientId) {
      broadcast(currentRoom, {
        type: 'ai_states',
        list: msg.list
      }, clientId);
      return;
    }

    if (msg.type === 'water_splash') {
      broadcast(currentRoom, {
        type: 'water_splash',
        id: msg.id || clientId,
        x: msg.x,
        y: msg.y
      }, clientId);
      return;
    }
  });

  function leaveCurrent() {
    if (!currentRoom) return;
    const room = currentRoom;
    room.players = room.players.filter((p) => p.id !== clientId);
    if (room.players.length === 0) {
      rooms.delete(room.code);
      console.log(`[ROOM ${room.code}] Closed (empty)`);
    } else {
      if (room.hostId === clientId) {
        room.hostId = room.players[0].id;
      }
      broadcast(room, { type: 'player_left', id: clientId });
      broadcast(room, sanitizeRoomState(room));
    }
    currentRoom = null;
  }

  ws.on('close', leaveCurrent);
  ws.on('error', leaveCurrent);
    });
  });
}

function cleanName(raw, fallback) {
  const s = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9 _-]/g, '').slice(0, 12);
  return s || fallback;
}

// Allow running directly via `node server/race-server.js`
const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  startRaceServer(DEFAULT_PORT).catch((err) => {
    console.error('Failed to start Mini Rally Rush Relay Server:', err);
    process.exit(1);
  });
}
