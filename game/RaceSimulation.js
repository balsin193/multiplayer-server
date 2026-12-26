/**
 * BIRAX – Server-Authoritative 8-16 Player Race Simulation Instance
 */

import crypto from 'node:crypto';
import { TrackSpline } from '../physics/TrackMath.js';
import { RacePhysicsWorld } from '../physics/VehiclePhysics.js';
import { getMapDef, resolveWeatherSlug } from '../physics/MapCatalog.js';
import { ENV } from '../config/env.js';

export class RaceSimulation {
  constructor(room, onFinishCallback) {
    this.room = room;
    this.raceUuid = crypto.randomUUID();
    this.mapDef = getMapDef(room.mapSlug);
    this.weatherSlug = resolveWeatherSlug(room.weather || this.mapDef.defaultWeather);
    this.track = new TrackSpline(this.mapDef);
    this.physics = new RacePhysicsWorld(this.track, this.weatherSlug);
    this.onFinishCallback = onFinishCallback;

    this.inputs = new Map();
    this.playerSeqs = new Map();
    this.nitroPodCooldowns = new Map();
    this.startEpochMs = 0;
    this.countdownStarted = false;
    this.active = false;
    this.finished = false;
    this.simTimer = null;
    this.broadcastTimer = null;
    this.finishOrder = [];
    this.lastTickMs = Date.now();

    let slot = 0;
    for (const p of room.players.values()) {
      p.slotIndex = slot;
      this.physics.addVehicle(p.uuid, p.vehicleSlug, slot, {
        playerName: p.name,
        countryCode: p.countryCode || 'IN',
        isGuest: p.isGuest,
        avatar: p.avatar,
      });
      this.inputs.set(p.uuid, { throttle: 0, brake: 0, steer: 0, handbrake: false, nitro: false });
      this.playerSeqs.set(p.uuid, 0);
      slot++;
    }
  }

  startCountdown(delayMs = 3600) {
    if (this.countdownStarted) return;
    this.countdownStarted = true;
    this.startEpochMs = Date.now() + delayMs;
    this.lastTickMs = Date.now();

    const tickMs = Math.round(1000 / ENV.TICK_RATE);
    const broadcastMs = Math.round(1000 / ENV.BROADCAST_RATE);

    this.simTimer = setInterval(() => this._tick(), tickMs);
    this.broadcastTimer = setInterval(() => this._broadcastSnapshot(), broadcastMs);
  }

  setInput(playerUuid, input) {
    this.inputs.set(playerUuid, input);
    if (input.seq) this.playerSeqs.set(playerUuid, input.seq);
  }

  resetPlayer(playerUuid) {
    if (!this.active) return;
    this.physics.resetToCheckpoint(playerUuid);
  }

  claimNitroPod(playerUuid) {
    if (!this.active) return;
    const now = Date.now();
    const last = this.nitroPodCooldowns.get(playerUuid) || 0;
    if (now - last < 5000) return; // Anti-cheat cooldown
    this.nitroPodCooldowns.set(playerUuid, now);
    this.physics.grantNitro(playerUuid, 30);
  }

  _tick() {
    const now = Date.now();
    const dt = Math.min(0.08, Math.max(0.005, (now - this.lastTickMs) / 1000));
    this.lastTickMs = now;

    if (!this.active && now >= this.startEpochMs) {
      this.active = true;
      this.room.status = 'racing';
      this.room.startedAt = now;
    }

    const elapsedMs = this.active ? Math.max(0, now - this.startEpochMs) : 0;
    this.physics.step(dt, this.inputs, this.active, elapsedMs, this.room.laps);

    if (this.active) {
      for (const uuid of this.physics.vehicles.keys()) {
        this.physics.checkNearMisses(uuid, dt);
      }
    }

    for (const [uuid, v] of this.physics.vehicles.entries()) {
      if (v.finished && !this.finishOrder.some((f) => f.uuid === uuid)) {
        this.finishOrder.push({
          uuid,
          name: v.playerName,
          countryCode: v.countryCode || 'IN',
          avatar: v.avatar,
          isGuest: v.isGuest,
          vehicleSlug: v.vehicleSlug,
          finishTimeMs: v.finishTimeMs,
          bestLapMs: v.bestLapMs || v.finishTimeMs,
          maxSpeedKmh: v.maxSpeedReached,
          distanceM: v.distanceM,
          driftScore: v.driftScore || 0,
          nearMisses: v.nearMisses || 0,
          checkpointsCompleted: this.room.laps * this.track.checkpoints.length,
          lapsCompleted: this.room.laps,
        });
      }
    }

    const connectedCount = Array.from(this.room.players.values()).filter((p) => p.connected).length;
    const firstFinishAge = this.finishOrder.length > 0 ? elapsedMs - this.finishOrder[0].finishTimeMs : 0;
    if (!this.finished && this.finishOrder.length > 0 && (this.finishOrder.length >= connectedCount || firstFinishAge > 18000)) {
      this._finalizeRace(elapsedMs);
    }
  }

  _finalizeRace(elapsedMs) {
    this.finished = true;
    this.stop();

    const unfinished = [];
    for (const [uuid, v] of this.physics.vehicles.entries()) {
      if (!this.finishOrder.some((f) => f.uuid === uuid)) {
        unfinished.push({
          uuid,
          name: v.playerName,
          countryCode: v.countryCode || 'IN',
          avatar: v.avatar,
          isGuest: v.isGuest,
          vehicleSlug: v.vehicleSlug,
          finishTimeMs: elapsedMs + 5000,
          bestLapMs: v.bestLapMs || 0,
          maxSpeedKmh: v.maxSpeedReached,
          distanceM: v.distanceM,
          driftScore: v.driftScore || 0,
          nearMisses: v.nearMisses || 0,
          checkpointsCompleted: (v.lap - 1) * this.track.checkpoints.length + v.checkpointsHitThisLap,
          lapsCompleted: Math.max(0, v.lap - 1),
          progressScore: v.progressScore,
          dnf: true,
        });
      }
    }
    unfinished.sort((a, b) => b.progressScore - a.progressScore);

    const standings = [...this.finishOrder, ...unfinished].map((s, idx) => {
      const pos = idx + 1;
      const coinsAwarded = pos === 1 ? 100 : pos === 2 ? 60 : pos === 3 ? 35 : 15;
      const xpAwarded = (pos === 1 ? 150 : pos === 2 ? 110 : pos === 3 ? 85 : 50) + Math.min(80, Math.floor((s.driftScore || 0) / 25));
      return { ...s, position: pos, coinsAwarded, xpAwarded };
    });

    this.onFinishCallback(this.raceUuid, standings, elapsedMs);
  }

  _broadcastSnapshot() {
    const vehiclesArr = Array.from(this.physics.vehicles.entries());
    vehiclesArr.sort((a, b) => b[1].progressScore - a[1].progressScore);

    const playersState = vehiclesArr.map(([uuid, v], idx) => ({
      id: uuid,
      x: Number(v.body.position.x.toFixed(2)),
      y: Number(v.body.position.y.toFixed(2)),
      z: Number(v.body.position.z.toFixed(2)),
      vx: Number(v.body.velocity.x.toFixed(2)),
      vy: Number(v.body.velocity.y.toFixed(2)),
      vz: Number(v.body.velocity.z.toFixed(2)),
      yaw: Number(v.yaw.toFixed(3)),
      pitch: Number(v.pitch.toFixed(2)),
      roll: Number(v.roll.toFixed(2)),
      steer: Number(v.steerAngle.toFixed(2)),
      spin: Number(v.wheelSpin.toFixed(1)),
      speed: Math.round(v.speedKmh),
      gear: v.gear,
      rpm: Math.round(v.rpm),
      nitro: Math.round(v.nitro),
      nitroOn: v.nitroActive,
      drift: v.isDrifting,
      driftScore: v.driftScore,
      brakeOn: (v.lastInput?.brake || 0) > 0.1,
      lap: v.lap,
      cp: v.nextCheckpoint,
      rank: idx + 1,
      finished: v.finished,
      finishMs: Math.round(v.finishTimeMs || 0),
      maxSpeed: Math.round(v.maxSpeedReached),
      dist: Math.round(v.distanceM),
      ackSeq: this.playerSeqs.get(uuid) || 0,
    }));

    this.room.emitToRoom('race:state', {
      t: Date.now(),
      active: this.active,
      elapsedMs: this.active ? Math.max(0, Date.now() - this.startEpochMs) : 0,
      players: playersState,
    });
  }

  getInitialSnapshot() {
    const out = [];
    let idx = 1;
    for (const [uuid, v] of this.physics.vehicles.entries()) {
      out.push({
        id: uuid,
        x: Number(v.body.position.x.toFixed(2)),
        y: Number(v.body.position.y.toFixed(2)),
        z: Number(v.body.position.z.toFixed(2)),
        yaw: Number(v.yaw.toFixed(3)),
        speed: 0,
        gear: '1',
        nitro: Math.round(v.nitro),
        lap: 1,
        cp: 1,
        rank: idx++,
      });
    }
    return out;
  }

  stop() {
    if (this.simTimer) clearInterval(this.simTimer);
    if (this.broadcastTimer) clearInterval(this.broadcastTimer);
    this.simTimer = null;
    this.broadcastTimer = null;
  }
}
