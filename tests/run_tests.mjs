/**
 * BIRAX – Automated Physics, 8-Track / 18-Vehicle, Anti-Cheat, and 8-Player Live Multiplayer Tests
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { io as ioClient } from 'socket.io-client';
import { TrackSpline } from '../physics/TrackMath.js';
import { RacePhysicsWorld } from '../physics/VehiclePhysics.js';
import { MAPS } from '../physics/MapCatalog.js';
import { VEHICLES } from '../physics/VehicleCatalog.js';

async function testPhysicsAndMaps() {
  console.log('1. Testing all 8 tracks & 18 sculpted vehicle profiles...');
  assert.equal(MAPS.length, 8, 'Expected 8 playable tracks');
  assert.equal(VEHICLES.length, 18, 'Expected 18 playable vehicles');

  for (const mapDef of MAPS) {
    const track = new TrackSpline(mapDef);
    assert.ok(track.totalLength > 1000, `${mapDef.slug} length too short`);
    assert.equal(track.checkpoints.length, 12, `${mapDef.slug} checkpoints`);
    const slot0 = track.getStartSlot(0);
    const slot7 = track.getStartSlot(7);
    const proj0 = track.projectPoint(slot0.x, slot0.z, slot0.sampleIdx);
    const proj7 = track.projectPoint(slot7.x, slot7.z, slot7.sampleIdx);
    assert.ok(Math.abs(proj0.lateralOffset) < 5, `${mapDef.slug} slot0 inside road`);
    assert.ok(Math.abs(proj7.lateralOffset) < 5, `${mapDef.slug} slot7 inside road`);
  }

  const coast = new TrackSpline(MAPS[1]); // Golden Coast Sunset
  const world = new RacePhysicsWorld(coast, 'sunset');
  const p1 = world.addVehicle('test_car', 'hyper-gt', 0);
  const p2 = world.addVehicle('test_bike', 'sports-bike', 1);
  const p3 = world.addVehicle('test_baja', 'baja-trophy', 2);

  const inputs = new Map([
    ['test_car', { throttle: 1, brake: 0, steer: 0, handbrake: false, nitro: true }],
    ['test_bike', { throttle: 1, brake: 0, steer: 0, handbrake: false, nitro: false }],
    ['test_baja', { throttle: 1, brake: 0, steer: 0, handbrake: false, nitro: false }],
  ]);

  // Countdown lock
  world.step(0.1, inputs, false, 0, 3);
  assert.ok(p1.speedKmh < 1, 'Vehicle must not accelerate before countdown GO');

  // Active acceleration + drift + nitro pod test
  for (let i = 0; i < 150; i++) {
    world.step(1 / 60, inputs, true, i * (1000 / 60), 3);
  }
  assert.ok(p1.speedKmh > 100, `Expected hyper-gt > 100 km/h, got ${p1.speedKmh}`);
  assert.ok(p2.speedKmh > 90, `Expected sports-bike > 90 km/h, got ${p2.speedKmh}`);
  assert.ok(p3.speedKmh > 75, `Expected baja-trophy > 75 km/h, got ${p3.speedKmh}`);

  // Drift accumulation check
  const driftInputs = new Map([['test_car', { throttle: 1, brake: 0, steer: 1, handbrake: true, nitro: false }]]);
  for (let i = 0; i < 60; i++) {
    world.step(1 / 60, driftInputs, true, 3000 + i * 16.6, 3);
  }
  assert.ok(p1.driftScore > 0, `Expected driftScore > 0 during handbrake turn, got ${p1.driftScore}`);

  // Nitro pod grant check
  p1.nitro = 20;
  world.grantNitro('test_car', 30);
  assert.equal(p1.nitro, 50, 'Nitro pod refill check');

  // Anti-cheat checkpoint reset
  const cpBefore = p1.nextCheckpoint;
  world.resetToCheckpoint('test_car');
  assert.equal(p1.nextCheckpoint, cpBefore, 'Reset must never skip checkpoints');
  assert.equal(p1.speedKmh, 0, 'Reset zeroes velocity');

  // Verify all 18 vehicles instantiate cleanly
  for (let i = 0; i < VEHICLES.length; i++) {
    const v = world.addVehicle(`veh_${i}`, VEHICLES[i].slug, i % 16);
    assert.equal(v.spec.slug, VEHICLES[i].slug);
  }
  console.log('   ✔ 8 tracks, 18 vehicles, drift scoring, nitro pods & anti-cheat checks passed.');
}

async function testEightPlayerMultiplayer() {
  console.log('2. Testing 8-player real-time Socket.IO multiplayer race (scalable to 16)...');
  const port = 3211;
  const serverProc = spawn('node', ['server.js'], {
    env: { ...process.env, MP_PORT: String(port), APP_ENV: 'test', MP_MAX_PLAYERS_LIMIT: '16' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server startup timeout')), 6000);
    serverProc.stdout.on('data', (chunk) => {
      if (chunk.toString().includes(`:${port}`)) { clearTimeout(timer); resolve(); }
    });
    serverProc.stderr.on('data', (chunk) => {
      if (chunk.toString().includes('EADDRINUSE')) reject(new Error(chunk.toString()));
    });
  });

  const clients = [];
  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.maxPlayersLimit, 16);

    const countries = ['IN', 'US', 'DE', 'JP', 'GB', 'FR', 'BR', 'AU'];
    for (let i = 0; i < 8; i++) {
      const c = ioClient(`http://127.0.0.1:${port}`, {
        transports: ['websocket'],
        auth: {
          playerUuid: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa0${i}`,
          displayName: `Racer_${i + 1}`,
          countryCode: countries[i],
          region: 'global',
        },
      });
      clients.push(c);
    }

    await Promise.all(clients.map((c) => new Promise((res) => c.on('connect', res))));

    // Host creates 8-player room on Golden Coast Sunset
    const createRes = await new Promise((res) => {
      clients[0].emit('room:create', {
        mode: 'private',
        region: 'global',
        roomName: 'BIRAX 8-Player Test GP',
        mapSlug: 'golden-coast',
        weather: 'sunset',
        maxPlayers: 8,
        laps: 2,
        vehicleSlug: 'hyper-gt',
      }, res);
    });
    assert.equal(createRes.ok, true);
    assert.equal(createRes.room.maxPlayers, 8);

    // Invalid code rejected
    const badJoin = await new Promise((res) => clients[1].emit('room:join', { code: '000000' }, res));
    assert.equal(badJoin.ok, false);

    // Players 2..8 join simultaneously
    for (let i = 1; i < 8; i++) {
      const jr = await new Promise((res) => {
        clients[i].emit('room:join', { code: createRes.room.code, vehicleSlug: VEHICLES[i].slug }, res);
      });
      assert.equal(jr.ok, true);
      assert.equal(jr.room.players.length, i + 1);
    }

    const loadPromises = clients.map((c) => new Promise((res) => c.once('race:load', res)));
    const cdPromises = clients.map((c) => new Promise((res) => c.once('race:countdown', res)));

    for (const c of clients) c.emit('room:ready', { ready: true });
    await Promise.all(loadPromises);
    for (const c of clients) c.emit('race:loaded');

    const [cd0] = await Promise.all(cdPromises);
    assert.ok(cd0.startEpochMs > Date.now() + 1500);

    const waitMs = Math.max(0, cd0.startEpochMs - Date.now() + 450);
    await new Promise((r) => setTimeout(r, waitMs));

    for (let step = 1; step <= 14; step++) {
      clients.forEach((c, idx) => {
        c.emit('player:input', {
          seq: step,
          throttle: 1.0 - idx * 0.05,
          brake: 0,
          steer: 0,
          handbrake: false,
          nitro: idx === 0,
        });
      });
      if (step === 5) clients[0].emit('player:nitro_pod');
      await new Promise((r) => setTimeout(r, 40));
    }

    const stateSnap = await new Promise((res) => clients[0].once('race:state', res));
    assert.equal(stateSnap.players.length, 8, 'All 8 players synced in race:state');
    const p1State = stateSnap.players.find((p) => p.id.endsWith('0'));
    assert.ok(p1State.speed > 20, `Expected Player 1 speed > 20, got ${p1State.speed}`);

    // Reconnection test
    clients[7].disconnect();
    await new Promise((r) => setTimeout(r, 150));
    const c8Recon = ioClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      auth: { playerUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa07', displayName: 'Racer_8', countryCode: 'AU' },
    });
    await new Promise((res) => c8Recon.on('connect', res));
    const recRes = await new Promise((res) => c8Recon.emit('room:reconnect', { code: createRes.room.code }, res));
    assert.equal(recRes.ok, true);
    assert.equal(recRes.reconnected, true);

    // Regression test: room:rematch & room:leave called with ({}, cb) payload shape
    const rematchRes = await new Promise((res) => clients[0].emit('room:rematch', {}, res));
    assert.equal(rematchRes.ok, true);
    const leaveRes = await new Promise((res) => c8Recon.emit('room:leave', {}, res));
    assert.equal(leaveRes.ok, true);
    c8Recon.disconnect();

    console.log('   ✔ 8-player Socket.IO room, country flags, countdown, nitro pod, race:state & reconnect passed.');
  } finally {
    for (const c of clients) c?.disconnect();
    serverProc.kill('SIGTERM');
  }
}

await testPhysicsAndMaps();
await testEightPlayerMultiplayer();
console.log('\nALL BIRAX AUTOMATED TESTS PASSED!');
