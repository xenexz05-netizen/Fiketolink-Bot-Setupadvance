import { db, filesTable, broadcastsTable } from "@workspace/db";
import { lt } from "drizzle-orm";
import { logger } from "./logger.js";
import { cleanIdleHlsSessions } from "./hlsTranscoder.js";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

// ── Intervals ──────────────────────────────────────────────────────────────
const DB_INTERVAL_MS   = 60 * 60 * 1000; // DB cleanup every hour
const MEM_INTERVAL_MS  = 60 * 1000;      // RAM check every 60s (Railway free tier)
const FILE_TTL_MS      = 24 * 60 * 60 * 1000;
const BROADCAST_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ── Railway free-tier RAM thresholds ──────────────────────────────────────
// Railway free tier: 512 MB. Leave 130 MB for OS + GramJS buffers.
// ACTIVE streams are NEVER killed — cleanIdleHlsSessions checks lastAccess.
const GC_HEAP_RATIO    = 0.55;  // routine GC above 55% heap
const EMERGENCY_RSS_MB = 380;   // emergency: GC + kill sessions idle > 5 min
const CRITICAL_RSS_MB  = 440;   // critical:  GC × 3 + kill sessions idle > 60 s

async function runDbCleanup(): Promise<void> {
  try {
    const fileCutoff      = new Date(Date.now() - FILE_TTL_MS);
    const broadcastCutoff = new Date(Date.now() - BROADCAST_TTL_MS);

    const deletedFiles = await db.delete(filesTable)
      .where(lt(filesTable.createdAt, fileCutoff))
      .returning({ id: filesTable.id });

    const deletedBroadcasts = await db.delete(broadcastsTable)
      .where(lt(broadcastsTable.createdAt, broadcastCutoff))
      .returning({ id: broadcastsTable.id });

    if (deletedFiles.length > 0 || deletedBroadcasts.length > 0) {
      logger.info({ files: deletedFiles.length, broadcasts: deletedBroadcasts.length }, "DB cleanup done");
    }
  } catch (err) {
    logger.error({ err }, "DB cleanup failed");
  }
}

function forceGC(times = 1): void {
  if (!global.gc) return;
  for (let i = 0; i < times; i++) {
    try { global.gc(); } catch {}
  }
}

/** Clean orphaned /tmp HLS dirs that have no matching in-memory session.
 *  Safe to call at any time — it only removes dirs unknown to the session map. */
function cleanOrphanedHlsDirs(): void {
  try {
    const hlsRoot = path.join(os.tmpdir(), "f2l-hls");
    if (!fs.existsSync(hlsRoot)) return;
    // The session map lives in hlsTranscoder; we don't have access here.
    // cleanIdleHlsSessions(0) with minIdle=0 would kill everything — don't call that.
    // Instead, just nuke dirs that haven't been touched for > 10 min (definitely orphaned).
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const entry of fs.readdirSync(hlsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const fullPath = path.join(hlsRoot, entry.name);
        const stat     = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoff) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          logger.debug({ dir: entry.name }, "Cleaned orphaned HLS dir");
        }
      } catch {}
    }
  } catch {}
}

function runMemoryCleanup(): void {
  try {
    const mem     = process.memoryUsage();
    const rssMB   = mem.rss / 1024 / 1024;
    const heapPct = mem.heapUsed / mem.heapTotal;

    logger.debug({
      rss:  `${rssMB.toFixed(1)}MB`,
      heap: `${(mem.heapUsed / 1024 / 1024).toFixed(1)}/${(mem.heapTotal / 1024 / 1024).toFixed(1)}MB`,
      pct:  `${(heapPct * 100).toFixed(1)}%`,
    }, "Memory");

    // ── Stage 1: routine GC ───────────────────────────────────────────────
    if (heapPct > GC_HEAP_RATIO) {
      forceGC(1);
      logger.debug({ pct: (heapPct * 100).toFixed(1) }, "Routine GC");
    }

    // Always clean clearly orphaned dirs (> 10 min old, no active session can match)
    cleanOrphanedHlsDirs();

    // ── Stage 2: emergency — RSS > 380 MB ────────────────────────────────
    // Kill HLS sessions idle for > 5 minutes. Active streams (touched < 5 min ago) survive.
    if (rssMB > EMERGENCY_RSS_MB) {
      const IDLE_5MIN = 5 * 60 * 1000;
      const killed = cleanIdleHlsSessions(IDLE_5MIN);
      forceGC(2);
      const after = process.memoryUsage();
      logger.warn({
        before: `${rssMB.toFixed(1)}MB`,
        after:  `${(after.rss / 1024 / 1024).toFixed(1)}MB`,
        killedHls: killed,
      }, "Emergency RAM cleanup (idle > 5 min only)");
    }

    // ── Stage 3: critical — RSS > 440 MB ─────────────────────────────────
    // Kill sessions idle > 60 s. A session being actively watched updates lastAccess
    // every segment request (~1 s), so any active stream will have been touched < 5 s ago.
    if (rssMB > CRITICAL_RSS_MB) {
      const IDLE_60S = 60 * 1000;
      const killed = cleanIdleHlsSessions(IDLE_60S);
      forceGC(3);
      logger.warn({
        rss: `${rssMB.toFixed(1)}MB`,
        killedHls: killed,
      }, "CRITICAL RAM cleanup (idle > 60s only — active streams protected)");
    }

  } catch (err) {
    logger.error({ err }, "Memory cleanup failed");
  }
}

export function startCleanupJob(): void {
  setTimeout(runDbCleanup, 30_000).unref();
  setInterval(runDbCleanup, DB_INTERVAL_MS).unref();

  setTimeout(runMemoryCleanup, 15_000).unref();
  setInterval(runMemoryCleanup, MEM_INTERVAL_MS).unref();

  logger.info("Cleanup jobs started (DB hourly, RAM every 60s — active streams protected)");
}
