/**
 * HillRush 3D – MySQL Persistent Storage Bridge for Multiplayer Server
 * Only stores rooms, results, rewards, and ban checks (never real-time ticks).
 * Gracefully degrades if MySQL is offline during standalone server testing.
 */

import mysql from 'mysql2/promise';
import crypto from 'node:crypto';
import { ENV } from '../config/env.js';

class DatabaseService {
  constructor() {
    this.pool = null;
    this.connected = false;
  }

  async init() {
    try {
      this.pool = mysql.createPool({
        host: ENV.DB.host,
        port: ENV.DB.port,
        database: ENV.DB.database,
        user: ENV.DB.user,
        password: ENV.DB.password,
        waitForConnections: true,
        connectionLimit: 10,
        queueLimit: 0,
      });
      await this.pool.query('SELECT 1');
      this.connected = true;
      console.log(`[DB] Connected to MySQL (${ENV.DB.host}:${ENV.DB.port}/${ENV.DB.database})`);
    } catch (err) {
      this.connected = false;
      console.warn(`[DB] MySQL unavailable (${err.message}); multiplayer will run in memory-only mode.`);
    }
  }

  async isPlayerBanned(playerUuid, ipAddress) {
    if (!this.connected) return null;
    try {
      const [rows] = await this.pool.query(
        `SELECT reason, expires_at FROM banned_users
         WHERE is_active = 1
           AND (expires_at IS NULL OR expires_at > NOW())
           AND (player_uuid = ? OR ip_address = ?)
         LIMIT 1`,
        [playerUuid || '', ipAddress || '']
      );
      return rows[0] || null;
    } catch {
      return null;
    }
  }

  async getRewardConfig() {
    const defaults = { first: 100, second: 50, completion: 10, record: 25 };
    if (!this.connected) return defaults;
    try {
      const [rows] = await this.pool.query(
        `SELECT setting_key, setting_value FROM game_settings WHERE setting_group = 'rewards'`
      );
      for (const r of rows) {
        if (r.setting_key === 'reward_first_place') defaults.first = Number(r.setting_value) || 100;
        if (r.setting_key === 'reward_second_place') defaults.second = Number(r.setting_value) || 50;
        if (r.setting_key === 'reward_completion') defaults.completion = Number(r.setting_value) || 10;
        if (r.setting_key === 'reward_personal_record') defaults.record = Number(r.setting_value) || 25;
      }
    } catch {
      // keep defaults
    }
    return defaults;
  }

  async upsertRoom(room) {
    if (!this.connected) return;
    try {
      await this.pool.query(
        `INSERT INTO game_rooms
         (room_code, room_name, host_player_uuid, host_name, mode, region, map_slug, vehicle_category, weather, max_players, laps, race_distance_m, status, invite_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           map_slug = VALUES(map_slug),
           weather = VALUES(weather),
           laps = VALUES(laps),
           status = VALUES(status)`,
        [
          room.code,
          room.name.slice(0, 80),
          room.hostUuid,
          room.hostName.slice(0, 60),
          ['online', 'quick_match', 'championship'].includes(room.mode) ? room.mode : 'private',
          room.region || 'global',
          room.mapSlug,
          room.vehicleCategory,
          room.weather,
          room.maxPlayers,
          room.laps,
          room.raceDistanceM || 6600,
          room.status,
          room.inviteUrl || '',
        ]
      );
    } catch (err) {
      console.warn('[DB] upsertRoom failed:', err.message);
    }
  }

  async syncRoomPlayers(room) {
    if (!this.connected) return;
    try {
      const [roomRows] = await this.pool.query(`SELECT id FROM game_rooms WHERE room_code = ? LIMIT 1`, [room.code]);
      const roomId = roomRows[0]?.id;
      if (!roomId) return;

      for (const p of room.players.values()) {
        await this.pool.query(
          `INSERT INTO room_players
           (room_id, player_uuid, player_name, is_guest, vehicle_slug, vehicle_color, is_ready, is_connected, connection_quality, ping_ms, slot_index)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             vehicle_slug = VALUES(vehicle_slug),
             vehicle_color = VALUES(vehicle_color),
             is_ready = VALUES(is_ready),
             is_connected = VALUES(is_connected),
             connection_quality = VALUES(connection_quality),
             ping_ms = VALUES(ping_ms),
             slot_index = VALUES(slot_index)`,
          [
            roomId,
            p.uuid,
            p.name.slice(0, 60),
            p.isGuest ? 1 : 0,
            p.vehicleSlug,
            p.vehicleColor,
            p.ready ? 1 : 0,
            p.connected ? 1 : 0,
            p.connectionQuality || 'good',
            p.pingMs || 40,
            p.slotIndex || 0,
          ]
        );
      }
    } catch {
      // non-fatal
    }
  }

  async recordRaceResults(room, standings, raceUuid, durationMs) {
    if (!this.connected || !standings.length) return;
    const rewards = await this.getRewardConfig();
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();

      const [roomRows] = await conn.query(`SELECT id FROM game_rooms WHERE room_code = ? LIMIT 1`, [room.code]);
      const roomId = roomRows[0]?.id || null;
      const winner = standings[0];
      const sig = crypto
        .createHmac('sha256', ENV.SERVER_API_SECRET)
        .update(`${raceUuid}:${winner.uuid}:${winner.finishTimeMs}`)
        .digest('hex');

      const [raceIns] = await conn.query(
        `INSERT INTO races
         (race_uuid, room_id, mode, map_slug, weather, laps, player_count, winner_player_uuid, winner_name, status, duration_ms, server_signature, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, NOW() - INTERVAL ? SECOND, NOW())`,
        [
          raceUuid,
          roomId,
          room.mode === 'quick_match' ? 'quick_match' : room.mode === 'online' ? 'online' : 'private',
          room.mapSlug,
          room.weather,
          room.laps,
          standings.length,
          winner.uuid,
          winner.name.slice(0, 60),
          Math.round(durationMs),
          sig,
          Math.max(1, Math.round(durationMs / 1000)),
        ]
      );
      const raceId = raceIns.insertId;

      for (const s of standings) {
        const coins = s.coinsAwarded ?? (s.position === 1 ? rewards.first : s.position === 2 ? rewards.second : s.position === 3 ? 35 : rewards.completion);
        const xp = s.xpAwarded ?? (s.position === 1 ? 150 : s.position === 2 ? 110 : s.position === 3 ? 85 : 50);

        await conn.query(
          `INSERT INTO race_results
           (race_id, player_uuid, player_name, country_code, is_guest, vehicle_slug, final_position, total_time_ms, best_lap_ms, max_speed_kmh, distance_m, checkpoints_completed, laps_completed, drift_score, near_misses, xp_awarded, coins_awarded, is_personal_record, reward_claimed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)`,
          [
            raceId,
            s.uuid,
            s.name.slice(0, 60),
            s.countryCode || 'IN',
            s.isGuest ? 1 : 0,
            s.vehicleSlug,
            s.position,
            Math.round(s.finishTimeMs),
            Math.round(s.bestLapMs || 0),
            Number(s.maxSpeedKmh || 0).toFixed(2),
            Number(s.distanceM || 0).toFixed(2),
            s.checkpointsCompleted || 0,
            s.lapsCompleted || 0,
            s.driftScore || 0,
            s.nearMisses || 0,
            xp,
            coins,
          ]
        );

        // Award coins idempotently
        await conn.query(
          `INSERT INTO player_coins (player_uuid, balance, total_earned, total_spent)
           VALUES (?, ?, ?, 0)
           ON DUPLICATE KEY UPDATE
             balance = balance + VALUES(balance),
             total_earned = total_earned + VALUES(total_earned)`,
          [s.uuid, coins, coins]
        );
        const [balRows] = await conn.query(`SELECT balance FROM player_coins WHERE player_uuid = ? LIMIT 1`, [s.uuid]);
        const newBal = balRows[0]?.balance ?? coins;
        const txType = s.position === 1 ? 'race_win' : s.position === 2 ? 'race_second' : 'race_completion';
        await conn.query(
          `INSERT IGNORE INTO coin_transactions (player_uuid, amount, balance_after, tx_type, reference_id, description)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [s.uuid, coins, newBal, txType, raceUuid, `Multiplayer ${room.mapSlug} #${s.position}`]
        );

        // Update stats
        await conn.query(
          `INSERT INTO player_statistics
           (player_uuid, total_races, total_wins, total_losses, best_race_time_ms, best_lap_time_ms, highest_speed_kmh, total_distance_m)
           VALUES (?, 1, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             total_races = total_races + 1,
             total_wins = total_wins + VALUES(total_wins),
             total_losses = total_losses + VALUES(total_losses),
             best_race_time_ms = IF(best_race_time_ms IS NULL OR VALUES(best_race_time_ms) < best_race_time_ms, VALUES(best_race_time_ms), best_race_time_ms),
             best_lap_time_ms = IF(best_lap_time_ms IS NULL OR (VALUES(best_lap_time_ms) > 0 AND VALUES(best_lap_time_ms) < best_lap_time_ms), VALUES(best_lap_time_ms), best_lap_time_ms),
             highest_speed_kmh = GREATEST(highest_speed_kmh, VALUES(highest_speed_kmh)),
             total_distance_m = total_distance_m + VALUES(total_distance_m)`,
          [
            s.uuid,
            s.position === 1 ? 1 : 0,
            s.position > 1 ? 1 : 0,
            Math.round(s.finishTimeMs),
            Math.round(s.bestLapMs || 0),
            Number(s.maxSpeedKmh || 0),
            Number(s.distanceM || 0),
          ]
        );

        // Update leaderboard
        const scoreDelta = s.position === 1 ? 150 : 60;
        await conn.query(
          `INSERT INTO leaderboard
           (player_uuid, player_name, avatar, map_slug, mode, best_lap_ms, best_race_ms, max_speed_kmh, total_wins, level, score, period_date)
           VALUES (?, ?, ?, ?, 'online', ?, ?, ?, ?, 1, ?, CURDATE())
           ON DUPLICATE KEY UPDATE
             player_name = VALUES(player_name),
             best_lap_ms = IF(best_lap_ms IS NULL OR (VALUES(best_lap_ms) > 0 AND VALUES(best_lap_ms) < best_lap_ms), VALUES(best_lap_ms), best_lap_ms),
             best_race_ms = IF(best_race_ms IS NULL OR VALUES(best_race_ms) < best_race_ms, VALUES(best_race_ms), best_race_ms),
             max_speed_kmh = GREATEST(max_speed_kmh, VALUES(max_speed_kmh)),
             total_wins = total_wins + VALUES(total_wins),
             score = score + VALUES(score)`,
          [
            s.uuid,
            s.name.slice(0, 60),
            s.avatar || 'helmet-red',
            room.mapSlug,
            Math.round(s.bestLapMs || 0) || null,
            Math.round(s.finishTimeMs),
            Number(s.maxSpeedKmh || 0),
            s.position === 1 ? 1 : 0,
            scoreDelta,
          ]
        );
      }

      if (roomId) {
        await conn.query(`UPDATE game_rooms SET status = 'finished', ended_at = NOW() WHERE id = ?`, [roomId]);
      }

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      console.warn('[DB] recordRaceResults failed:', err.message);
    } finally {
      conn.release();
    }
  }
}

export const dbService = new DatabaseService();
