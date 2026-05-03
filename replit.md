# File2Link BOT — Workspace

## Overview

Telegram bot that receives forwarded files and generates direct download + stream links.
Files are stored by reference (chat/message ID) and streamed in real-time via GramJS MTProto.

pnpm workspace monorepo using TypeScript.

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js**: 24
- **Package manager**: pnpm
- **TypeScript**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **Build**: esbuild (ESM bundle)
- **Telegram bot**: Telegraf 4
- **Telegram streaming**: GramJS (MTProto, 4 MB chunks × 16 workers)
- **Video transcoding**: ffmpeg (HLS for non-native formats)
- **Stream player**: Plyr 3.7 + HLS.js 1.5

## Project Structure

```
artifacts/api-server/     — Express API server + Telegram bot
  src/
    app.ts                — Express app setup
    index.ts              — Entry point (port, bot start, GramJS warmup)
    bot/
      index.ts            — Main Telegraf bot (file receive → DB → links)
      pushBot.ts          — Optional push bot (PUSH_BOT_TOKEN)
    lib/
      gramjsClient.ts     — GramJS MTProto client (streaming core)
      telegramStream.ts   — HTTP range streaming via GramJS
      ffmpegStream.ts     — Direct video streaming with range support
      hlsTranscoder.ts    — ffmpeg HLS transcoding for non-native formats
      fileUtils.ts        — MIME helpers, format detection
      sseClients.ts       — Server-Sent Events for live broadcast feed
      videoCache.ts       — In-memory video cache
      cleanupJob.ts       — Hourly DB cleanup + 3-min memory cleanup
      logger.ts           — Pino logger
    routes/
      index.ts            — Route aggregator
      home.ts             — Landing page (GET /)
      files.ts            — Stream/download/HLS routes + stream-page HTML
      broadcasts.ts       — SSE broadcast feed
      health.ts           — GET /api/healthz
lib/db/                   — Drizzle schema + DB connection
  src/schema/
    files.ts              — files table
    users.ts              — users table (for broadcast targeting)
    broadcasts.ts         — broadcasts table (SSE feed)
lib/api-zod/              — Generated Zod types
```

## Key Environment Variables (Secrets)

| Secret | Description |
|--------|-------------|
| `TELEGRAM_BOT_TOKEN` | Main bot token from @BotFather |
| `TELEGRAM_API_ID` | From my.telegram.org |
| `TELEGRAM_API_HASH` | From my.telegram.org |
| `LOG_CHANNEL_ID` | Numeric ID of log/storage channel (bot must be admin) |
| `DATABASE_URL` | PostgreSQL connection string (Replit managed) |
| `PUSH_BOT_TOKEN` | Optional: second bot for broadcasting files to the stream page |
| `BASE_URL` | Optional: public URL override for link generation |

## Streaming Architecture

### Native formats (MP4, WebM, OGG, M4V, audio/*)
→ `/api/stream-video/:id` — direct range requests via GramJS, no transcoding
→ Plyr player with native HTML5 video/audio element
→ Zero overhead, instant seek, up to wire speed

### Non-native formats (MKV, AVI, MOV, TS, FLV, etc.)
→ `/api/hls/:id/index.m3u8` — real-time ffmpeg transcode to HLS
→ HLS.js player with 120s buffer, 256MB in-RAM, 10 Mbps start estimate
→ Starts playing after 4 segments (4s) are ready

### Download
→ `/api/download/:id` — same GramJS pipeline, Content-Disposition: attachment

## GramJS Tuning (gramjsClient.ts)
- `REQUEST_SIZE = 4 MB` — max MTProto chunk size (fewest round-trips)
- `WORKERS = 16` — 16 parallel download workers = 64 MB in-flight
- Auto DC selection, keep-alive every 45s

## Key Commands

```bash
pnpm --filter @workspace/db run push-force   # push DB schema
pnpm --filter @workspace/api-server run dev  # dev server (PORT must be set)
pnpm run typecheck                            # full typecheck
```

## Routes

| Method | Path | Description |
|--------|------|-------------|
| GET | `/` | Landing page |
| GET | `/api/healthz` | Health check |
| GET | `/api/stream/:id` | Stream file (inline) |
| GET | `/api/stream-video/:id` | Stream video with range support |
| GET | `/api/download/:id` | Download file (attachment) |
| GET | `/api/stream-page/:id` | Full stream page with Plyr player |
| GET | `/api/hls/:id/index.m3u8` | HLS playlist (ffmpeg transcode) |
| GET | `/api/hls/:id/:seg` | HLS segment |
| GET | `/api/broadcasts` | Recent file broadcasts (JSON) |
| GET | `/api/broadcasts/sse` | SSE stream for live updates |
| GET | `/api/file-info/:id` | File metadata |
