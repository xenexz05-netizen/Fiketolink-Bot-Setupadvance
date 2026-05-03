import { db, filesTable, broadcastsTable } from "@workspace/db";
import { lt } from "drizzle-orm";
import { logger } from "./logger.js";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

// ── Intervals ──────────────────────────────────────────────────────────────
const DB_INTERVAL_MS     = 60 * 60 * 1000;  // DB cleanup every hour
const MEM_INTERVAL_MS    = 60 * 1000;        // RAM check every 60s (Railway free tier)
const FILE_TTL_MS        = 24 * 60 * 60 * 1000;
const BROADCAST_TTL_MS   = 7 * 24 * 60 * 60 * 1000;
const HLS_ORPHAN_AGE_MS  = 5 * 60 * 1000;   // Kill HLS dirs older than 5 min

// ── Railway free-tier thresholds ───────────────────────────────────────────
// Railway free tier gives 512 MB RAM; leave 150 MB headroom for OS + GramJS
const GC_HEAP_RATIO      = 0.55;   // force GC when heap > 55%
const EMERGENCY_RSS_MB   = 380;    // aggressive cleanup above 380 MB RSS
const CRITICAL_RSS_MB    = 440;    // kill HLS sessions above 440 MB RSS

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

function killAllHlsSessions(): void {
  try {
    // Dynamically import to avoid circular — just nuke the HLS tmp dir on disk
    const hlsRoot = path.join(os.tmpdir(), "f2l-hls");
    if (!fs.existsSync(hlsRoot)) return;
    const entries = fs.readdirSync(hlsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        fs.rmSync(path.join(hlsRoot, entry.name), { recursive: true, force: true });
      } catch {}
    }
    logger.warn("CRITICAL RAM: killed all HLS temp dirs");
  } catch {}
}

function cleanHlsOrphans(): void {
  try {
    const hlsRoot = path.join(os.tmpdir(), "f2l-hls");
    const now     = Date.now();
    if (!fs.existsSync(hlsRoot)) return;
    const entries = fs.readdirSync(hlsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const fullPath = path.join(hlsRoot, entry.name);
        const stat     = fs.statSync(fullPath);
        if (now - stat.mtimeMs > HLS_ORPHAN_AGE_MS) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          logger.debug({ dir: entry.name }, "Cleaned orphaned HLS dir");
        }
      } catch {}
    }
  } catch {}
}

function runMemoryCleanup(): void {
  try {
    const mem    = process.memoryUsage();
    const rssMB  = mem.rss / 1024 / 1024;
    const heapPct = mem.heapUsed / mem.heapTotal;

    // Always log so Railway dashboard shows usage
    logger.debug({
      rss:  `${rssMB.toFixed(1)}MB`,
      heap: `${(mem.heapUsed / 1024 / 1024).toFixed(1)}/${(mem.heapTotal / 1024 / 1024).toFixed(1)}MB`,
      pct:  `${(heapPct * 100).toFixed(1)}%`,
    }, "Memory");

    // ── Stage 1: routine GC when heap > 55% ──────────────────────────────
    if (heapPct > GC_HEAP_RATIO) {
      forceGC(1);
      logger.debug({ pct: (heapPct * 100).toFixed(1) }, "Routine GC");
    }

    // ── Stage 2: emergency GC + orphan HLS cleanup above 380 MB RSS ──────
    if (rssMB > EMERGENCY_RSS_MB) {
      logger.warn({ rss: `${rssMB.toFixed(1)}MB` }, "High RSS — running emergency cleanup");
      cleanHlsOrphans();
      forceGC(2);
      // Re-read after GC
      const after = process.memoryUsage();
      logger.info({
        before: `${rssMB.toFixed(1)}MB`,
        after:  `${(after.rss / 1024 / 1024).toFixed(1)}MB`,
      }, "Emergency cleanup done");
    }

    // ── Stage 3: critical — kill all HLS sessions above 440 MB RSS ───────
    if (rssMB > CRITICAL_RSS_MB) {
      logger.warn({ rss: `${rssMB.toFixed(1)}MB` }, "CRITICAL RAM — killing HLS sessions");
      killAllHlsSessions();
      forceGC(3);
    }

    // ── Routine: clean orphaned HLS dirs every cleanup cycle ─────────────
    cleanHlsOrphans();

  } catch (err) {
    logger.error({ err }, "Memory cleanup failed");
  }
}

export function startCleanupJob(): void {
  // Stagger startup so it doesn't run while bot is connecting
  setTimeout(runDbCleanup, 30_000).unref();
  setInterval(runDbCleanup, DB_INTERVAL_MS).unref();

  setTimeout(runMemoryCleanup, 15_000).unref();
  setInterval(runMemoryCleanup, MEM_INTERVAL_MS).unref();

  logger.info("Cleanup jobs started (DB hourly, RAM every 60s, HLS orphan on each cycle)");
}
