/**
 * BIRAX – Authoritative 8-16 Player Room, Regional Matchmaking & Reconnection Manager
 */

import { getMapDef, resolveWeatherSlug } from '../physics/MapCatalog.js';
import { getVehicleSpec } from '../physics/VehicleCatalog.js';
import { RaceSimulation } from '../game/RaceSimulation.js';
import { dbService } from '../services/DatabaseService.js';
import { ENV } from '../config/env.js';
import { sanitizeColor, sanitizeName } from '../middleware/auth.js';

function qualityFromPing(ms) {
  if (ms < 55) return 'excellent';
  if (ms < 120) return 'good';
  if (ms < 220) return 'fair';
  return 'poor';
}

export class RoomManager {
  constructor(io) {
    this.io = io;
    this.rooms = new Map();
    this.playerToRoom = new Map();
    this.quickMatchQueue = [];
  }

  _generateCode() {
    for (let i = 0; i < 60; i++) {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      if (!this.rooms.has(code)) return code;
    }
    return String(Date.now()).slice(-6);
  }

  serializeRoom(room) {
    return {
      code: room.code,
      name: room.name,
      mode: room.mode,
      region: room.region,
      hostUuid: room.hostUuid,
      hostName: room.hostName,
      mapSlug: room.mapSlug,
      weather: room.weather,
      vehicleCategory: room.vehicleCategory,
      maxPlayers: room.maxPlayers,
      laps: room.laps,
      raceDistanceM: room.raceDistanceM,
      status: room.status,
      inviteUrl: room.inviteUrl,
      players: Array.from(room.players.values()).map((p) => ({
        uuid: p.uuid,
        name: p.name,
        avatar: p.avatar,
        countryCode: p.countryCode,
        isGuest: p.isGuest,
        vehicleSlug: p.vehicleSlug,
        vehicleColor: p.vehicleColor,
        vehicleSkin: p.vehicleSkin,
        ready: p.ready,
        loaded: p.loaded,
        connected: p.connected,
        pingMs: p.pingMs,
        connectionQuality: p.connectionQuality,
        slotIndex: p.slotIndex,
        isHost: p.uuid === room.hostUuid,
      })),
    };
  }

  createRoom(socket, opts = {}) {
    this.leaveCurrentRoom(socket);

    const code = this._generateCode();
    const mapDef = getMapDef(opts.mapSlug || 'kashmir-valley');
    const weather = opts.weather === 'random' ? 'random' : resolveWeatherSlug(opts.weather || mapDef.defaultWeather);
    const maxPlayers = Math.max(2, Math.min(ENV.MAX_PLAYERS_LIMIT, Number(opts.maxPlayers) || ENV.MAX_PLAYERS_DEFAULT));
    const laps = Math.max(1, Math.min(10, Number(opts.laps) || mapDef.defaultLaps || 3));
    const mode = ['online', 'private', 'quick_match', 'championship'].includes(opts.mode) ? opts.mode : 'private';
    const region = ['global', 'asia', 'europe', 'americas'].includes(opts.region) ? opts.region : (socket.player.region || 'global');
    const roomName = sanitizeName(opts.roomName || `${socket.player.name}'s GP`);
    const vehicleCategory = ['all', 'cars', 'bikes', 'offroad', 'heavy'].includes(opts.vehicleCategory)
      ? opts.vehicleCategory
      : 'all';

    const veh = getVehicleSpec(opts.vehicleSlug || 'sports-car');
    const inviteUrl = `${ENV.GAME_URL}/game.html?mode=private&room=${code}`;

    const room = {
      code,
      name: roomName,
      mode,
      region,
      hostUuid: socket.player.uuid,
      hostName: socket.player.name,
      mapSlug: mapDef.slug,
      weather,
      vehicleCategory,
      maxPlayers,
      laps,
      raceDistanceM: mapDef.lapDistanceM * laps,
      status: 'waiting',
      inviteUrl,
      players: new Map(),
      simulation: null,
      loadingTimeout: null,
      createdAt: Date.now(),
      emitToRoom: (ev, payload) => this.io.to(`room:${code}`).emit(ev, payload),
    };

    room.players.set(socket.player.uuid, {
      uuid: socket.player.uuid,
      socketId: socket.id,
      name: socket.player.name,
      avatar: socket.player.avatar,
      countryCode: socket.player.countryCode || 'IN',
      isGuest: socket.player.isGuest,
      vehicleSlug: veh.slug,
      vehicleColor: sanitizeColor(opts.vehicleColor || veh.defaultColor),
      vehicleSkin: String(opts.vehicleSkin || 'factory'),
      ready: false,
      loaded: false,
      connected: true,
      pingMs: 35,
      connectionQuality: 'excellent',
      slotIndex: 0,
      disconnectTimer: null,
    });

    this.rooms.set(code, room);
    this.playerToRoom.set(socket.player.uuid, code);
    socket.join(`room:${code}`);

    dbService.upsertRoom(room).then(() => dbService.syncRoomPlayers(room));
    return this.serializeRoom(room);
  }

  joinRoom(socket, codeRaw, opts = {}) {
    const code = String(codeRaw || '').trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) throw new Error('Invalid room code. Room not found.');

    const existing = room.players.get(socket.player.uuid);
    if (existing) {
      if (existing.disconnectTimer) {
        clearTimeout(existing.disconnectTimer);
        existing.disconnectTimer = null;
      }
      existing.socketId = socket.id;
      existing.connected = true;
      socket.join(`room:${code}`);
      this.playerToRoom.set(socket.player.uuid, code);
      this.io.to(`room:${code}`).emit('room:updated', this.serializeRoom(room));
      return {
        room: this.serializeRoom(room),
        reconnected: true,
        activeRace: room.status === 'racing' || room.status === 'countdown',
        startEpochMs: room.simulation?.startEpochMs || 0,
      };
    }

    if (room.status !== 'waiting') throw new Error('Race has already started in this room.');
    if (room.players.size >= room.maxPlayers) throw new Error(`Room is full (${room.maxPlayers}/${room.maxPlayers}).`);

    const veh = getVehicleSpec(opts.vehicleSlug || 'sports-car');
    if (room.vehicleCategory !== 'all' && veh.category !== room.vehicleCategory) {
      throw new Error(`This room restricts vehicles to category: ${room.vehicleCategory}`);
    }

    this.leaveCurrentRoom(socket);

    room.players.set(socket.player.uuid, {
      uuid: socket.player.uuid,
      socketId: socket.id,
      name: socket.player.name,
      avatar: socket.player.avatar,
      countryCode: socket.player.countryCode || 'IN',
      isGuest: socket.player.isGuest,
      vehicleSlug: veh.slug,
      vehicleColor: sanitizeColor(opts.vehicleColor || veh.defaultColor),
      vehicleSkin: String(opts.vehicleSkin || 'factory'),
      ready: false,
      loaded: false,
      connected: true,
      pingMs: 40,
      connectionQuality: 'excellent',
      slotIndex: room.players.size,
      disconnectTimer: null,
    });

    this.playerToRoom.set(socket.player.uuid, code);
    socket.join(`room:${code}`);

    const serialized = this.serializeRoom(room);
    this.io.to(`room:${code}`).emit('room:updated', serialized);
    dbService.syncRoomPlayers(room);
    return { room: serialized, reconnected: false, activeRace: false };
  }

  leaveCurrentRoom(socket) {
    this.removeFromQuickMatch(socket.player.uuid);
    const code = this.playerToRoom.get(socket.player.uuid);
    if (!code) return;
    const room = this.rooms.get(code);
    this.playerToRoom.delete(socket.player.uuid);
    socket.leave(`room:${code}`);
    if (!room) return;

    const p = room.players.get(socket.player.uuid);
    if (p?.disconnectTimer) clearTimeout(p.disconnectTimer);
    room.players.delete(socket.player.uuid);

    if (room.players.size === 0) {
      this._destroyRoom(code);
      return;
    }

    if (room.hostUuid === socket.player.uuid) {
      const nextHost = room.players.values().next().value;
      room.hostUuid = nextHost.uuid;
      room.hostName = nextHost.name;
    }

    this.io.to(`room:${code}`).emit('room:updated', this.serializeRoom(room));
  }

  handleDisconnect(socket) {
    this.removeFromQuickMatch(socket.player?.uuid);
    const code = this.playerToRoom.get(socket.player?.uuid);
    if (!code) return;
    const room = this.rooms.get(code);
    if (!room) return;
    const p = room.players.get(socket.player.uuid);
    if (!p) return;

    p.connected = false;
    this.io.to(`room:${code}`).emit('room:player_disconnected', {
      uuid: p.uuid,
      name: p.name,
      graceSeconds: 35,
    });
    this.io.to(`room:${code}`).emit('room:updated', this.serializeRoom(room));

    p.disconnectTimer = setTimeout(() => {
      if (!room.players.has(p.uuid) || p.connected) return;
      room.players.delete(p.uuid);
      this.playerToRoom.delete(p.uuid);
      if (room.players.size === 0) {
        this._destroyRoom(code);
      } else {
        if (room.hostUuid === p.uuid) {
          const next = room.players.values().next().value;
          room.hostUuid = next.uuid;
          room.hostName = next.name;
        }
        this.io.to(`room:${code}`).emit('room:updated', this.serializeRoom(room));
      }
    }, 35000);
  }

  updatePlayerLoadout(socket, { vehicleSlug, vehicleColor, vehicleSkin }) {
    const code = this.playerToRoom.get(socket.player.uuid);
    const room = this.rooms.get(code);
    if (!room || room.status !== 'waiting') return;
    const p = room.players.get(socket.player.uuid);
    if (!p) return;

    const veh = getVehicleSpec(vehicleSlug || p.vehicleSlug);
    if (room.vehicleCategory !== 'all' && veh.category !== room.vehicleCategory) {
      throw new Error(`Vehicle must belong to ${room.vehicleCategory}`);
    }
    p.vehicleSlug = veh.slug;
    if (vehicleColor) p.vehicleColor = sanitizeColor(vehicleColor);
    if (vehicleSkin) p.vehicleSkin = String(vehicleSkin).slice(0, 40);

    this.io.to(`room:${code}`).emit('room:updated', this.serializeRoom(room));
    dbService.syncRoomPlayers(room);
  }

  updateRoomConfig(socket, { mapSlug, weather, laps }) {
    const code = this.playerToRoom.get(socket.player.uuid);
    const room = this.rooms.get(code);
    if (!room || room.status !== 'waiting' || room.hostUuid !== socket.player.uuid) return;

    if (mapSlug) {
      const m = getMapDef(mapSlug);
      room.mapSlug = m.slug;
      room.raceDistanceM = m.lapDistanceM * room.laps;
    }
    if (weather) room.weather = weather === 'random' ? 'random' : resolveWeatherSlug(weather);
    if (laps) {
      room.laps = Math.max(1, Math.min(10, Number(laps)));
      room.raceDistanceM = getMapDef(room.mapSlug).lapDistanceM * room.laps;
    }
    for (const p of room.players.values()) p.ready = false;

    this.io.to(`room:${code}`).emit('room:updated', this.serializeRoom(room));
    dbService.upsertRoom(room);
  }

  setReady(socket, ready) {
    const code = this.playerToRoom.get(socket.player.uuid);
    const room = this.rooms.get(code);
    if (!room || room.status !== 'waiting') return;
    const p = room.players.get(socket.player.uuid);
    if (!p) return;

    p.ready = Boolean(ready);
    this.io.to(`room:${code}`).emit('room:updated', this.serializeRoom(room));

    const activePlayers = Array.from(room.players.values()).filter((pl) => pl.connected);
    if (activePlayers.length >= 2 && activePlayers.every((pl) => pl.ready)) {
      this._beginRaceLoad(room);
    }
  }

  forceStartByHost(socket) {
    const code = this.playerToRoom.get(socket.player.uuid);
    const room = this.rooms.get(code);
    if (!room || room.status !== 'waiting' || room.hostUuid !== socket.player.uuid) return;
    const activePlayers = Array.from(room.players.values()).filter((pl) => pl.connected);
    if (activePlayers.length < 2) throw new Error('At least 2 connected drivers are required to start.');
    this._beginRaceLoad(room);
  }

  _beginRaceLoad(room) {
    room.status = 'loading';
    for (const p of room.players.values()) p.loaded = false;

    room.simulation?.stop();
    room.simulation = new RaceSimulation(room, (raceUuid, standings, durationMs) => {
      room.status = 'finished';
      this.io.to(`room:${room.code}`).emit('race:finished', {
        raceUuid,
        standings,
        durationMs,
        winner: standings[0],
      });
      dbService.recordRaceResults(room, standings, raceUuid, durationMs);
    });

    // Resolve random weather cleanly for all connected clients simultaneously
    const resolvedRoom = this.serializeRoom(room);
    resolvedRoom.weather = room.simulation.weatherSlug;

    dbService.upsertRoom(room);
    this.io.to(`room:${room.code}`).emit('race:load', {
      room: resolvedRoom,
      initialSnapshot: room.simulation.getInitialSnapshot(),
    });

    room.loadingTimeout = setTimeout(() => {
      if (room.status === 'loading') this._beginCountdown(room);
    }, 9000);
  }

  markPlayerLoaded(socket) {
    const code = this.playerToRoom.get(socket.player.uuid);
    const room = this.rooms.get(code);
    if (!room || room.status !== 'loading') return;
    const p = room.players.get(socket.player.uuid);
    if (!p) return;

    p.loaded = true;
    const connected = Array.from(room.players.values()).filter((pl) => pl.connected);
    if (connected.every((pl) => pl.loaded)) {
      if (room.loadingTimeout) {
        clearTimeout(room.loadingTimeout);
        room.loadingTimeout = null;
      }
      this._beginCountdown(room);
    }
  }

  _beginCountdown(room) {
    if (room.status !== 'loading') return;
    room.status = 'countdown';
    const delayMs = 3600;
    room.simulation.startCountdown(delayMs);

    this.io.to(`room:${room.code}`).emit('race:countdown', {
      serverNow: Date.now(),
      startEpochMs: room.simulation.startEpochMs,
    });
  }

  rematchRoom(socket) {
    const code = this.playerToRoom.get(socket.player.uuid);
    const room = this.rooms.get(code);
    if (!room) return;
    room.simulation?.stop();
    room.simulation = null;
    room.status = 'waiting';
    for (const p of room.players.values()) {
      p.ready = false;
      p.loaded = false;
    }
    this.io.to(`room:${code}`).emit('room:updated', this.serializeRoom(room));
    this.io.to(`room:${code}`).emit('room:rematch_ready', this.serializeRoom(room));
  }

  updatePing(socket, pingMs) {
    const code = this.playerToRoom.get(socket.player.uuid);
    const room = this.rooms.get(code);
    if (!room) return;
    const p = room.players.get(socket.player.uuid);
    if (!p) return;
    p.pingMs = Math.max(1, Math.min(999, Math.round(pingMs)));
    p.connectionQuality = qualityFromPing(p.pingMs);
    this.io.to(`room:${code}`).emit('room:ping_update', {
      uuid: p.uuid,
      pingMs: p.pingMs,
      connectionQuality: p.connectionQuality,
    });
  }

  enqueueQuickMatch(socket, opts = {}) {
    this.removeFromQuickMatch(socket.player.uuid);
    this.leaveCurrentRoom(socket);

    const reqRegion = opts.region || socket.player.region || 'global';

    // First look for an existing waiting public quick-match room with open slots (up to 8 players!)
    for (const room of this.rooms.values()) {
      if (
        room.mode === 'quick_match' &&
        room.status === 'waiting' &&
        room.players.size < room.maxPlayers &&
        (reqRegion === 'global' || room.region === 'global' || room.region === reqRegion)
      ) {
        const joined = this.joinRoom(socket, room.code, opts);
        socket.emit('quickmatch:matched', joined.room);
        return { matched: true, room: joined.room };
      }
    }

    // Match with queued driver (prefer same region, else global)
    let candidateIdx = this.quickMatchQueue.findIndex(
      (q) => q.player.uuid !== socket.player.uuid && (reqRegion === 'global' || q.region === reqRegion || q.region === 'global')
    );
    if (candidateIdx < 0) {
      candidateIdx = this.quickMatchQueue.findIndex((q) => q.player.uuid !== socket.player.uuid);
    }

    if (candidateIdx >= 0) {
      const opponent = this.quickMatchQueue.splice(candidateIdx, 1)[0];
      const oppSocket = this.io.sockets.sockets.get(opponent.socketId);
      if (!oppSocket) return this.enqueueQuickMatch(socket, opts);

      const roomData = this.createRoom(oppSocket, {
        mode: 'quick_match',
        region: reqRegion,
        roomName: 'BIRAX Global Match',
        mapSlug: opponent.mapSlug || opts.mapSlug || 'golden-coast',
        maxPlayers: 8,
        laps: 3,
        vehicleSlug: opponent.vehicleSlug,
        vehicleColor: opponent.vehicleColor,
        vehicleSkin: opponent.vehicleSkin,
      });

      const joined = this.joinRoom(socket, roomData.code, {
        vehicleSlug: opts.vehicleSlug,
        vehicleColor: opts.vehicleColor,
        vehicleSkin: opts.vehicleSkin,
      });

      oppSocket.emit('quickmatch:matched', joined.room);
      socket.emit('quickmatch:matched', joined.room);
      return { matched: true, room: joined.room };
    }

    this.quickMatchQueue.push({
      socketId: socket.id,
      player: socket.player,
      region: reqRegion,
      vehicleSlug: opts.vehicleSlug || 'sports-car',
      vehicleColor: opts.vehicleColor || '#ff6b00',
      vehicleSkin: opts.vehicleSkin || 'factory',
      mapSlug: opts.mapSlug || 'golden-coast',
      joinedAt: Date.now(),
    });

    setTimeout(() => {
      const stillQueued = this.quickMatchQueue.some((q) => q.player.uuid === socket.player.uuid);
      if (stillQueued) {
        socket.emit('quickmatch:no_players_yet', {
          waitSeconds: 10,
          message: 'No live opponent available in queue yet. Keep waiting or race AI drivers now.',
        });
      }
    }, 10000);

    return { matched: false, queued: true };
  }

  removeFromQuickMatch(playerUuid) {
    if (!playerUuid) return;
    this.quickMatchQueue = this.quickMatchQueue.filter((q) => q.player.uuid !== playerUuid);
  }

  listPublicRooms(regionFilter = 'global') {
    const list = [];
    for (const room of this.rooms.values()) {
      if (
        (room.mode === 'online' || room.mode === 'championship') &&
        room.status === 'waiting' &&
        room.players.size < room.maxPlayers &&
        (regionFilter === 'global' || room.region === 'global' || room.region === regionFilter)
      ) {
        list.push(this.serializeRoom(room));
      }
    }
    return list;
  }

  getStatsSummary() {
    let connectedPlayers = 0;
    const rooms = [];
    for (const r of this.rooms.values()) {
      let activeInRoom = 0;
      for (const p of r.players.values()) if (p.connected) activeInRoom++;
      connectedPlayers += activeInRoom;
      rooms.push({
        code: r.code,
        name: r.name,
        mode: r.mode,
        region: r.region,
        mapSlug: r.mapSlug,
        status: r.status,
        players: r.players.size,
        maxPlayers: r.maxPlayers,
      });
    }
    return {
      onlineSockets: this.io.engine.clientsCount,
      connectedRoomPlayers: connectedPlayers,
      activeRoomsCount: this.rooms.size,
      quickMatchQueueCount: this.quickMatchQueue.length,
      maxPlayersLimit: ENV.MAX_PLAYERS_LIMIT,
      rooms,
    };
  }

  _destroyRoom(code) {
    const room = this.rooms.get(code);
    if (!room) return;
    if (room.loadingTimeout) clearTimeout(room.loadingTimeout);
    room.simulation?.stop();
    this.rooms.delete(code);
  }
}
