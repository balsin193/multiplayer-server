/**
 * HillRush 3D – Cannon-es Arcade Vehicle Physics Engine
 * Shared by both Frontend Single-Player/Prediction and Node.js Authoritative Server.
 */

import * as CANNON from 'cannon-es';
import { getVehicleSpec, getCategoryProfile } from './VehicleCatalog.js';
import { getWeatherDef } from './MapCatalog.js';

export class RacePhysicsWorld {
  constructor(trackSpline, weatherSlug = 'sunny') {
    this.track = trackSpline;
    this.weather = getWeatherDef(weatherSlug);
    this.world = new CANNON.World({
      gravity: new CANNON.Vec3(0, -24, 0),
    });
    this.world.broadphase = new CANNON.SAPBroadphase(this.world);
    this.world.defaultContactMaterial.friction = 0.08;
    this.world.defaultContactMaterial.restitution = 0.25;

    this.vehicles = new Map();
    this.onCollisionCallback = null;
    this._accumulator = 0;
    this.FIXED_DT = 1 / 60;

    this.world.addEventListener('beginContact', (ev) => {
      if (!this.onCollisionCallback) return;
      const aId = ev.bodyA?.userData?.id;
      const bId = ev.bodyB?.userData?.id;
      if (aId && bId && aId !== bId) {
        const va = ev.bodyA.velocity;
        const vb = ev.bodyB.velocity;
        const relSpeed = Math.hypot(va.x - vb.x, va.y - vb.y, va.z - vb.z);
        if (relSpeed > 3.5) {
          this.onCollisionCallback(aId, bId, relSpeed);
        }
      }
    });
  }

  setWeather(weatherSlug) {
    this.weather = getWeatherDef(weatherSlug);
  }

  addVehicle(id, vehicleSlug, startSlotIndex = 0, options = {}) {
    const spec = getVehicleSpec(vehicleSlug);
    const profile = getCategoryProfile(spec);
    const slot = this.track.getStartSlot(startSlotIndex);

    const [hx, hy, hz] = profile.colliderHalfExtents;
    const body = new CANNON.Body({
      mass: Math.max(250, spec.weight),
      position: new CANNON.Vec3(slot.x, slot.y + hy + 0.15, slot.z),
      linearDamping: 0.08,
      angularDamping: 0.85,
      allowSleep: false,
    });
    body.addShape(new CANNON.Box(new CANNON.Vec3(hx, hy, hz)));
    body.quaternion.setFromAxisAngle(new CANNON.Vec3(0, 1, 0), slot.yaw);
    body.userData = { id, type: 'vehicle' };

    this.world.addBody(body);

    const state = {
      id,
      vehicleSlug: spec.slug,
      spec,
      profile,
      body,
      halfHeight: hy,
      yaw: slot.yaw,
      pitch: 0,
      roll: 0,
      steerAngle: 0,
      wheelSpin: 0,
      speedKmh: 0,
      forwardSpeed: 0,
      maxSpeedReached: 0,
      gear: '1',
      rpm: 1100,
      nitro: spec.nitroCapacity,
      maxNitro: spec.nitroCapacity,
      nitroActive: false,
      isDrifting: false,
      isOffRoad: false,
      wallCollisionIntensity: 0,
      hintIdx: slot.sampleIdx,
      lastProj: this.track.projectPoint(slot.x, slot.z, slot.sampleIdx),
      // Race progress tracking (server & single-player authoritative)
      lap: 1,
      nextCheckpoint: 1,
      checkpointsHitThisLap: 0,
      lastSafeCheckpoint: {
        x: slot.x,
        y: slot.y + hy + 0.4,
        z: slot.z,
        yaw: slot.yaw,
        sampleIdx: slot.sampleIdx,
      },
      distanceM: 0,
      progressScore: 0,
      driftScore: 0,
      nearMisses: 0,
      _nearMissCooldowns: new Map(),
      lapStartMs: 0,
      bestLapMs: 0,
      finished: false,
      finishTimeMs: 0,
      lastInput: { throttle: 0, brake: 0, steer: 0, handbrake: false, nitro: false },
      ...options,
    };

    this.vehicles.set(id, state);
    return state;
  }

  removeVehicle(id) {
    const v = this.vehicles.get(id);
    if (v) {
      this.world.removeBody(v.body);
      this.vehicles.delete(id);
    }
  }

  resetToCheckpoint(id) {
    const v = this.vehicles.get(id);
    if (!v) return;
    const safe = v.lastSafeCheckpoint;
    v.body.position.set(safe.x, safe.y + 0.6, safe.z);
    v.body.velocity.set(0, 0, 0);
    v.body.angularVelocity.set(0, 0, 0);
    v.yaw = safe.yaw;
    v.body.quaternion.setFromAxisAngle(new CANNON.Vec3(0, 1, 0), safe.yaw);
    v.hintIdx = safe.sampleIdx;
    v.speedKmh = 0;
    v.forwardSpeed = 0;
  }

  step(dt, inputsMap, raceActive = true, elapsedMs = 0, totalLaps = 3) {
    this._accumulator = Math.min(this._accumulator + Math.min(dt, 0.1), 0.1);
    let simElapsed = elapsedMs;

    while (this._accumulator >= this.FIXED_DT) {
      for (const [id, v] of this.vehicles.entries()) {
        const input = raceActive && !v.finished
          ? (inputsMap.get(id) || v.lastInput)
          : { throttle: 0, brake: 0, steer: 0, handbrake: true, nitro: false };

        v.lastInput = input;
        this._applyVehicleForces(v, input, this.FIXED_DT, raceActive);
        if (!raceActive) {
          v.body.velocity.x = 0;
          v.body.velocity.z = 0;
          v.speedKmh = 0;
          v.forwardSpeed = 0;
        }
      }

      this.world.step(this.FIXED_DT);

      for (const v of this.vehicles.values()) {
        this._postStepTrackConstraints(v, this.FIXED_DT, raceActive, simElapsed, totalLaps);
      }
      this._accumulator -= this.FIXED_DT;
      simElapsed += this.FIXED_DT * 1000;
    }
  }

  grantNitro(id, amount = 30) {
    const v = this.vehicles.get(id);
    if (!v) return;
    v.nitro = Math.min(v.maxNitro, v.nitro + amount);
  }

  checkNearMisses(id, dt) {
    const player = this.vehicles.get(id);
    if (!player || player.speedKmh < 75) return 0;
    let gained = 0;
    for (const [oid, other] of this.vehicles.entries()) {
      if (oid === id) continue;
      const cd = Math.max(0, (player._nearMissCooldowns.get(oid) || 0) - dt);
      player._nearMissCooldowns.set(oid, cd);
      if (cd > 0) continue;
      const dx = player.body.position.x - other.body.position.x;
      const dz = player.body.position.z - other.body.position.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 1.8 && dist < 3.9 && Math.abs(player.speedKmh - other.speedKmh) > 15) {
        player.nearMisses += 1;
        player._nearMissCooldowns.set(oid, 3.0);
        player.nitro = Math.min(player.maxNitro, player.nitro + 10);
        gained += 1;
      }
    }
    return gained;
  }

  _applyVehicleForces(v, input, dt, raceActive) {
    const { body, spec, profile } = v;
    const proj = this.track.projectPoint(body.position.x, body.position.z, v.hintIdx);
    v.lastProj = proj;
    v.hintIdx = proj.sampleIdx;
    v.isOffRoad = proj.isOffRoad;

    // Suspension ground contact spring-damper
    const targetBodyY = proj.groundY + v.halfHeight;
    const yErr = targetBodyY - body.position.y;
    if (yErr > -0.25) {
      const springK = body.mass * 165;
      const damperC = body.mass * 22;
      const fy = Math.max(0, yErr * springK - body.velocity.y * damperC + body.mass * 24);
      body.applyForce(new CANNON.Vec3(0, fy, 0));
      // Keep body smoothly grounded over crests without micro-bouncing
      if (yErr > 0.08) {
        body.position.y = targetBodyY;
        if (body.velocity.y < 0) body.velocity.y = 0;
      }
    }

    // Forward (-Z in local space) and Right (+X in local space)
    const sinY = Math.sin(v.yaw);
    const cosY = Math.cos(v.yaw);
    const fwdX = -sinY;
    const fwdZ = -cosY;
    const rightX = cosY;
    const rightZ = -sinY;

    const vx = body.velocity.x;
    const vz = body.velocity.z;
    const forwardSpeed = vx * fwdX + vz * fwdZ;
    const lateralSpeed = vx * rightX + vz * rightZ;
    const absSpeed = Math.abs(forwardSpeed);

    v.forwardSpeed = forwardSpeed;
    v.speedKmh = Math.hypot(vx, vz) * 3.6;
    if (v.speedKmh > v.maxSpeedReached) v.maxSpeedReached = v.speedKmh;

    // Surface & weather grip
    const surfaceGrip = this.track.mapDef.surfaceGrip * this.weather.gripMultiplier;
    const terrainGrip = proj.isOffRoad ? profile.offroadGrip : 1.0;
    const combinedGrip = (spec.grip / 90) * surfaceGrip * terrainGrip;

    // Nitro system
    const wantsNitro = Boolean(input.nitro) && raceActive && (input.throttle > 0.1 || forwardSpeed > 4);
    if (wantsNitro && v.nitro > 1.5) {
      v.nitroActive = true;
      v.nitro = Math.max(0, v.nitro - 28 * dt);
    } else {
      v.nitroActive = false;
      const regen = v.isDrifting ? 14 : 6.5;
      v.nitro = Math.min(v.maxNitro, v.nitro + regen * dt);
    }

    // Max speed limit (m/s)
    let topSpeedMs = (spec.maxSpeed / 3.6);
    if (proj.isOffRoad) topSpeedMs *= profile.offroadSpeedCap;
    if (v.nitroActive) topSpeedMs *= 1.24;

    const throttle = Math.max(0, Math.min(1, Number(input.throttle) || 0));
    const brake = Math.max(0, Math.min(1, Number(input.brake) || 0));
    const steerInput = Math.max(-1, Math.min(1, Number(input.steer) || 0));
    const handbrake = Boolean(input.handbrake);

    // Acceleration / Braking / Reverse
    const accelForceBase = body.mass * (10 + spec.acceleration * 0.25) * (v.nitroActive ? 1.48 : 1.0);
    const brakeForceBase = body.mass * (16 + spec.brakingPower * 0.28);

    if (throttle > 0.01 && forwardSpeed < topSpeedMs) {
      const speedRatio = Math.max(0, forwardSpeed / topSpeedMs);
      const torqueCurve = Math.max(0.28, 1.15 - speedRatio * 0.72);
      const drive = accelForceBase * throttle * torqueCurve;
      body.applyForce(new CANNON.Vec3(fwdX * drive, 0, fwdZ * drive));
    }

    if (brake > 0.01 && raceActive && !v.finished) {
      if (forwardSpeed > 1.2) {
        const bf = brakeForceBase * brake;
        body.applyForce(new CANNON.Vec3(-fwdX * bf, 0, -fwdZ * bf));
      } else if (forwardSpeed > -14) {
        // Reverse driving
        const revForce = body.mass * 14 * brake;
        body.applyForce(new CANNON.Vec3(-fwdX * revForce, 0, -fwdZ * revForce));
      }
    } else if (v.finished && absSpeed > 0.5) {
      const sign = forwardSpeed >= 0 ? -1 : 1;
      const stopF = brakeForceBase * 0.7;
      body.applyForce(new CANNON.Vec3(fwdX * sign * stopF, 0, fwdZ * sign * stopF));
    }

    if (handbrake && absSpeed > 0.5) {
      const hb = body.mass * 18;
      const sign = forwardSpeed >= 0 ? -1 : 1;
      body.applyForce(new CANNON.Vec3(fwdX * sign * hb * 0.45, 0, fwdZ * sign * hb * 0.45));
    }

    // Rolling resistance / aerodynamic drag
    const dragCoeff = (throttle < 0.05 && brake < 0.05) ? 0.55 : 0.14;
    body.velocity.x *= Math.max(0, 1 - dragCoeff * dt);
    body.velocity.z *= Math.max(0, 1 - dragCoeff * dt);

    // Speed-dependent arcade steering + drifting (responsive & smooth at all speeds)
    const speedFactor = absSpeed < 0.4 ? 0 : Math.min(1, Math.max(0.22, absSpeed / 5.5));
    const highSpeedDamp = 1 / (1 + absSpeed * 0.015);
    const reverseSign = forwardSpeed < -0.5 ? -1 : 1;
    const handlingNorm = (spec.handling / 82) * profile.steerSpeedFactor;
    const driftTurnBoost = handbrake ? 1.28 : 1.0;
    const yawRate = steerInput * reverseSign * 2.75 * handlingNorm * speedFactor * highSpeedDamp * driftTurnBoost;

    v.yaw += yawRate * dt;
    v.steerAngle += (steerInput * 0.44 - v.steerAngle) * Math.min(1, 15 * dt);

    // Lateral tire grip (drifting when handbrake or sharp high-speed cornering)
    const driftFactor = handbrake ? profile.driftSlip : 1.0;
    const lateralCancel = Math.min(1, 11.2 * combinedGrip * driftFactor * dt);
    const newLateral = lateralSpeed * (1 - lateralCancel);
    const lateralDelta = newLateral - lateralSpeed;

    body.velocity.x += rightX * lateralDelta;
    body.velocity.z += rightZ * lateralDelta;

    v.isDrifting = Math.abs(lateralSpeed) > 4.6 || (handbrake && absSpeed > 7);
    if (v.isDrifting && raceActive && v.speedKmh > 40) {
      v.driftScore += Math.round((v.speedKmh * 0.25 + Math.abs(lateralSpeed) * 4) * dt);
    }

    // Keep chassis upright & aligned smoothly to road slope pitch + yaw
    const slopePitch = Math.asin(Math.max(-0.45, Math.min(0.45, proj.sample.tangent.y)));
    const accelPitch = (throttle * 0.035 - brake * 0.045) * (1 + profile.pitchFactor);
    const targetPitch = slopePitch - accelPitch;
    const targetRoll = -steerInput * speedFactor * profile.leanFactor;

    v.pitch += (targetPitch - v.pitch) * Math.min(1, 10 * dt);
    v.roll += (targetRoll - v.roll) * Math.min(1, 10 * dt);

    const qYaw = new CANNON.Quaternion().setFromAxisAngle(new CANNON.Vec3(0, 1, 0), v.yaw);
    const qPitch = new CANNON.Quaternion().setFromAxisAngle(new CANNON.Vec3(1, 0, 0), v.pitch);
    const qRoll = new CANNON.Quaternion().setFromAxisAngle(new CANNON.Vec3(0, 0, 1), v.roll);
    body.quaternion.copy(qYaw.mult(qPitch).mult(qRoll));
    body.angularVelocity.set(0, 0, 0);

    // Wheel spin, automatic gear, RPM
    v.wheelSpin += (forwardSpeed / Math.max(0.25, spec.wheelRadius)) * dt;
    if (forwardSpeed < -0.5) {
      v.gear = 'R';
      v.rpm = Math.min(6200, 1400 + absSpeed * 220);
    } else if (v.speedKmh < 2) {
      v.gear = 'N';
      v.rpm = 1050 + throttle * 1800;
    } else {
      const gearStep = (spec.maxSpeed || 180) / 6;
      const g = Math.min(6, Math.max(1, Math.ceil(v.speedKmh / gearStep)));
      v.gear = String(g);
      const low = (g - 1) * gearStep;
      const ratioInGear = (v.speedKmh - low) / gearStep;
      v.rpm = Math.round(2100 + Math.max(0, Math.min(1, ratioInGear)) * 5400 + (v.nitroActive ? 650 : 0));
    }
  }

  _postStepTrackConstraints(v, dt, raceActive, elapsedMs, totalLaps) {
    const { body } = v;
    const prevS = v.lastProj ? v.lastProj.s : 0;
    const proj = this.track.projectPoint(body.position.x, body.position.z, v.hintIdx);
    v.hintIdx = proj.sampleIdx;
    v.lastProj = proj;
    v.wallCollisionIntensity = 0;

    // 1. Solid Road Boundaries / Guardrails / Tunnel Walls / Bridge Barriers
    if (proj.wallExceeded) {
      const sign = proj.lateralOffset >= 0 ? 1 : -1;
      const clampedLat = sign * proj.wallLimit;
      body.position.x = proj.sample.pos.x + proj.sample.right.x * clampedLat;
      body.position.z = proj.sample.pos.z + proj.sample.right.z * clampedLat;

      const vn = body.velocity.x * proj.sample.right.x + body.velocity.z * proj.sample.right.z;
      if (vn * sign > 0) {
        const impact = Math.abs(vn);
        v.wallCollisionIntensity = Math.min(1, impact / 18);
        body.velocity.x -= proj.sample.right.x * vn * 1.25;
        body.velocity.z -= proj.sample.right.z * vn * 1.25;
        body.velocity.x *= 0.88;
        body.velocity.z *= 0.88;
      }
    }

    // 2. Solid Roadside Obstacles (Rocks/Pillars)
    for (const obs of this.track.obstacles) {
      const dx = body.position.x - obs.x;
      const dz = body.position.z - obs.z;
      const minR = obs.radius + 1.1;
      const d2 = dx * dx + dz * dz;
      if (d2 < minR * minR && d2 > 0.0001) {
        const d = Math.sqrt(d2);
        const nx = dx / d;
        const nz = dz / d;
        body.position.x = obs.x + nx * minR;
        body.position.z = obs.z + nz * minR;
        const vn = body.velocity.x * nx + body.velocity.z * nz;
        if (vn < 0) {
          v.wallCollisionIntensity = Math.max(v.wallCollisionIntensity, Math.min(1, Math.abs(vn) / 14));
          body.velocity.x -= nx * vn * 1.4;
          body.velocity.z -= nz * vn * 1.4;
          body.velocity.x *= 0.72;
          body.velocity.z *= 0.72;
        }
      }
    }

    // 3. Distance driven & Anti-cheat Checkpoint/Lap Validation
    if (raceActive && !v.finished) {
      let ds = proj.s - prevS;
      const halfL = this.track.totalLength * 0.5;
      if (ds < -halfL) ds += this.track.totalLength;
      if (ds > halfL) ds -= this.track.totalLength;
      if (ds > 0 && ds < 60) {
        v.distanceM += ds;
      }

      // Check ordered checkpoints
      const cpCount = this.track.checkpoints.length;
      const cp = this.track.checkpoints[v.nextCheckpoint];
      if (cp) {
        const dCp = Math.hypot(body.position.x - cp.pos.x, body.position.z - cp.pos.z);
        if (dCp <= cp.radius) {
          v.checkpointsHitThisLap += 1;
          v.lastSafeCheckpoint = {
            x: cp.pos.x,
            y: cp.pos.y + v.halfHeight + 0.4,
            z: cp.pos.z,
            yaw: Math.atan2(-cp.tangent.x, -cp.tangent.z),
            sampleIdx: Math.floor(cp.t * this.track.samples.length) % this.track.samples.length,
          };

          if (v.nextCheckpoint === 0 && v.checkpointsHitThisLap >= cpCount) {
            // Valid Lap Completion!
            const lapTime = Math.max(1000, elapsedMs - v.lapStartMs);
            if (v.bestLapMs === 0 || lapTime < v.bestLapMs) {
              v.bestLapMs = lapTime;
            }
            v.lapStartMs = elapsedMs;
            v.checkpointsHitThisLap = 0;

            if (v.lap >= totalLaps) {
              v.finished = true;
              v.finishTimeMs = elapsedMs;
            } else {
              v.lap += 1;
            }
          }

          v.nextCheckpoint = (v.nextCheckpoint + 1) % cpCount;
        }
      }

      if (v.finished) {
        v.progressScore = totalLaps * 1000 + Math.max(0, 10000000 - v.finishTimeMs) * 0.0001;
      } else {
        const segLen = this.track.totalLength / cpCount;
        const cpStartS = (v.checkpointsHitThisLap % cpCount) * segLen;
        let dFromCp = proj.s - cpStartS;
        if (dFromCp < -this.track.totalLength * 0.5) dFromCp += this.track.totalLength;
        if (dFromCp > this.track.totalLength * 0.5) dFromCp -= this.track.totalLength;
        const segFrac = Math.max(-0.4, Math.min(0.99, dFromCp / segLen));
        v.progressScore = (v.lap - 1) * cpCount + v.checkpointsHitThisLap + segFrac;
      }
    }
  }
}
