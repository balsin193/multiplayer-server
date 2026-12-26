/**
 * HillRush 3D – Multiplayer Server Environment Configuration
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(serverRoot, '..');

// Load local .env first, fallback to repo root .env
for (const envPath of [path.join(serverRoot, '.env'), path.join(repoRoot, '.env')]) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
  }
}

export const ENV = {
  NODE_ENV: process.env.APP_ENV || process.env.NODE_ENV || 'development',
  HOST: process.env.MP_HOST || '0.0.0.0',
  PORT: Number(process.env.PORT || process.env.MP_PORT || 3001),
  TICK_RATE: Math.max(20, Math.min(60, Number(process.env.MP_TICK_RATE || 30))),
  BROADCAST_RATE: Math.max(15, Math.min(30, Number(process.env.MP_BROADCAST_RATE || 20))),
  MAX_PLAYERS_DEFAULT: Math.max(2, Math.min(16, Number(process.env.MP_MAX_PLAYERS_DEFAULT || 8))),
  MAX_PLAYERS_LIMIT: Math.max(8, Math.min(16, Number(process.env.MP_MAX_PLAYERS_LIMIT || 16))),
  CORS_ORIGINS: (process.env.MP_CORS_ORIGINS || '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  AUTH_TOKEN_SECRET: process.env.AUTH_TOKEN_SECRET || 'dev_insecure_change_me_in_env',
  SERVER_API_SECRET: process.env.SERVER_API_SECRET || 'dev_server_secret_change_me',
  GAME_URL: process.env.GAME_URL || 'http://localhost/balbir-game_point/frontend',
  DB: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    database: process.env.DB_NAME || 'hillrush_3d',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASS || '',
  },
};
