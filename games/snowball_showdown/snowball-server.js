const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = 3000;
const HTML_PATH = path.join(__dirname, 'index.html');

const server = http.createServer((req, res) => {
  console.log(`[HTTP] ${new Date().toISOString()} ${req.url} from ${req.socket.remoteAddress}`);
  if (req.url === '/' || req.url === '/index.html') {
    try {
      const html = fs.readFileSync(HTML_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch (e) {
      res.writeHead(500); res.end('Server error');
    }
  } else {
    res.writeHead(404); res.end('Not found');
  }
});

const wss = new WebSocketServer({ server });
const rooms = new Map();

function genId(len) { return Math.random().toString(36).substring(2, 2 + len).toUpperCase(); }
function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(room, obj, exceptWs) {
  for (const p of room.players.values()) {
    if (p.ws !== exceptWs && p.ws.readyState === 1) send(p.ws, obj);
  }
}
function playerList(room) {
  return [...room.players.values()].map(p => ({
    id: p.id, name: p.name, kills: p.kills, deaths: p.deaths,
    team: p.team, isHost: p.id === room.hostId, alive: p.alive,
    isInfected: p.isInfected || false
  }));
}
function sendRoster(room) { broadcast(room, { type: 'roster', players: playerList(room) }); }
function assignTeam(room) {
  if (room.mode !== 'teams') return 0;
  let c1 = 0, c2 = 0;
  for (const p of room.players.values()) { if (p.team === 1) c1++; else if (p.team === 2) c2++; }
  return c1 <= c2 ? 1 : 2;
}
function checkWin(room) {
  if (room.state !== 'playing') return;
  if (room.mode === 'teams') {
    const tk = { 1: 0, 2: 0 };
    for (const p of room.players.values()) tk[p.team] += p.kills;
    for (const t of [1, 2]) {
      if (tk[t] >= room.killTarget) {
        broadcast(room, { type: 'win', team: t });
        room.state = 'ended';
        return;
      }
    }
  } else if (room.mode === 'survival') {
    // survival: win checked via timer and infection state
    checkSurvivalWin(room);
  } else {
    for (const p of room.players.values()) {
      if (p.kills >= room.killTarget) {
        broadcast(room, { type: 'win', winnerId: p.id, winnerName: p.name });
        room.state = 'ended';
        return;
      }
    }
  }
}

function checkSurvivalWin(room) {
  if (room.state !== 'playing') return;
  const now = Date.now();
  const elapsed = now - room.survivalStart;
  const remaining = Math.max(0, room.survivalDuration - elapsed);
  // broadcast timer update every second
  if (!room.lastTimerBroadcast || now - room.lastTimerBroadcast > 1000) {
    room.lastTimerBroadcast = now;
    broadcast(room, { type: 'survivalTimer', remaining: Math.ceil(remaining/1000) });
  }
  // count infected vs humans
  let humans = 0, infected = 0;
  for (const p of room.players.values()) { if (p.isInfected) infected++; else humans++; }
  if (humans === 0) {
    // all infected — first snowman wins
    const pz = room.players.get(room.patientZeroId);
    broadcast(room, { type: 'win', winnerId: room.patientZeroId, winnerName: pz ? pz.name : 'Snowman', survivalResult: 'snowman' });
    room.state = 'ended';
    return;
  }
  if (remaining <= 0) {
    // humans survived
    broadcast(room, { type: 'win', survivalResult: 'humans' });
    room.state = 'ended';
    return;
  }
}

wss.on('connection', (ws, req) => {
  let me = null, room = null;
  console.log(`[WS] connect from ${req && req.socket ? req.socket.remoteAddress : '?'} origin=${req && req.headers.origin ? req.headers.origin : '-'} host=${req && req.headers.host ? req.headers.host : '-'}`);

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type !== 'pstate' && m.type !== 'state' && m.type !== 'snowball' && m.type !== 'wallHit') {
      console.log(`[WS] msg ${m.type}${m.roomId ? ' room=' + m.roomId : ''} from ${me ? me.name : 'unknown'}`);
    }

    switch (m.type) {
      case 'create': {
        const rid = genId(5);
        const pid = genId(8);
        room = { id: rid, hostId: pid, players: new Map(),
                 mode: m.mode || 'ffa', killTarget: m.killTarget || 10,
                 snowmenCount: m.snowmenCount || 0,
                 botsTeam1: m.botsTeam1 || 0, botsTeam2: m.botsTeam2 || 0,
                 state: 'lobby' };
        rooms.set(rid, room);
        me = { id: pid, name: m.name || 'Host', ws, kills: 0, deaths: 0,
               team: 0, alive: true, respawnAt: 0, health: 100, ammo: 0,
               isInfected: false,
               pos: [0,1.7,10], yaw: 0, pitch: 0 };
        room.players.set(pid, me);
        send(ws, { type: 'joined', roomId: rid, playerId: pid, isHost: true,
                   mode: room.mode, killTarget: room.killTarget, snowmenCount: room.snowmenCount,
                   botsTeam1: room.botsTeam1, botsTeam2: room.botsTeam2 });
        sendRoster(room);
        break;
      }
      case 'join': {
        const r = rooms.get(m.roomId);
        if (!r) { send(ws, { type: 'error', message: 'Room not found' }); return; }
        if (r.state !== 'lobby') { send(ws, { type: 'error', message: 'Game in progress' }); return; }
        room = r;
        const pid = genId(8);
        me = { id: pid, name: m.name || 'Player', ws, kills: 0, deaths: 0,
               team: 0, alive: true, respawnAt: 0, health: 100, ammo: 0,
               isInfected: false,
               pos: [0,1.7,10], yaw: 0, pitch: 0 };
        room.players.set(pid, me);
        send(ws, { type: 'joined', roomId: m.roomId, playerId: pid, isHost: false,
                   mode: room.mode, killTarget: room.killTarget, snowmenCount: room.snowmenCount,
                   botsTeam1: room.botsTeam1, botsTeam2: room.botsTeam2 });
        sendRoster(room);
        break;
      }
      case 'config':
      case 'setConfig': {
        if (!room || me.id !== room.hostId) return;
        room.mode = m.mode; room.killTarget = m.killTarget;
        if (m.botsTeam1 !== undefined) room.botsTeam1 = m.botsTeam1;
        if (m.botsTeam2 !== undefined) room.botsTeam2 = m.botsTeam2;
        room.snowmenCount = (room.botsTeam1 || 0) + (room.botsTeam2 || 0);
        broadcast(room, { type: 'config', mode: room.mode, killTarget: room.killTarget, snowmenCount: room.snowmenCount,
                          botsTeam1: room.botsTeam1, botsTeam2: room.botsTeam2 });
        sendRoster(room);
        break;
      }
      case 'setTeam':
      case 'team': {
        if (!room || !me) return;
        me.team = m.team;
        sendRoster(room);
        break;
      }
      case 'start': {
        if (!room || me.id !== room.hostId) return;
        room.state = 'playing';
        // auto-assign teams for players who haven't chosen (team 0) in teams mode
        if (room.mode === 'teams') {
          for (const p of room.players.values()) {
            if (p.team === 0) {
              let c1 = 0, c2 = 0;
              for (const pp of room.players.values()) { if (pp.team === 1) c1++; else if (pp.team === 2) c2++; }
              p.team = c1 <= c2 ? 1 : 2;
            }
          }
        }
        // survival mode: pick patient zero, start timer
        if (room.mode === 'survival') {
          const ids = [...room.players.keys()];
          room.patientZeroId = ids[Math.floor(Math.random() * ids.length)];
          room.survivalStart = Date.now();
          room.survivalDuration = 180000; // 3 minutes
          room.lastTimerBroadcast = 0;
          for (const p of room.players.values()) {
            p.kills = 0; p.deaths = 0; p.alive = true; p.health = 100;
            p.isInfected = (p.id === room.patientZeroId);
          }
          broadcast(room, { type: 'start', patientZeroId: room.patientZeroId });
          sendRoster(room);
        } else {
          for (const p of room.players.values()) { p.kills = 0; p.deaths = 0; p.alive = true; p.health = 100; }
          broadcast(room, { type: 'start' });
          sendRoster(room);
        }
        break;
      }
      case 'returnLobby': {
        if (!room || me.id !== room.hostId) return;
        room.state = 'lobby';
        for (const p of room.players.values()) { p.kills = 0; p.deaths = 0; p.alive = true; p.isInfected = false; }
        broadcast(room, { type: 'returnLobby' });
        sendRoster(room);
        break;
      }
      case 'state':
      case 'pstate': {
        if (!room || !me) return;
        me.pos = m.pos; me.yaw = m.yaw; me.alive = m.alive !== undefined ? m.alive : true;
        broadcast(room, { type: 'pstate', id: me.id, pos: m.pos, yaw: m.yaw, alive: me.alive }, ws);
        break;
      }
      case 'snowball': {
        if (!room || !me) return;
        broadcast(room, { type: 'snowball', from: me.id, pos: m.pos, vel: m.vel, infected: room.mode==='survival' && me.isInfected, ballId: m.ballId || null }, ws);
        break;
      }
      case 'magnetCatch': {
        // a victim magnetized one of my snowballs — tell the thrower to remove it so no hit registers
        if (!room || !me) return;
        const owner = m.ownerId ? room.players.get(m.ownerId) : null;
        if (owner && owner.id !== me.id) send(owner.ws, { type: 'magnetCatch', ballId: m.ballId, caughtBy: me.id });
        break;
      }
      case 'hit': {
        if (!room || !me) return;
        const tgt = room.players.get(m.targetId);
        if (!tgt || !tgt.alive) return;
        // survival mode: only infected players can affect others (conversion)
        // In survival, the victim sends the hit (detected locally), so attacker is m.attackerId
        if (room.mode === 'survival') {
          const attacker = m.attackerId ? room.players.get(m.attackerId) : me;
          if (!attacker || !attacker.isInfected) return; // attacker must be infected
          if (tgt.isInfected) return; // can't infect an already-infected player
          // infected hits convert instantly, no damage/respawn
          tgt.isInfected = true;
          tgt.alive = false; // brief down state for conversion animation
          broadcast(room, { type: 'convert', victimId: tgt.id, killerId: attacker.id, killerName: attacker.name });
          sendRoster(room);
          // respawn as infected after 2s
          setTimeout(() => {
            if (room && room.state === 'playing' && room.players.has(tgt.id)) {
              tgt.alive = true; tgt.health = 100;
              broadcast(room, { type: 'respawn', id: tgt.id, asInfected: true });
            }
          }, 2000);
          checkSurvivalWin(room);
          return;
        }
        // snow launch volley cap: max 50% of the victim's health per volley
        if (m.snowLaunch) {
          const key = me.id + '_' + tgt.id;
          const now = Date.now();
          if (!room.snowVolley || room.snowVolley.key !== key || now - room.snowVolley.start > 3000) {
            room.snowVolley = { key, start: now, maxDmg: tgt.health * 0.5, dealt: 0 };
          }
          const remaining = room.snowVolley.maxDmg - room.snowVolley.dealt;
          if (remaining <= 0) {
            // volley already at cap — snowball does nothing
            broadcast(room, { type: 'damage', id: tgt.id, health: tgt.health, byId: me.id });
            return;
          }
          m.damage = Math.min(m.damage || 12, remaining);
          room.snowVolley.dealt += m.damage;
        }
        // normal damage
        tgt.health -= m.damage || 12;
        if (tgt.health <= 0) {
          tgt.alive = false; tgt.deaths++; me.kills++;
          tgt.respawnAt = Date.now() + 5000;
          broadcast(room, { type: 'kill', victimId: tgt.id, killerId: me.id, killerName: me.name });
          sendRoster(room);
          checkWin(room);
          setTimeout(() => {
            if (room && room.state === 'playing' && room.players.has(tgt.id)) {
              tgt.alive = true; tgt.health = 100;
              broadcast(room, { type: 'respawn', id: tgt.id });
            }
          }, 5000);
        } else {
          broadcast(room, { type: 'damage', id: tgt.id, health: tgt.health, byId: me.id });
        }
        break;
      }
      case 'died': {
        if (!room || !me) return;
        me.alive = false;
        broadcast(room, { type: 'died', id: me.id }, ws);
        break;
      }
      case 'respawn': {
        if (!room || !me) return;
        me.alive = true; me.health = 100;
        broadcast(room, { type: 'respawn', id: me.id, pos: m.pos }, ws);
        break;
      }
      case 'snowmanState': {
        if (!room || me.id !== room.hostId) return;
        broadcast(room, { type: 'snowmanState', snowmen: m.snowmen }, ws);
        break;
      }
      case 'snowmanHit':
      case 'hitSnowman': {
        if (!room) return;
        broadcast(room, { type: 'snowmanHit', idx: m.idx, damage: m.damage, byId: me.id });
        break;
      }
      case 'wall': {
        if (!room || !me) return;
        broadcast(room, { type: 'wall', from: me.id, pos: m.pos, yaw: m.yaw }, ws);
        break;
      }
      case 'wallDestroy': {
        if (!room || !me) return;
        broadcast(room, { type: 'wallDestroy', from: me.id, pos: m.pos }, ws);
        break;
      }
      case 'wallHit': {
        if (!room || !me) return;
        broadcast(room, { type: 'wallHit', from: me.id, pos: m.pos }, ws);
        break;
      }
    }
  });

  ws.on('close', () => {
    console.log(`[WS] close ${me ? me.name : 'unknown'}${room ? ' room=' + room.id : ''}`);
    if (room && me) {
      room.players.delete(me.id);
      if (room.players.size === 0) { rooms.delete(room.id); }
      else {
        if (room.hostId === me.id) room.hostId = [...room.players.keys()][0];
        broadcast(room, { type: 'leave', id: me.id });
        sendRoster(room);
      }
    }
  });
});

server.listen(PORT, '0.0.0.0', () => { console.log(`Snowball Showdown server on :${PORT}`); });

// Periodic survival timer check (runs every second)
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.state === 'playing' && room.mode === 'survival') {
      checkSurvivalWin(room);
    }
  }
}, 1000);
