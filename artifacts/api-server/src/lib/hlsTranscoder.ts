import { spawn, ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { streamFileByMessage } from "./gramjsClient.js";
import { logger } from "./logger.js";

const HLS_TMP_ROOT = path.join(os.tmpdir(), "f2l-hls");
fs.mkdirSync(HLS_TMP_ROOT, { recursive: true });

// ── Ultra-smooth HLS tuning ───────────────────────────────────────────────
// 1s segments: player only needs to buffer 1-2s before starting — instant play
// pre-buffer 4 segments = 4s ready before first byte sent to player
// hls_list_size=0: keep ALL segments so seeking works across entire video
// MAX_CONCURRENT=3: 3 simultaneous ffmpeg sessions without OOM
// ─────────────────────────────────────────────────────────────────────────
const SESSION_TTL_MS     = 5 * 60 * 1000;  // 5 min idle eviction (was 10 — saves RAM)
const MAX_CONCURRENT     = 2;              // 2 sessions max on Railway free tier
const STARTUP_TIMEOUT_MS = 45_000;
const SEGMENT_WAIT_MS    = 15_000;

const HLS_SEGMENT_TIME    = 1;   // 1s segments — instant start
const HLS_TARGET_DURATION = 2;
const HLS_LIST_SIZE       = 0;   // keep ALL segments — full seek support
const HLS_PREBUFFER_SEGS  = 2;   // 2 segments (2s) ready before serving — saves RAM vs 4

interface HlsSession {
  id: string;
  dir: string;
  playlistPath: string;
  ffmpeg: ChildProcess | null;
  ready: Promise<void>;
  lastAccess: number;
  done: boolean;
  failed: boolean;
}

const sessions = new Map<string, HlsSession>();

export function getOrCreateSession(videoId: string, chatId: number, messageId: number): HlsSession {
  const existing = sessions.get(videoId);
  if (existing && !existing.failed) {
    existing.lastAccess = Date.now();
    return existing;
  }
  if (existing?.failed) {
    sessions.delete(videoId);
    try { fs.rmSync(existing.dir, { recursive: true, force: true }); } catch {}
  }

  // Free tier: kill the oldest session to make room
  if (sessions.size >= MAX_CONCURRENT) {
    const oldest = [...sessions.entries()]
      .sort((a, b) => a[1].lastAccess - b[1].lastAccess)[0];
    if (oldest) {
      const [oid, os_] = oldest;
      try { os_.ffmpeg?.kill("SIGKILL"); } catch {}
      try { fs.rmSync(os_.dir, { recursive: true, force: true }); } catch {}
      sessions.delete(oid);
      logger.info({ oid }, "HLS: evicted session (free tier limit)");
    }
  }

  const s = createSession(videoId, chatId, messageId);
  sessions.set(videoId, s);
  return s;
}

function createSession(videoId: string, chatId: number, messageId: number, encode = false): HlsSession {
  const dir          = path.join(HLS_TMP_ROOT, videoId);
  const playlistPath = path.join(dir, "index.m3u8");
  fs.mkdirSync(dir, { recursive: true });

  // ffmpeg args — copy path (H.264/H.265 passthrough, zero CPU):
  // - fflags +igndts: tolerate DTS discontinuities (very common in pirated MKV/AVI)
  //   REMOVED +discardcorrupt: was silently throwing away ALL packets in files with
  //   DTS issues, producing empty output → ffmpeg exit 8 "format detection failure"
  //   REMOVED +fastseek: meaningless on pipe input, can corrupt demux state
  // - probesize 5 MB + analyzeduration 2s: robust for any container from pipe
  // - map 0:v:0 / 0:a:0: explicit first video+audio only; ignores attachments/fonts/extra tracks
  // - ignore_unknown: silently skip streams ffmpeg can't mux (chapters, data, etc.)
  // - max_muxing_queue_size 4096: prevents DTS-interleave overflow on complex MKV
  // - ar 48000: standard video sample rate (44100 can cause A/V drift in TS mux)
  const copyArgs = [
    "-y",
    "-loglevel",          "warning",       // warning so errors appear in logs
    "-fflags",            "+genpts+igndts", // igndts = tolerate bad DTS (pirated MKV)
    "-probesize",         "5000000",       // 5 MB — robust for complex containers
    "-analyzeduration",   "2000000",       // 2 s analysis — handles slow pipe start
    "-thread_queue_size", "2048",
    "-threads",           "2",
    "-i",                 "pipe:0",
    "-map",               "0:v:0",         // first video stream only
    "-map",               "0:a:0",         // first audio stream only
    "-ignore_unknown",                     // skip attachment/data/chapter streams
    "-max_muxing_queue_size", "4096",      // prevent queue overflow on DTS reorder
    "-c:v",               "copy",
    "-c:a",               "aac",
    "-b:a",               "192k",          // 192k for clean downmix from EAC3/DTS 5.1
    "-ac",                "2",
    "-ar",                "48000",         // 48 kHz — standard for video, avoids drift
    "-sn",
    "-f",                 "hls",
    "-hls_time",          String(HLS_SEGMENT_TIME),
    "-hls_list_size",     String(HLS_LIST_SIZE),
    "-hls_flags",         "independent_segments+temp_file",
    "-hls_segment_type",  "mpegts",
    "-hls_segment_filename", path.join(dir, "seg-%05d.ts"),
    "-hls_allow_cache",   "1",
    playlistPath,
  ];

  const encodeArgs = [
    "-y",
    "-loglevel",          "warning",
    "-fflags",            "+genpts+igndts",
    "-probesize",         "5000000",
    "-analyzeduration",   "2000000",
    "-thread_queue_size", "2048",
    "-threads",           "2",
    "-i",                 "pipe:0",
    "-map",               "0:v:0",
    "-map",               "0:a:0",
    "-ignore_unknown",
    "-max_muxing_queue_size", "4096",
    "-c:v",               "libx264",
    "-preset",            "ultrafast",
    "-tune",              "zerolatency",
    "-crf",               "26",
    "-pix_fmt",           "yuv420p",
    "-profile:v",         "high",
    "-level",             "4.1",
    "-maxrate",           "4000k",
    "-bufsize",           "8000k",
    "-g",                 "24",
    "-keyint_min",        "24",
    "-sc_threshold",      "0",
    "-c:a",               "aac",
    "-b:a",               "192k",
    "-ac",                "2",
    "-ar",                "48000",
    "-sn",
    "-f",                 "hls",
    "-hls_time",          String(HLS_SEGMENT_TIME),
    "-hls_list_size",     String(HLS_LIST_SIZE),
    "-hls_flags",         "independent_segments+temp_file",
    "-hls_segment_type",  "mpegts",
    "-hls_segment_filename", path.join(dir, "seg-%05d.ts"),
    "-hls_allow_cache",   "1",
    playlistPath,
  ];

  const ff = spawn("ffmpeg", encode ? encodeArgs : copyArgs);

  const session: HlsSession = {
    id: videoId, dir, playlistPath,
    ffmpeg: ff,
    ready: Promise.resolve(),
    lastAccess: Date.now(),
    done: false, failed: false,
  };

  ff.stderr?.on("data", (d: Buffer) => {
    const msg = d.toString().trim();
    if (!msg) return;
    // Log at warn so ffmpeg errors always appear in production logs
    logger.warn({ videoId, encode }, `ffmpeg: ${msg.slice(0, 300)}`);
  });

  ff.on("close", (code) => {
    logger.info({ videoId, code, encode }, "ffmpeg HLS exited");
    session.done = true;
    if (code !== 0 && code !== null && !encode && !session.failed) {
      // ANY copy-mode failure → auto-retry with full encode.
      // Don't wait for specific error messages — exit code alone is enough signal.
      logger.info({ videoId, code }, "ffmpeg copy failed → auto-retry with encode");
      sessions.delete(videoId);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      const s2 = createSession(videoId, chatId, messageId, true);
      sessions.set(videoId, s2);
    } else if (code !== 0 && code !== null) {
      session.failed = true;
    }
  });

  ff.on("error", (err) => {
    logger.error({ err, videoId }, "ffmpeg spawn error");
    session.failed = true;
  });

  if (ff.stdin) {
    ff.stdin.on("error", (err) => {
      const errCode = (err as any).code;
      // EPIPE / ERR_STREAM_DESTROYED = ffmpeg closed stdin normally (it finished or
      // exited). These are NOT failures — do NOT set session.failed here.
      if (errCode === "EPIPE" || errCode === "ERR_STREAM_DESTROYED") return;
      logger.error({ err, videoId }, "ffmpeg stdin error");
      session.failed = true;
    });
  }

  ff.on("exit", (code) => {
    if (code !== null && code !== 0 && !session.done && !session.failed) {
      session.failed = true;
    }
  });

  streamFileByMessage(chatId, messageId, async (chunk) => {
    if (!ff.stdin || ff.stdin.destroyed) return false;
    try {
      const ok = ff.stdin.write(chunk);
      if (!ok) {
        await new Promise<void>((resolve) => {
          const onDrain = () => { ff.stdin!.off("close", onClose); resolve(); };
          const onClose = () => { ff.stdin!.off("drain", onDrain); resolve(); };
          ff.stdin!.once("drain", onDrain);
          ff.stdin!.once("close", onClose);
        });
      }
      return !session.failed;
    } catch { return false; }
  })
    .then(() => { try { ff.stdin?.end(); } catch {} })
    .catch((err) => {
      logger.error({ err, videoId }, "gramjs→ffmpeg pipe failed");
      session.failed = true;
      try { ff.kill("SIGKILL"); } catch {}
    });

  // Pre-buffer 4 segments (4s) before serving playlist — eliminates initial stutter
  session.ready = waitForSegments(session, HLS_PREBUFFER_SEGS, STARTUP_TIMEOUT_MS);
  return session;
}

function waitForSegments(session: HlsSession, min: number, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const startedAt = Date.now();
    const tick = setInterval(() => {
      if (session.failed) { clearInterval(tick); reject(new Error("HLS transcoder failed")); return; }

      try {
        const files = fs.readdirSync(session.dir).filter(f => f.endsWith(".ts") && !f.includes("tmp"));
        if (files.length >= min) { clearInterval(tick); resolve(); return; }
      } catch {}

      if (fs.existsSync(session.playlistPath)) {
        try {
          const content = fs.readFileSync(session.playlistPath, "utf-8");
          if ((content.match(/\.ts/g) || []).length >= min) { clearInterval(tick); resolve(); return; }
        } catch {}
      }

      if (session.done && !fs.existsSync(session.playlistPath)) {
        clearInterval(tick); session.failed = true;
        reject(new Error("ffmpeg exited before playlist")); return;
      }

      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(tick);
        if (fs.existsSync(session.playlistPath)) {
          logger.warn({ videoId: session.id }, "HLS timeout — serving partial");
          resolve();
        } else {
          session.failed = true;
          reject(new Error("HLS startup timeout"));
        }
      }
    }, 200);
  });
}

export async function readPlaylist(videoId: string, chatId: number, messageId: number, req?: any): Promise<string> {
  const s = getOrCreateSession(videoId, chatId, messageId);
  if (req) {
    req.on("close", () => { s.lastAccess = Date.now() - SESSION_TTL_MS; });
  }
  await s.ready;
  return fs.readFileSync(s.playlistPath, "utf-8");
}

export async function getSegmentFile(videoId: string, segName: string, req?: any): Promise<string | null> {
  const s = sessions.get(videoId);
  if (!s) return null;
  if (!/^seg-\d+\.ts$/.test(segName)) return null;
  if (req) req.on("close", () => { s.lastAccess = Date.now() - SESSION_TTL_MS; });
  s.lastAccess = Date.now();

  const p = path.join(s.dir, segName);
  const start = Date.now();
  while (!fs.existsSync(p)) {
    if (s.failed) return null;
    // If done, wait a bit more for the file to be fully flushed
    if (s.done && Date.now() - start > 3_000) {
      return fs.existsSync(p) ? p : null;
    }
    if (Date.now() - start > SEGMENT_WAIT_MS) return null;
    await new Promise(r => setTimeout(r, 100));
  }
  return p;
}

/** Live status of an HLS session — polled by the client progress bar every 300 ms */
export function getSessionStatus(videoId: string): {
  segments: number; prebufferNeeded: number; ready: boolean; failed: boolean;
} {
  const s = sessions.get(videoId);
  if (!s) return { segments: 0, prebufferNeeded: HLS_PREBUFFER_SEGS, ready: false, failed: false };
  let segments = 0;
  try {
    segments = fs.readdirSync(s.dir)
      .filter(f => f.endsWith(".ts") && !f.includes(".tmp")).length;
  } catch {}
  return {
    segments,
    prebufferNeeded: HLS_PREBUFFER_SEGS,
    ready: s.done || segments >= HLS_PREBUFFER_SEGS,
    failed: s.failed,
  };
}

// ── Exported cleanup — used by cleanupJob for RAM management ─────────────────
// Only kills sessions that have been idle for at least `minIdleMs`.
// Sessions accessed within the last `minIdleMs` ms are considered ACTIVE and
// are NEVER touched — this ensures streaming is never interrupted.
export function cleanIdleHlsSessions(minIdleMs: number): number {
  const now = Date.now();
  let killed = 0;
  for (const [id, s] of sessions) {
    const idleMs = now - s.lastAccess;
    if (idleMs > minIdleMs) {
      try { s.ffmpeg?.kill("SIGKILL"); } catch {}
      try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch {}
      sessions.delete(id);
      logger.info({ id, idleSec: Math.floor(idleMs / 1000) }, "HLS: evicted idle session");
      killed++;
    }
  }
  // Only wipe /tmp HLS dirs that are NOT tracked in the sessions map
  if (sessions.size === 0) {
    try {
      const entries = fs.readdirSync(HLS_TMP_ROOT);
      for (const e of entries) {
        try { fs.rmSync(path.join(HLS_TMP_ROOT, e), { recursive: true, force: true }); } catch {}
      }
      if (entries.length > 0) logger.debug("HLS: cleared tmp (no active sessions)");
    } catch {}
  }
  return killed;
}

// Routine stale-session reaper — runs every 3 min, respects SESSION_TTL_MS
setInterval(() => {
  cleanIdleHlsSessions(SESSION_TTL_MS);
}, 3 * 60_000).unref();
