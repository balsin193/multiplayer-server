/**
 * HillRush 3D – Deterministic Track Spline & Spatial Query Engine
 * Runs identically in the Browser and Node.js Authoritative Multiplayer Server.
 */

function catmullRom(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (
    (2 * p1) +
    (-p0 + p2) * t +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
    (-p0 + 3 * p1 - 3 * p2 + p3) * t3
  );
}

export class TrackSpline {
  constructor(mapDef) {
    this.mapDef = mapDef;
    this.roadWidth = mapDef.roadWidth || 13.5;
    this.halfRoad = this.roadWidth * 0.5;
    this.shoulderWidth = mapDef.shoulderWidth || 4.0;
    this.wallHalfWidth = this.halfRoad + this.shoulderWidth + (mapDef.corridorExtra || 3.5);
    this.bridgeSpans = mapDef.bridgeSpans || [];
    this.tunnelSpans = mapDef.tunnelSpans || [];
    this.samples = [];
    this.totalLength = 0;
    this.checkpoints = [];
    this.obstacles = [];

    this._buildSamples(mapDef.controlPoints, mapDef.sampleCount || 640);
    this._buildCheckpoints(mapDef.checkpointCount || 12);
    this._buildSolidObstacles();
  }

  _evalClosedSpline(pts, u) {
    const n = pts.length;
    const scaled = ((u % 1) + 1) % 1 * n;
    const i1 = Math.floor(scaled) % n;
    const t = scaled - Math.floor(scaled);
    const i0 = (i1 - 1 + n) % n;
    const i2 = (i1 + 1) % n;
    const i3 = (i1 + 2) % n;

    return {
      x: catmullRom(pts[i0][0], pts[i1][0], pts[i2][0], pts[i3][0], t),
      y: catmullRom(pts[i0][1], pts[i1][1], pts[i2][1], pts[i3][1], t),
      z: catmullRom(pts[i0][2], pts[i1][2], pts[i2][2], pts[i3][2], t),
    };
  }

  _inSpan(t, spans) {
    for (const [a, b] of spans) {
      if (t >= a && t <= b) return true;
    }
    return false;
  }

  _buildSamples(controlPoints, targetCount) {
    // Oversample first to arc-length parameterize smoothly
    const rawCount = 1600;
    const raw = [];
    const cumLen = [0];
    let len = 0;

    for (let i = 0; i < rawCount; i++) {
      const p = this._evalClosedSpline(controlPoints, i / rawCount);
      raw.push(p);
      if (i > 0) {
        const dx = p.x - raw[i - 1].x;
        const dy = p.y - raw[i - 1].y;
        const dz = p.z - raw[i - 1].z;
        len += Math.hypot(dx, dy, dz);
        cumLen.push(len);
      }
    }
    // Closing segment
    const closeDx = raw[0].x - raw[rawCount - 1].x;
    const closeDy = raw[0].y - raw[rawCount - 1].y;
    const closeDz = raw[0].z - raw[rawCount - 1].z;
    this.totalLength = len + Math.hypot(closeDx, closeDy, closeDz);

    // Resample uniformly by arc length
    let rawIdx = 0;
    for (let i = 0; i < targetCount; i++) {
      const targetS = (i / targetCount) * this.totalLength;
      while (rawIdx < rawCount - 2 && cumLen[rawIdx + 1] < targetS) {
        rawIdx++;
      }
      const s0 = cumLen[rawIdx];
      const s1 = rawIdx < rawCount - 1 ? cumLen[rawIdx + 1] : this.totalLength;
      const p0 = raw[rawIdx];
      const p1 = rawIdx < rawCount - 1 ? raw[rawIdx + 1] : raw[0];
      const alpha = s1 > s0 ? (targetS - s0) / (s1 - s0) : 0;

      const pos = {
        x: p0.x + (p1.x - p0.x) * alpha,
        y: p0.y + (p1.y - p0.y) * alpha,
        z: p0.z + (p1.z - p0.z) * alpha,
      };
      this.samples.push({
        idx: i,
        s: targetS,
        t: i / targetCount,
        pos,
        tangent: { x: 0, y: 0, z: -1 },
        right: { x: 1, y: 0, z: 0 },
        normal: { x: 0, y: 1, z: 0 },
        isBridge: this._inSpan(i / targetCount, this.bridgeSpans),
        isTunnel: this._inSpan(i / targetCount, this.tunnelSpans),
      });
    }

    // Compute tangents, right vectors, normals
    const n = this.samples.length;
    for (let i = 0; i < n; i++) {
      const prev = this.samples[(i - 1 + n) % n].pos;
      const next = this.samples[(i + 1) % n].pos;
      let tx = next.x - prev.x;
      let ty = next.y - prev.y;
      let tz = next.z - prev.z;
      const tLen = Math.hypot(tx, ty, tz) || 1;
      tx /= tLen; ty /= tLen; tz /= tLen;

      // Keep road horizontal laterally for intuitive arcade driving: right = normalize(tangent x up)
      let rx = -tz;
      let rz = tx;
      const rLen = Math.hypot(rx, rz) || 1;
      rx /= rLen; rz /= rLen;

      // normal = right x tangent
      let nx = 0 * tz - rz * ty;
      let ny = rz * tx - rx * tz;
      let nz = rx * ty - 0 * tx;
      const nLen = Math.hypot(nx, ny, nz) || 1;
      nx /= nLen; ny /= nLen; nz /= nLen;

      this.samples[i].tangent = { x: tx, y: ty, z: tz };
      this.samples[i].right = { x: rx, y: 0, z: rz };
      this.samples[i].normal = { x: nx, y: ny, z: nz };
    }
  }

  _buildCheckpoints(count) {
    for (let i = 0; i < count; i++) {
      const t = i / count;
      const s = this.getSampleAtT(t);
      this.checkpoints.push({
        index: i,
        t,
        s: s.s,
        pos: { ...s.pos },
        tangent: { ...s.tangent },
        right: { ...s.right },
        radius: this.wallHalfWidth + 3.0,
      });
    }
  }

  _buildSolidObstacles() {
    // Deterministic roadside boulders / pillars along shoulders (well outside main tarmac)
    const n = this.samples.length;
    const count = 28;
    for (let i = 1; i < count; i++) {
      const idx = Math.floor((i / count) * n);
      const s = this.samples[idx];
      if (s.isBridge || s.isTunnel || s.t < 0.04 || s.t > 0.96) continue;
      const side = i % 2 === 0 ? 1 : -1;
      const offset = side * (this.halfRoad + this.shoulderWidth + 0.5);
      const radius = 1.05 + ((i * 37) % 10) * 0.06;
      this.obstacles.push({
        x: s.pos.x + s.right.x * offset,
        y: s.pos.y,
        z: s.pos.z + s.right.z * offset,
        radius,
        sampleIdx: idx,
      });
    }
  }

  getSampleAtT(t) {
    const wrapped = ((t % 1) + 1) % 1;
    const idx = Math.floor(wrapped * this.samples.length) % this.samples.length;
    return this.samples[idx];
  }

  getSampleAtS(s) {
    const wrapped = ((s % this.totalLength) + this.totalLength) % this.totalLength;
    return this.getSampleAtT(wrapped / this.totalLength);
  }

  /**
   * Returns start grid transform for slot index 0..7 behind start/finish line.
   */
  getStartSlot(slotIndex = 0) {
    const row = Math.floor(slotIndex / 2);
    const col = slotIndex % 2 === 0 ? -1 : 1;
    const backDist = 8 + row * 7.5;
    const s = ((this.totalLength - backDist) % this.totalLength + this.totalLength) % this.totalLength;
    const sample = this.getSampleAtS(s);
    const lat = col * 2.7;
    const yaw = Math.atan2(-sample.tangent.x, -sample.tangent.z);
    return {
      x: sample.pos.x + sample.right.x * lat,
      y: sample.pos.y + 0.35,
      z: sample.pos.z + sample.right.z * lat,
      yaw,
      sampleIdx: sample.idx,
      s: sample.s,
      t: sample.t,
    };
  }

  /**
   * Projects world (x, z) onto nearest spline sample.
   * Uses hintIdx window first for O(1) runtime speed, falling back to full scan if distant.
   */
  projectPoint(x, z, hintIdx = -1) {
    const n = this.samples.length;
    let bestIdx = 0;
    let bestDistSq = Infinity;

    if (hintIdx >= 0 && hintIdx < n) {
      const window = 32;
      for (let offset = -window; offset <= window; offset++) {
        const idx = (hintIdx + offset + n) % n;
        const p = this.samples[idx].pos;
        const dx = x - p.x;
        const dz = z - p.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestIdx = idx;
        }
      }
    }

    // Fallback global scan if far from hint (e.g. respawn or init)
    if (bestDistSq > 1600) {
      bestDistSq = Infinity;
      for (let idx = 0; idx < n; idx++) {
        const p = this.samples[idx].pos;
        const dx = x - p.x;
        const dz = z - p.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestIdx = idx;
        }
      }
    }

    const s = this.samples[bestIdx];
    const dx = x - s.pos.x;
    const dz = z - s.pos.z;
    const lateralOffset = dx * s.right.x + dz * s.right.z;
    const alongOffset = dx * s.tangent.x + dz * s.tangent.z;
    const absLat = Math.abs(lateralOffset);

    // Bridge/tunnel walls are tighter (guardrails right at edge of road+1m)
    const wallLimit = (s.isBridge || s.isTunnel)
      ? this.halfRoad + 0.8
      : this.wallHalfWidth;

    const roadSlopeY = s.pos.y + alongOffset * s.tangent.y;
    const extraShoulder = Math.max(0, absLat - (this.halfRoad + this.shoulderWidth));
    const groundY = s.isBridge
      ? roadSlopeY
      : roadSlopeY + Math.sin(x * 0.08) * Math.cos(z * 0.08) * Math.min(0.8, extraShoulder * 0.15);

    return {
      sampleIdx: bestIdx,
      sample: s,
      s: (s.s + alongOffset + this.totalLength) % this.totalLength,
      t: ((s.s + alongOffset + this.totalLength) % this.totalLength) / this.totalLength,
      lateralOffset,
      absLat,
      roadY: roadSlopeY,
      groundY,
      isOffRoad: absLat > this.halfRoad + 0.4,
      wallLimit,
      wallExceeded: absLat > wallLimit,
      isBridge: s.isBridge,
      isTunnel: s.isTunnel,
    };
  }

  /**
   * Procedural mountain/valley terrain height outside the track corridor (for visual mesh).
   */
  getMountainTerrainY(x, z) {
    const proj = this.projectPoint(x, z);
    const distFromRoad = Math.sqrt((x - proj.sample.pos.x) ** 2 + (z - proj.sample.pos.z) ** 2);
    const baseRoadY = proj.roadY;

    if (distFromRoad <= this.halfRoad + this.shoulderWidth) {
      return baseRoadY - 0.06;
    }

    const blend = Math.min(1, (distFromRoad - (this.halfRoad + this.shoulderWidth)) / 24);
    const ridge1 = Math.sin(x * 0.015) * Math.cos(z * 0.014) * 26;
    const ridge2 = Math.abs(Math.sin(x * 0.032 + z * 0.025)) * 18;
    const valleyDrop = proj.isBridge ? -18 : 0;
    const mountainOffset = (ridge1 + ridge2 + 6 + valleyDrop) * blend;
    return baseRoadY - 0.15 + mountainOffset;
  }
}
