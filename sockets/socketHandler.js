/**
 * BIRAX – Socket.IO Event Handlers (Safe Payload/Callback Dispatch)
 */

import { checkSocketRateLimit, sanitizeInput } from '../middleware/auth.js';

function resolveArgs(arg1, arg2) {
  if (typeof arg1 === 'function') return [{}, arg1];
  return [arg1 && typeof arg1 === 'object' ? arg1 : {}, typeof arg2 === 'function' ? arg2 : null];
}

function safeReply(cb, body) {
  if (typeof cb === 'function') cb(body);
}

export function registerSocketHandlers(io, roomManager) {
  io.on('connection', (socket) => {
    socket.emit('server:welcome', {
      player: socket.player,
      serverTime: Date.now(),
    });

    socket.on('room:list', (arg1, arg2) => {
      if (!checkSocketRateLimit(socket)) return;
      const [payload, cb] = resolveArgs(arg1, arg2);
      safeReply(cb, { ok: true, rooms: roomManager.listPublicRooms(payload.region || 'global') });
    });

    socket.on('room:create', (arg1, arg2) => {
      if (!checkSocketRateLimit(socket)) return;
      const [opts, cb] = resolveArgs(arg1, arg2);
      try {
        const room = roomManager.createRoom(socket, opts);
        safeReply(cb, { ok: true, room });
      } catch (err) {
        safeReply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('room:join', (arg1, arg2) => {
      if (!checkSocketRateLimit(socket)) return;
      const [payload, cb] = resolveArgs(arg1, arg2);
      try {
        const result = roomManager.joinRoom(socket, payload.code, payload);
        safeReply(cb, { ok: true, ...result });
      } catch (err) {
        safeReply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('room:reconnect', (arg1, arg2) => {
      if (!checkSocketRateLimit(socket)) return;
      const [payload, cb] = resolveArgs(arg1, arg2);
      try {
        const result = roomManager.joinRoom(socket, payload.code, payload);
        safeReply(cb, { ok: true, ...result });
      } catch (err) {
        safeReply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('room:leave', (arg1, arg2) => {
      const [, cb] = resolveArgs(arg1, arg2);
      roomManager.leaveCurrentRoom(socket);
      safeReply(cb, { ok: true });
    });

    socket.on('room:loadout', (arg1, arg2) => {
      if (!checkSocketRateLimit(socket)) return;
      const [payload, cb] = resolveArgs(arg1, arg2);
      try {
        roomManager.updatePlayerLoadout(socket, payload);
        safeReply(cb, { ok: true });
      } catch (err) {
        safeReply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('room:config', (arg1, arg2) => {
      if (!checkSocketRateLimit(socket)) return;
      const [payload, cb] = resolveArgs(arg1, arg2);
      try {
        roomManager.updateRoomConfig(socket, payload);
        safeReply(cb, { ok: true });
      } catch (err) {
        safeReply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('room:ready', (arg1, arg2) => {
      if (!checkSocketRateLimit(socket)) return;
      const [payload, cb] = resolveArgs(arg1, arg2);
      roomManager.setReady(socket, payload.ready);
      safeReply(cb, { ok: true });
    });

    socket.on('room:force_start', (arg1, arg2) => {
      if (!checkSocketRateLimit(socket)) return;
      const [, cb] = resolveArgs(arg1, arg2);
      try {
        roomManager.forceStartByHost(socket);
        safeReply(cb, { ok: true });
      } catch (err) {
        safeReply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('player:nitro_pod', () => {
      if (!checkSocketRateLimit(socket, 10)) return;
      const code = roomManager.playerToRoom.get(socket.player.uuid);
      const room = roomManager.rooms.get(code);
      room?.simulation?.claimNitroPod(socket.player.uuid);
    });

    socket.on('room:rematch', (arg1, arg2) => {
      if (!checkSocketRateLimit(socket)) return;
      const [, cb] = resolveArgs(arg1, arg2);
      roomManager.rematchRoom(socket);
      safeReply(cb, { ok: true });
    });

    socket.on('quickmatch:join', (arg1, arg2) => {
      if (!checkSocketRateLimit(socket)) return;
      const [payload, cb] = resolveArgs(arg1, arg2);
      try {
        const res = roomManager.enqueueQuickMatch(socket, payload);
        safeReply(cb, { ok: true, ...res });
      } catch (err) {
        safeReply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('quickmatch:cancel', () => {
      roomManager.removeFromQuickMatch(socket.player.uuid);
    });

    socket.on('race:loaded', () => {
      roomManager.markPlayerLoaded(socket);
    });

    socket.on('player:input', (rawInput) => {
      if (!checkSocketRateLimit(socket, 120)) return;
      const code = roomManager.playerToRoom.get(socket.player.uuid);
      const room = roomManager.rooms.get(code);
      if (!room?.simulation) return;
      room.simulation.setInput(socket.player.uuid, sanitizeInput(rawInput));
    });

    socket.on('player:reset', () => {
      if (!checkSocketRateLimit(socket, 5)) return;
      const code = roomManager.playerToRoom.get(socket.player.uuid);
      const room = roomManager.rooms.get(code);
      if (!room?.simulation) return;
      room.simulation.resetPlayer(socket.player.uuid);
    });

    socket.on('net:ping', (clientSentAt, cb) => {
      if (typeof cb === 'function') cb(Date.now());
      else if (typeof clientSentAt === 'function') clientSentAt(Date.now());
      if (typeof clientSentAt === 'object' && clientSentAt?.lastRttMs) {
        roomManager.updatePing(socket, clientSentAt.lastRttMs);
      }
    });

    socket.on('disconnect', () => {
      roomManager.handleDisconnect(socket);
    });
  });
}
