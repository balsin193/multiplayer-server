/**
 * HillRush 3D – Socket Authentication & Input Validation Middleware
 */

import crypto from 'node:crypto';
import { ENV } from '../config/env.js';
import { dbService } from '../services/DatabaseService.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function verifyAuthToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac('sha256', ENV.AUTH_TOKEN_SECRET)
    .update(payloadB64)
    .digest('base64url');

  try {
    const a = Buffer.from(sigB64);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (payload.exp && Date.now() / 1000 > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export function sanitizeName(name) {
  const clean = String(name || 'Driver').replace(/[<>"'&]/g, '').trim().slice(0, 24);
  return clean || `Driver_${Math.floor(1000 + Math.random() * 9000)}`;
}

export function sanitizeColor(hex) {
  return /^#[0-9a-fA-F]{6}$/.test(hex || '') ? hex : '#e11d48';
}

export function sanitizeInput(raw) {
  return {
    seq: Number(raw?.seq) || 0,
    throttle: Math.max(0, Math.min(1, Number(raw?.throttle) || 0)),
    brake: Math.max(0, Math.min(1, Number(raw?.brake) || 0)),
    steer: Math.max(-1, Math.min(1, Number(raw?.steer) || 0)),
    handbrake: Boolean(raw?.handbrake),
    nitro: Boolean(raw?.nitro),
  };
}

export async function authenticateSocket(socket, next) {
  try {
    const auth = socket.handshake.auth || {};
    const tokenPayload = verifyAuthToken(auth.token);
    const rawUuid = tokenPayload?.player_uuid || auth.playerUuid || '';
    const playerUuid = UUID_RE.test(rawUuid) ? rawUuid : crypto.randomUUID();
    const displayName = sanitizeName(tokenPayload?.display_name || auth.displayName);
    const isGuest = tokenPayload ? Boolean(tokenPayload.is_guest) : true;
    const avatar = String(auth.avatar || 'helmet-red').replace(/[^a-z0-9-_]/gi, '').slice(0, 32) || 'helmet-red';
    const countryCode = String(auth.countryCode || 'IN').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2) || 'IN';
    const region = ['global', 'asia', 'europe', 'americas'].includes(auth.region) ? auth.region : 'global';

    const ip = socket.handshake.address || '';
    const ban = await dbService.isPlayerBanned(playerUuid, ip);
    if (ban) {
      return next(new Error(`Account suspended: ${ban.reason}`));
    }

    socket.player = {
      uuid: playerUuid,
      name: displayName,
      avatar,
      countryCode,
      region,
      isGuest,
      ip,
    };

    // Per-socket rate limiting bucket
    socket._msgCount = 0;
    socket._msgWindowStart = Date.now();
    next();
  } catch (err) {
    next(err);
  }
}

export function checkSocketRateLimit(socket, maxPerSec = 90) {
  const now = Date.now();
  if (now - socket._msgWindowStart >= 1000) {
    socket._msgWindowStart = now;
    socket._msgCount = 0;
  }
  socket._msgCount += 1;
  return socket._msgCount <= maxPerSec;
}
