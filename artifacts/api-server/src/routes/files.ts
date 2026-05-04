import { Router } from "express";
import { db } from "@workspace/db";
import { filesTable, broadcastsTable } from "@workspace/db";
import { eq, desc } from "drizzle-orm";
import * as fs from "fs";
import { streamTelegramFile } from "../lib/telegramStream.js";
import { streamVideoFast } from "../lib/ffmpegStream.js";
import { getProgress } from "../lib/videoCache.js";
import { readPlaylist, getSegmentFile, getSessionStatus } from "../lib/hlsTranscoder.js";
import { formatFileSize, getFileTypeLabel } from "../lib/fileUtils.js";

const router = Router();

function escHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

const LINK_TTL_MS = 24 * 60 * 60 * 1000;
function isExpired(createdAt: Date | null | undefined): boolean {
  if (!createdAt) return false;
  return Date.now() - new Date(createdAt).getTime() > LINK_TTL_MS;
}
function expiredResponse(res: import("express").Response): void {
  res.status(410).send(
    `<!doctype html><html><head><meta charset="utf-8"><title>Link expired</title>
     <style>body{font-family:system-ui,sans-serif;background:#0f1115;color:#eaeef5;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center}
     .box{max-width:480px;padding:32px;background:#1a1d24;border-radius:16px}h1{margin:0 0 12px;font-size:1.4rem}
     p{color:#9aa3b2;line-height:1.5}</style></head>
     <body><div class="box"><h1>⌛ Link expired</h1><p>This download link has expired (links are valid for 24 hours).<br>Please send the file to the bot again to get a fresh link.</p></div></body></html>`,
  );
}

router.get("/download/:id", async (req, res) => {
  try {
    const rows = await db.select().from(filesTable).where(eq(filesTable.id, req.params.id!)).limit(1);
    if (rows.length === 0) { res.status(404).send("File not found"); return; }
    const file = rows[0]!;
    if (isExpired(file.createdAt)) { expiredResponse(res); return; }
    await db.update(filesTable).set({ accessCount: (file.accessCount || 0) + 1 }).where(eq(filesTable.id, file.id));
    await streamTelegramFile(req, res, file.chatId, file.messageId, file.mimeType, file.fileName, file.fileSize, true);
  } catch (err) {
    req.log.error({ err }, "Download error");
    if (!res.headersSent) res.status(500).send("Server error");
  }
});

router.get("/stream/:id", async (req, res) => {
  try {
    const rows = await db.select().from(filesTable).where(eq(filesTable.id, req.params.id!)).limit(1);
    if (rows.length === 0) { res.status(404).send("File not found"); return; }
    const file = rows[0]!;
    if (isExpired(file.createdAt)) { expiredResponse(res); return; }
    await db.update(filesTable).set({ accessCount: (file.accessCount || 0) + 1 }).where(eq(filesTable.id, file.id));
    req.on("close", () => req.log.info({ fileId: file.id }, "Client disconnected from stream"));
    await streamTelegramFile(req, res, file.chatId, file.messageId, file.mimeType, file.fileName, file.fileSize, false);
  } catch (err) {
    req.log.error({ err }, "Stream error");
    if (!res.headersSent) res.status(500).send("Server error");
  }
});

router.get("/stream-video/:id", async (req, res) => {
  try {
    const rows = await db.select().from(filesTable).where(eq(filesTable.id, req.params.id!)).limit(1);
    if (rows.length === 0) { res.status(404).send("File not found"); return; }
    const file = rows[0]!;
    if (isExpired(file.createdAt)) { expiredResponse(res); return; }
    req.on("close", () => req.log.info({ fileId: file.id }, "Client disconnected from video stream"));
    await streamVideoFast(req, res, file.id, file.chatId, file.messageId, file.mimeType, file.fileName, file.fileSize);
  } catch (err) {
    req.log.error({ err }, "Stream-video error");
    if (!res.headersSent) res.status(500).send("Server error");
  }
});

router.get("/hls/:id/index.m3u8", async (req, res) => {
  const onErr = (err: Error) => {
    if ((err as any).code !== "EPIPE" && (err as any).code !== "ERR_STREAM_DESTROYED")
      req.log.error({ err }, "HLS playlist socket error");
  };
  res.on("error", onErr);
  try {
    const rows = await db.select().from(filesTable).where(eq(filesTable.id, req.params.id!)).limit(1);
    if (rows.length === 0) { res.off("error", onErr); res.status(404).send("File not found"); return; }
    const file = rows[0]!;
    if (isExpired(file.createdAt)) { res.off("error", onErr); expiredResponse(res); return; }
    const playlist = await readPlaylist(file.id, file.chatId, file.messageId, req);
    const rewritten = playlist.replace(/^(seg-\d+\.ts)$/gm, (m) => `/api/hls/${file.id}/${m}`);
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    res.send(rewritten);
  } catch (err) {
    req.log.error({ err }, "HLS playlist error");
    if (!res.headersSent) res.status(500).send("HLS error");
  } finally {
    res.off("error", onErr);
  }
});

/* ── Specific sub-routes BEFORE the wildcard :seg route ── */
router.get("/hls/:id/status", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(getSessionStatus(req.params.id!));
});

router.get("/hls/:id/:seg", async (req, res) => {
  const onErr = (err: Error) => {
    if ((err as any).code !== "EPIPE" && (err as any).code !== "ERR_STREAM_DESTROYED")
      req.log.error({ err }, "HLS segment socket error");
  };
  res.on("error", onErr);
  try {
    const segPath = await getSegmentFile(req.params.id!, req.params.seg!, req);
    if (!segPath || !fs.existsSync(segPath)) {
      res.off("error", onErr);
      res.status(404).send("Segment not ready");
      return;
    }
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Cache-Control", "public, max-age=3600, immutable");
    const stream = fs.createReadStream(segPath);
    stream.on("error", (err) => {
      req.log.error({ err }, "HLS segment stream error");
      if (!res.headersSent) res.status(500).send("Segment error");
    });
    stream.pipe(res);
  } catch (err) {
    req.log.error({ err }, "HLS segment error");
    if (!res.headersSent) res.status(500).send("Segment error");
  } finally {
    res.off("error", onErr);
  }
});

router.get("/video-progress/:id", (req, res) => {
  const { progress, status } = getProgress(req.params.id!);
  res.json({ progress, status });
});

router.get("/stream-page/:id", async (req, res) => {
  try {
    const rows = await db.select().from(filesTable).where(eq(filesTable.id, req.params.id!)).limit(1);
    if (rows.length === 0) { res.status(404).send("File not found"); return; }
    const file = rows[0]!;

    const streamUrl      = `/api/stream/${file.id}`;
    const videoStreamUrl = `/api/stream-video/${file.id}`;
    const downloadUrl    = `/api/download/${file.id}`;
    const hlsUrl         = `/api/hls/${file.id}/index.m3u8`;
    const fileLabel      = file.fileName || "Untitled File";

    try {
      const broadcasts = await db.select().from(broadcastsTable).orderBy(desc(broadcastsTable.createdAt)).limit(20);
      broadcasts.reverse();

      const noticesInitial = JSON.stringify(broadcasts.map(b => {
        const isFileType  = b.fileType === "video" || b.fileType === "animation" || b.fileType === "video_note";
        const isAudioType = b.fileType === "audio" || b.fileType === "voice";
        const isImageType = b.fileType === "photo";
        const canStream   = isFileType || isAudioType ||
          (b.mimeType ? (b.mimeType.startsWith("video/") || b.mimeType.startsWith("audio/")) : false);
        try {
          return {
            id: b.id, type: b.type, content: b.content,
            fileId: b.fileId, fileName: b.fileName, mimeType: b.mimeType, fileType: b.fileType,
            canStream,
            isVideo: isFileType || (b.mimeType ? b.mimeType.startsWith("video/") : false),
            isAudio: isAudioType || (b.mimeType ? b.mimeType.startsWith("audio/") : false),
            isImage: isImageType || (b.mimeType ? b.mimeType.startsWith("image/") : false),
            streamUrl:    b.fileId ? `/api/stream-page/${b.fileId}` : null,
            downloadUrl:  b.fileId ? `/api/download/${b.fileId}` : null,
            rawStreamUrl: b.fileId ? `/api/stream/${b.fileId}` : null,
            vidStreamUrl: b.fileId ? `/api/stream-video/${b.fileId}` : null,
            hlsUrl:       b.fileId ? `/api/hls/${b.fileId}/index.m3u8` : null,
            createdAt: b.createdAt instanceof Date ? b.createdAt.toISOString() : String(b.createdAt),
          };
        } catch { return null; }
      }).filter(Boolean));

      const typeLabel = getFileTypeLabel(file.fileType, file.mimeType);
      const sizeLabel = formatFileSize(file.fileSize);

      const isVideo = !!(file.mimeType?.startsWith("video/") || file.fileType === "video" || file.fileType === "animation" || file.fileType === "video_note");
      const isAudio = !!(file.isAudio || file.mimeType?.startsWith("audio/") || file.fileType === "audio" || file.fileType === "voice");
      const isImage = !!(file.mimeType?.startsWith("image/") || file.fileType === "photo" || file.fileType === "sticker");

      const NATIVE_VIDEO_MIMES = ["video/mp4", "video/webm", "video/ogg", "video/x-m4v", "video/3gpp", "video/quicktime"];
      const NATIVE_AUDIO_MIMES = ["audio/mpeg", "audio/mp3", "audio/ogg", "audio/wav", "audio/flac", "audio/aac", "audio/mp4", "audio/webm", "audio/x-m4a", "audio/opus"];
      const canPlayVideoNative  = NATIVE_VIDEO_MIMES.includes(file.mimeType || "");
      const canPlayAudioNative  = NATIVE_AUDIO_MIMES.some(m => (file.mimeType || "").startsWith(m.split("/")[0]!) && NATIVE_AUDIO_MIMES.includes(file.mimeType || ""));
      const useHlsForVideo      = isVideo && !canPlayVideoNative;

      const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escHtml(fileLabel)} — File2Link BOT</title>
  <link rel="stylesheet" href="https://cdn.plyr.io/3.7.8/plyr.css">
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Manrope:wght@400;500;700;800&display=swap');
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --neon: #00ff6a;
      --neon-2: #b7ff00;
      --glow: rgba(0,255,106,0.35);
      --border: rgba(0,255,106,0.18);
      --text: #effff3;
      --muted: #9ac8a4;
    }
    body {
      min-height: 100vh;
      color: var(--text);
      font-family: 'Inter', sans-serif;
      background:
        radial-gradient(circle at top, rgba(0,255,106,.18), transparent 34%),
        radial-gradient(circle at bottom right, rgba(183,255,0,.07), transparent 24%),
        linear-gradient(135deg, #010201 0%, #07100a 42%, #020202 100%);
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 0 16px 48px;
    }
    body::before {
      content: '';
      position: fixed;
      inset: 0;
      background:
        linear-gradient(120deg, rgba(0,255,106,0.04), transparent 36%),
        repeating-linear-gradient(180deg, transparent 0 4px, rgba(255,255,255,0.012) 4px 8px);
      pointer-events: none;
      z-index: 0;
    }
    header, .card, footer, .watermark { position: relative; z-index: 1; }
    header {
      width: 100%; max-width: 960px; padding: 22px 0 16px;
      display: flex; justify-content: space-between; align-items: center;
      border-bottom: 1px solid var(--border); margin-bottom: 24px;
    }
    .logo {
      font-family: 'Manrope', sans-serif; font-weight: 800; font-size: 1.18rem;
      letter-spacing: 1.6px; color: #fff; text-decoration: none;
      text-shadow: 0 0 18px var(--glow);
    }
    .logo span { color: var(--neon); }
    .card {
      width: 100%; max-width: 960px; padding: 28px;
      background: linear-gradient(180deg, rgba(8,16,10,.95), rgba(3,5,4,.92));
      border: 1px solid rgba(0,255,106,.15);
      border-radius: 26px;
      box-shadow: 0 0 0 1px rgba(255,255,255,.02), 0 24px 80px rgba(0,0,0,.55), 0 0 50px rgba(0,255,106,.1);
      backdrop-filter: blur(18px);
    }
    .meta { margin-bottom: 20px; }
    .file-name {
      font-family: 'Manrope', sans-serif; font-size: 1.5rem; font-weight: 800;
      color: #fff; line-height: 1.2; word-break: break-word; margin-bottom: 10px;
    }
    .tags { display: flex; flex-wrap: wrap; gap: 8px; }
    .tag {
      font-size: .74rem; letter-spacing: 1px; color: var(--muted);
      border: 1px solid rgba(0,255,106,.18); background: rgba(0,0,0,.28);
      padding: 5px 10px; border-radius: 999px;
    }
    .tag.hot { color: #001406; background: linear-gradient(135deg, var(--neon), var(--neon-2)); border-color: transparent; font-weight: 700; }

    /* ── Player wrapper ── */
    .player-wrap {
      margin: 20px 0;
      border-radius: 20px;
      overflow: hidden;
      border: 1px solid rgba(0,255,106,.13);
      background: #000;
      position: relative;
    }
    .player-wrap video,
    .player-wrap audio { display: block; width: 100%; }

    /* ── Plyr neon theme ── */
    .plyr {
      --plyr-color-main: #00ff6a;
      --plyr-audio-controls-background: rgba(3,5,4,0.96);
      --plyr-audio-control-color: #effff3;
      --plyr-audio-control-color-hover: #00ff6a;
      --plyr-video-controls-background: linear-gradient(transparent, rgba(0,0,0,.85));
      --plyr-control-spacing: 12px;
      --plyr-range-fill-background: #00ff6a;
      --plyr-range-thumb-background: #00ff6a;
      --plyr-range-thumb-shadow: 0 0 0 3px rgba(0,255,106,.25);
      --plyr-video-progress-buffered-background: rgba(0,255,106,.22);
      --plyr-font-family: 'Inter', sans-serif;
      --plyr-font-size-base: 14px;
      border-radius: 20px;
      width: 100% !important;
    }
    .plyr--video { background: #000; }
    .plyr--audio { border-radius: 20px; }
    .plyr--full-ui input[type=range] { color: #00ff6a; }
    .plyr__control--overlaid {
      background: rgba(0,255,106,.18) !important;
      border: 2px solid #00ff6a !important;
    }
    .plyr__control--overlaid:hover { background: rgba(0,255,106,.34) !important; box-shadow: 0 0 28px rgba(0,255,106,.45) !important; }
    .plyr__control--overlaid svg { fill: #00ff6a; }
    .plyr__menu__container { background: rgba(5,12,7,.97); border: 1px solid rgba(0,255,106,.2); border-radius: 12px; }
    .plyr__menu__container .plyr__control { color: #effff3; }
    .plyr__menu__container .plyr__control:hover { background: rgba(0,255,106,.12); }
    .plyr__progress__buffer { color: rgba(0,255,106,.22); }
    .plyr__volume input[type=range] { color: #00ff6a; }
    .plyr:fullscreen { border-radius: 0; }
    .plyr:-webkit-full-screen { border-radius: 0; }

    /* ── HLS loading overlay ── */
    .hls-loading {
      position: absolute; inset: 0; display: flex; flex-direction: column;
      align-items: center; justify-content: center; gap: 12px;
      background: rgba(0,0,0,.88); z-index: 10; border-radius: 20px; padding: 24px;
    }
    .hls-loading.hidden { display: none; }
    .hls-spinner {
      width: 36px; height: 36px; border: 3px solid rgba(0,255,106,.2);
      border-top-color: #00ff6a; border-radius: 50%;
      animation: spin .8s linear infinite;
    }
    .hls-loading p   { color: #fff; font-size: .85rem; margin: 0; font-weight: 500; }
    .hls-bar-wrap    { width: min(280px,80vw); background: rgba(255,255,255,.12); border-radius: 6px; height: 5px; overflow: hidden; }
    .hls-bar         { height: 100%; width: 0%; background: #00ff6a; border-radius: 6px; transition: width .28s ease; }
    .hls-sub         { color: rgba(255,255,255,.4); font-size: .72rem; font-variant-numeric: tabular-nums; }
    @keyframes spin  { to { transform: rotate(360deg); } }

    /* ── Image ── */
    .image-wrap { display: flex; justify-content: center; padding: 10px; background: #000; border-radius: 20px; margin: 20px 0; border: 1px solid rgba(0,255,106,.13); }
    .image-wrap img { max-width: 100%; max-height: 720px; object-fit: contain; border-radius: 12px; }

    /* ── No-preview ── */
    .no-preview {
      margin: 20px 0; padding: 54px 20px; text-align: center; color: var(--muted);
      display: flex; flex-direction: column; align-items: center; gap: 12px;
      background: rgba(0,0,0,.25); border: 1px solid rgba(0,255,106,.1); border-radius: 20px;
    }
    .no-preview-icon { font-size: 3.5rem; }

    /* ── Actions ── */
    .actions { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 20px; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 8px;
      padding: 13px 22px; border-radius: 14px; text-decoration: none;
      font-family: 'Manrope', sans-serif; font-weight: 800; letter-spacing: .8px;
      border: 1px solid transparent; transition: transform .15s, box-shadow .15s;
      font-size: .9rem;
    }
    .btn:hover { transform: translateY(-1px); }
    .btn-primary {
      color: #001406;
      background: linear-gradient(135deg, var(--neon), var(--neon-2));
      box-shadow: 0 0 0 1px rgba(255,255,255,.05), 0 0 24px rgba(0,255,106,.2);
    }
    .btn-primary:hover { box-shadow: 0 0 34px rgba(0,255,106,.38); }
    .btn-secondary {
      color: var(--muted);
      background: rgba(255,255,255,.04);
      border-color: rgba(0,255,106,.18);
    }
    .btn-secondary:hover { border-color: var(--neon); color: #fff; background: rgba(0,255,106,.07); }

    /* ── Bot CTA ── */
    .bot-cta {
      display: flex; align-items: center; gap: 10px;
      margin-top: 20px; padding: 13px 18px;
      background: rgba(0,255,106,.05); border: 1px solid rgba(0,255,106,.2);
      border-radius: 14px; text-decoration: none; color: var(--muted);
      font-family: 'Manrope',sans-serif; font-size: .86rem; font-weight: 600;
      transition: background .2s, border-color .2s, color .2s;
    }
    .bot-cta:hover { background: rgba(0,255,106,.12); border-color: var(--neon); color: #fff; }
    .bot-cta-btn {
      flex-shrink: 0; padding: 5px 12px;
      background: var(--neon); color: #001406;
      font-family: 'Manrope',sans-serif; font-weight: 800; font-size: .74rem;
      border-radius: 999px; white-space: nowrap;
    }

    /* ── Notices ── */
    .notices { margin-top: 14px; display: flex; flex-direction: column; gap: 8px; }
    .notice-item {
      border-radius: 14px;
      background: rgba(0,255,106,.05); border: 1px solid rgba(0,255,106,.22);
      animation: noticeIn .3s ease; overflow: hidden;
    }
    .notice-item.text-notice {
      padding: 12px 18px;
      font-family: 'Manrope',sans-serif; font-size: .95rem; font-weight: 600;
      color: var(--neon); line-height: 1.6; word-break: break-word; white-space: pre-wrap;
    }
    .notice-item.file-notice { padding: 14px 16px; }
    .notice-item.inline-only { padding: 0; background: #000; border-color: rgba(0,255,106,.12); }
    .notice-item.inline-only video,
    .notice-item.inline-only img { width: 100%; max-height: 460px; object-fit: contain; display: block; background: #000; }
    .notice-link { color: var(--neon); text-decoration: underline; word-break: break-all; }
    .notice-file-header { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }
    .notice-type-tag {
      font-size: .65rem; letter-spacing: 1.2px; padding: 3px 9px; border-radius: 999px;
      border: 1px solid rgba(0,255,106,.3); color: var(--neon); background: rgba(0,0,0,.3);
    }
    .notice-file-name { font-family: 'Manrope',sans-serif; font-weight: 700; font-size: .88rem; color: #fff; word-break: break-word; }
    .notice-media-wrap { border-radius: 10px; overflow: hidden; background: #000; margin-bottom: 12px; }
    .notice-media-wrap img { width: 100%; max-height: 300px; object-fit: contain; display: block; }
    .notice-media-wrap audio { width: 100%; display: block; }
    .notice-btns { display: flex; gap: 8px; flex-wrap: wrap; }
    .notice-btn {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 6px 13px; border-radius: 999px; text-decoration: none;
      font-family: 'Manrope',sans-serif; font-size: .74rem; font-weight: 700;
      border: 1px solid rgba(0,255,106,.25); color: var(--muted); transition: all .15s;
    }
    .notice-btn:hover { border-color: var(--neon); color: var(--neon); background: rgba(0,255,106,.06); }
    .notice-btn.primary { background: linear-gradient(135deg, var(--neon), var(--neon-2)); color: #001406; border-color: transparent; }
    @keyframes noticeIn { from { opacity:0; transform:translateY(-6px); } to { opacity:1; transform:translateY(0); } }

    .watermark { margin-top: 32px; display: flex; justify-content: center; }
    .watermark a {
      font-family: 'Manrope',sans-serif; font-size: 1.1rem; font-weight: 800;
      letter-spacing: 1px; text-decoration: none; color: #fff;
      text-shadow: 0 0 18px var(--glow); transition: opacity .2s;
    }
    .watermark a:hover { opacity: .75; }
    .watermark a span { color: var(--neon); }

    @media (max-width: 640px) {
      .card { padding: 18px; border-radius: 20px; }
      .file-name { font-size: 1.15rem; }
      .actions { flex-direction: column; }
      .btn { width: 100%; }
    }
  </style>
</head>
<body>
  <header>
    <div class="logo">File2Link<span>BOT</span></div>
  </header>

  <div class="card">
    <div class="meta">
      <div class="file-name">${escHtml(fileLabel)}</div>
      <div class="tags">
        <span class="tag hot">${escHtml(typeLabel)}</span>
        ${file.mimeType ? `<span class="tag">${escHtml(file.mimeType)}</span>` : ""}
        ${file.fileSize ? `<span class="tag">${escHtml(sizeLabel)}</span>` : ""}
        ${file.duration ? `<span class="tag">${formatDuration(file.duration)}</span>` : ""}
        ${(file.width && file.height) ? `<span class="tag">${file.width}×${file.height}</span>` : ""}
        ${useHlsForVideo ? `<span class="tag">HLS Transcoded</span>` : ""}
      </div>
    </div>

    ${isVideo ? `
    <div class="player-wrap" id="player-wrap">
      ${useHlsForVideo ? `
      <div class="hls-loading" id="hls-loading">
        <div class="hls-spinner"></div>
        <p id="hls-label">Starting stream…</p>
        <div class="hls-bar-wrap"><div class="hls-bar" id="hls-bar"></div></div>
        <span class="hls-sub" id="hls-sub">preparing segments</span>
      </div>` : ""}
      <video id="player" playsinline preload="auto" crossorigin="anonymous"></video>
    </div>
    ` : isAudio ? `
    <div class="player-wrap">
      <audio id="player" preload="auto" crossorigin="anonymous"></audio>
    </div>
    ` : isImage ? `
    <div class="image-wrap">
      <img src="${streamUrl}" alt="${escHtml(fileLabel)}" loading="lazy">
    </div>
    ` : `
    <div class="no-preview">
      <div class="no-preview-icon">📄</div>
      <p>No browser preview for this file type.</p>
      <p style="font-size:.85rem;">Download it to open with a local player.</p>
    </div>
    `}

    <div class="actions">
      <a class="btn btn-primary" href="${downloadUrl}">⬇️ Download</a>
      ${(isVideo || isAudio) ? `<a class="btn btn-secondary" href="${videoStreamUrl}" target="_blank">🔗 Raw Stream URL</a>` : ""}
    </div>

    <a class="bot-cta" href="https://t.me/filetolink_05bot" target="_blank" rel="noopener noreferrer">
      <span style="font-size:1.1rem;">⚡</span>
      <span style="flex:1;">Convert Telegram files into instant download &amp; streaming links</span>
      <span class="bot-cta-btn">Open Bot</span>
    </a>

    <div id="notices" class="notices"></div>
  </div>

  <div class="watermark">
    <a href="https://t.me/takezo_5" target="_blank" rel="noopener noreferrer">tak<span>ezo_5</span></a>
  </div>

  <script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.15/dist/hls.min.js"><\/script>
  <script src="https://cdn.plyr.io/3.7.8/plyr.polyfilled.js"><\/script>

  <script>
  (function () {
    /* ── Server-injected data ── */
    var IS_VIDEO       = ${JSON.stringify(isVideo)};
    var IS_AUDIO       = ${JSON.stringify(isAudio)};
    var MIME_TYPE      = ${JSON.stringify(file.mimeType || "")};
    var STREAM_URL     = ${JSON.stringify(streamUrl)};
    var VID_URL        = ${JSON.stringify(videoStreamUrl)};
    var HLS_URL        = ${JSON.stringify(hlsUrl)};
    var USE_HLS        = ${JSON.stringify(useHlsForVideo)};
    var CAN_NATIVE_V   = ${JSON.stringify(canPlayVideoNative)};
    var CAN_NATIVE_A   = ${JSON.stringify(canPlayAudioNative || isAudio)};
    /* Content dimensions — used for smart fullscreen orientation */
    var CONTENT_WIDTH  = ${JSON.stringify(file.width  || 0)};
    var CONTENT_HEIGHT = ${JSON.stringify(file.height || 0)};
    /* File ID — used for HLS status polling */
    var FILE_ID = ${JSON.stringify(file.id)};

    /* ── Plyr config ── */
    var PLYR_CFG = {
      controls: [
        'play-large', 'play', 'rewind', 'fast-forward',
        'progress', 'current-time', 'duration',
        'mute', 'volume',
        'captions', 'settings', 'pip', 'airplay', 'fullscreen'
      ],
      settings: ['speed', 'quality'],
      speed: { selected: 1, options: [0.5, 0.75, 1, 1.25, 1.5, 2] },
      keyboard: { focused: true, global: true },
      tooltips: { controls: true, seek: true },
      seekTime: 10,
      ratio: undefined,
    };

    /* ── HLS.js config — zero-buffer, maximum speed ── */
    var HLS_CFG = {
      enableWorker: true,
      lowLatencyMode: false,
      /* ── Buffer: pre-fetch 2 min ahead, up to 256 MB ── */
      backBufferLength: 90,
      maxBufferLength: 120,
      maxMaxBufferLength: 600,
      maxBufferSize: 256 * 1024 * 1024,
      maxBufferHole: 0.1,           /* tight: ignore gaps < 100ms */
      /* ── ABR: assume 50 Mbps → picks max quality instantly ── */
      abrEwmaDefaultEstimate: 50 * 1000 * 1000,
      abrEwmaFastVoD: 4,
      abrEwmaSlowVoD: 15,
      startLevel: -1,
      capLevelToPlayerSize: false,
      testBandwidth: false,
      /* ── Stall recovery: fastest possible ── */
      highBufferWatchdogPeriod: 1,  /* check every 1s (default 3) */
      nudgeOffset: 0.1,
      nudgeMaxRetry: 5,
      maxStarvationDelay: 4,
      maxLoadingDelay: 4,
      /* ── Keep-alive: reuse TCP connections across segment fetches ── */
      fetchSetup: function(context, initParams) {
        try { initParams.keepalive = true; } catch(_) {}
        return new Request(context.url, initParams);
      },
      /* ── Loading timeouts with aggressive retry ── */
      manifestLoadingTimeOut: 10000,
      manifestLoadingMaxRetry: 5,
      levelLoadingTimeOut: 10000,
      levelLoadingMaxRetry: 5,
      fragLoadingTimeOut: 30000,
      fragLoadingMaxRetry: 8,
      fragLoadingRetryDelay: 500,
    };

    var playerEl     = document.getElementById('player');
    var hlsLoadingEl = document.getElementById('hls-loading');
    var plyrInstance = null;
    var hlsInstance  = null;
    var hlsPoll      = null;  /* HLS progress bar polling interval */

    function initPlyr() {
      plyrInstance = new Plyr(playerEl, PLYR_CFG);
      plyrInstance.on('ready', function () {
        playerEl.muted = false;
      });

      /* ── Smart fullscreen orientation ───────────────────────────────────
         On mobile, auto-rotate to landscape for landscape videos and
         portrait for portrait videos. Unlocks on exit.
         Falls back silently if the API is unavailable (desktop, older iOS). */
      if (IS_VIDEO) {
        plyrInstance.on('enterfullscreen', function () {
          if (!screen.orientation || typeof screen.orientation.lock !== 'function') return;
          /* Portrait content → lock portrait; all else → landscape */
          var orient = (CONTENT_WIDTH > 0 && CONTENT_HEIGHT > 0 && CONTENT_HEIGHT > CONTENT_WIDTH)
            ? 'portrait'
            : 'landscape';
          screen.orientation.lock(orient).catch(function () {});
        });
        plyrInstance.on('exitfullscreen', function () {
          try {
            if (screen.orientation && typeof screen.orientation.unlock === 'function') {
              screen.orientation.unlock();
            }
          } catch (_) {}
        });
      }

      return plyrInstance;
    }

    function hideLoader() {
      if (hlsPoll) { clearInterval(hlsPoll); hlsPoll = null; }
      if (hlsLoadingEl) hlsLoadingEl.classList.add('hidden');
    }

    /* ══ VIDEO ══ */
    if (IS_VIDEO && playerEl) {
      if (USE_HLS) {
        /* ── HLS progress bar: poll /api/hls/:id/status every 300 ms ── */
        var _barEl   = document.getElementById('hls-bar');
        var _labelEl = document.getElementById('hls-label');
        var _subEl   = document.getElementById('hls-sub');
        var _t0      = Date.now();
        hlsPoll = setInterval(function () {
          fetch('/api/hls/' + FILE_ID + '/status', { cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (d) {
              var secs = ((Date.now() - _t0) / 1000).toFixed(1);
              if (d.failed) {
                if (_labelEl) _labelEl.textContent = 'Stream failed — retrying…';
                if (_subEl)   _subEl.textContent   = '';
                clearInterval(hlsPoll); hlsPoll = null; return;
              }
              var pct = d.prebufferNeeded > 0
                ? Math.min(100, Math.round((d.segments / d.prebufferNeeded) * 100))
                : 0;
              if (_barEl)   _barEl.style.width     = pct + '%';
              if (_subEl)   _subEl.textContent     = d.segments + ' / ' + d.prebufferNeeded + ' segments  ·  ' + secs + 's';
              if (d.ready) { clearInterval(hlsPoll); hlsPoll = null; }
            })
            .catch(function () {});
        }, 300);

        /* Non-native format → HLS via ffmpeg transcode */
        if (typeof Hls !== 'undefined' && Hls.isSupported()) {
          hlsInstance = new Hls(HLS_CFG);
          hlsInstance.loadSource(HLS_URL);
          hlsInstance.attachMedia(playerEl);
          hlsInstance.on(Hls.Events.MANIFEST_PARSED, function () {
            hideLoader();
            initPlyr();
          });
          hlsInstance.on(Hls.Events.ERROR, function (_, data) {
            if (data.fatal) {
              switch (data.type) {
                case Hls.ErrorTypes.NETWORK_ERROR:
                  hlsInstance.startLoad();
                  break;
                case Hls.ErrorTypes.MEDIA_ERROR:
                  hlsInstance.recoverMediaError();
                  break;
                default:
                  /* Fallback to direct stream if HLS fails */
                  hideLoader();
                  playerEl.src = VID_URL;
                  playerEl.type = MIME_TYPE || 'video/mp4';
                  initPlyr();
                  break;
              }
            }
          });
        } else if (playerEl.canPlayType('application/vnd.apple.mpegurl')) {
          /* Safari native HLS */
          playerEl.src = HLS_URL;
          hideLoader();
          initPlyr();
        } else {
          /* Last resort — direct stream */
          playerEl.src = VID_URL;
          hideLoader();
          initPlyr();
        }
      } else {
        /* Native format → direct range streaming, fastest possible */
        playerEl.src = VID_URL;
        if (MIME_TYPE) playerEl.type = MIME_TYPE;
        initPlyr();
      }
    }

    /* ══ AUDIO ══ */
    if (IS_AUDIO && playerEl) {
      playerEl.src = STREAM_URL;
      if (MIME_TYPE) playerEl.type = MIME_TYPE;
      initPlyr();
    }

    /* ══ NOTICES / SSE ══ */
    (function () {
      var noticesEl = document.getElementById('notices');
      var seenIds   = new Set();

      function escH(s) {
        return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
      }

      function getLabel(b) {
        if (b.isVideo || b.fileType === 'video' || b.fileType === 'animation' || b.fileType === 'video_note') return 'VIDEO';
        if (b.isAudio || b.fileType === 'audio' || b.fileType === 'voice') return 'AUDIO';
        if (b.isImage  || b.fileType === 'photo') return 'IMAGE';
        if (b.mimeType) {
          if (b.mimeType.startsWith('video/')) return 'VIDEO';
          if (b.mimeType.startsWith('audio/')) return 'AUDIO';
          if (b.mimeType.startsWith('image/')) return 'IMAGE';
        }
        return 'FILE';
      }

      function linkify(t) {
        return escH(t).replace(/(https?:\\/\\/[^\\s<>"']+)/g, function(m){
          return '<a href="'+m+'" target="_blank" rel="noopener" class="notice-link">'+m+'</a>';
        });
      }

      function buildNoticeVideo(b) {
        /* Build an inline notice player using HLS.js for videos in the feed */
        var fid  = b.fileId || '';
        var hurl = b.hlsUrl  || ('/api/hls/' + fid + '/index.m3u8');
        var vurl = b.vidStreamUrl || ('/api/stream-video/' + fid);
        var mime = b.mimeType || 'video/mp4';
        var nativeMimes = ['video/mp4','video/webm','video/ogg'];
        var canNative   = nativeMimes.indexOf(mime) !== -1;

        var uid = 'nv-' + fid + '-' + Date.now();
        var html = '<div class="notice-media-wrap"><video id="'+uid+'" playsinline preload="metadata" controls style="width:100%;max-height:400px;background:#000;"></video></div>';

        setTimeout(function () {
          var vel = document.getElementById(uid);
          if (!vel) return;
          if (canNative) {
            vel.src  = vurl;
            vel.type = mime;
          } else if (typeof Hls !== 'undefined' && Hls.isSupported()) {
            var h = new Hls(HLS_CFG);
            h.loadSource(hurl);
            h.attachMedia(vel);
          } else if (vel.canPlayType('application/vnd.apple.mpegurl')) {
            vel.src = hurl;
          } else {
            vel.src = vurl;
          }
        }, 0);

        return html;
      }

      function addNotice(b) {
        if (seenIds.has(b.id)) return;
        seenIds.add(b.id);
        var el  = document.createElement('div');
        el.className = 'notice-item';
        el.dataset.id = b.id;

        var lbl  = getLabel(b);
        var fid  = b.fileId || '';
        var raw  = fid ? '/api/stream/' + fid : (b.rawStreamUrl || '');
        var dl   = b.downloadUrl || (fid ? '/api/download/' + fid : '');
        var sp   = b.streamUrl   || (fid ? '/api/stream-page/' + fid : '');
        var name = escH(b.fileName || 'File');

        if (b.type === 'text') {
          el.classList.add('text-notice');
          el.innerHTML = linkify(b.content || '');
        } else if (b.type === 'file') {
          el.classList.add('file-notice');

          if (lbl === 'IMAGE' && raw) {
            el.classList.add('inline-only');
            el.innerHTML = '<img src="'+escH(raw)+'" loading="lazy" alt="">';
          } else if (lbl === 'VIDEO' && fid) {
            el.classList.add('inline-only');
            el.innerHTML = buildNoticeVideo(b);
          } else if (lbl === 'AUDIO' && raw) {
            el.innerHTML =
              '<div class="notice-file-header"><span class="notice-type-tag">AUDIO</span><span class="notice-file-name">'+name+'</span></div>' +
              '<div class="notice-media-wrap" style="padding:10px 0"><audio controls preload="metadata" style="width:100%"><source src="'+escH(raw)+'"></audio></div>';
          } else {
            var btns = '';
            if (sp) btns += '<a class="notice-btn primary" href="'+escH(sp)+'" target="_blank">▶ Open</a>';
            if (dl) btns += '<a class="notice-btn" href="'+escH(dl)+'" target="_blank">⬇ Download</a>';
            el.innerHTML =
              '<div class="notice-file-header"><span class="notice-type-tag">'+lbl+'</span><span class="notice-file-name">'+name+'</span></div>' +
              (btns ? '<div class="notice-btns">'+btns+'</div>' : '');
          }
        }

        noticesEl.prepend(el);
      }

      function removeNotice(id) {
        var el = noticesEl.querySelector('[data-id="'+id+'"]');
        if (el) el.remove();
        seenIds.delete(id);
      }

      /* Load initial notices */
      var initial = ${noticesInitial};
      initial.slice().reverse().forEach(addNotice);

      /* SSE live updates */
      function connectSse() {
        var es = new EventSource('/api/broadcasts/sse');
        es.onmessage = function (e) {
          try {
            var b = JSON.parse(e.data);
            if (b.type === 'text' || b.type === 'file') addNotice(b);
            else if (b.type === 'delete') removeNotice(b.id);
          } catch (_) {}
        };
        es.onerror = function () { es.close(); setTimeout(connectSse, 4000); };
      }
      connectSse();
    })();
  })();
  <\/script>
</body>
</html>`;

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.send(html);

    } catch (innerErr) {
      req.log.error({ innerErr }, "Stream page inner error");
      if (!res.headersSent) res.status(500).send("Server error building page");
    }
  } catch (err) {
    req.log.error({ err }, "Stream page error");
    if (!res.headersSent) res.status(500).send("Server error");
  }
});

router.get("/file-info/:id", async (req, res) => {
  try {
    const rows = await db.select().from(filesTable).where(eq(filesTable.id, req.params.id!)).limit(1);
    if (rows.length === 0) { res.status(404).json({ error: "File not found" }); return; }
    const file = rows[0]!;
    res.json({
      id: file.id, fileName: file.fileName, mimeType: file.mimeType,
      fileSize: file.fileSize, fileType: file.fileType,
      isStreamable: file.isStreamable, isAudio: file.isAudio,
      duration: file.duration, width: file.width, height: file.height,
      createdAt: file.createdAt, accessCount: file.accessCount,
    });
  } catch (err) {
    req.log.error({ err }, "File info error");
    res.status(500).json({ error: "Server error" });
  }
});

function formatDuration(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default router;
