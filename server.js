/**
 * HillRush 3D – Node.js Authoritative Multiplayer Server Entrypoint
 */

import http from 'node:http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { Server as SocketIOServer } from 'socket.io';
import { ENV } from './config/env.js';
import { dbService } from './services/DatabaseService.js';
import { authenticateSocket } from './middleware/auth.js';
import { RoomManager } from './rooms/RoomManager.js';
import { registerSocketHandlers } from './sockets/socketHandler.js';

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(express.json({ limit: '64kb' }));

const corsOptions = {
  origin: ENV.CORS_ORIGINS.includes('*') ? true : ENV.CORS_ORIGINS,
  credentials: true,
};
app.use(cors(corsOptions));

app.use(rateLimit({
  windowMs: 60 * 1000,
  max: 180,
  standardHeaders: true,
  legacyHeaders: false,
}));

const httpServer = http.createServer(app);
const io = new SocketIOServer(httpServer, {
  cors: corsOptions,
  pingInterval: 10000,
  pingTimeout: 12000,
  transports: ['websocket', 'polling'],
});

const roomManager = new RoomManager(io);
io.use(authenticateSocket);
registerSocketHandlers(io, roomManager);

// Health & Admin Monitoring Endpoints
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'BIRAX Multiplayer Server',
    uptimeSec: Math.round(process.uptime()),
    dbConnected: dbService.connected,
    tickRate: ENV.TICK_RATE,
    broadcastRate: ENV.BROADCAST_RATE,
    ...roomManager.getStatsSummary(),
  });
});

app.get('/status', (req, res) => {
  const secret = req.headers['x-server-secret'] || req.query.secret;
  if (ENV.NODE_ENV === 'production' && secret !== ENV.SERVER_API_SECRET) {
    return res.status(403).json({ ok: false, error: 'Forbidden' });
  }
  res.json({
    ok: true,
    timestamp: new Date().toISOString(),
    dbConnected: dbService.connected,
    ...roomManager.getStatsSummary(),
  });
});

await dbService.init();

httpServer.listen(ENV.PORT, ENV.HOST, () => {
  console.log(`[BIRAX Multiplayer] Listening on http://${ENV.HOST}:${ENV.PORT} (tick=${ENV.TICK_RATE}Hz, net=${ENV.BROADCAST_RATE}Hz, maxLimit=${ENV.MAX_PLAYERS_LIMIT})`);
});
