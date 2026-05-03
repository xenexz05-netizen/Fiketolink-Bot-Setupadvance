import { Telegraf, Markup } from "telegraf";
import { db, filesTable, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { isStreamable, isAudio, generateFileId } from "../lib/fileUtils.js";
import { logger } from "../lib/logger.js";

const BOT_TOKEN          = process.env.TELEGRAM_BOT_TOKEN!;
const LOG_CHANNEL_ID     = process.env.LOG_CHANNEL_ID!;
const REQUIRED_CHANNEL_ID = -1003792781847;
const CHANNEL_USERNAME   = "PrimeAutoBotz";
const BOT_USERNAME       = "filetolink_05bot";

// ── Admin detection ───────────────────────────────────────────────────────────
// Two ways to be recognised as admin (either is sufficient):
//   1. Your Telegram user ID is in ADMIN_USER_IDS / ADMIN_USER_ID env var
//   2. You are a creator or administrator of the LOG_CHANNEL_ID channel
//
// Option 2 requires no extra config — if you own the log channel you're auto-admin.
// Option 1: set ADMIN_USER_IDS=123456,789012  (comma-separated numeric IDs)
const HARDCODED_ADMIN_IDS = new Set<number>(
  (process.env.ADMIN_USER_IDS ?? process.env.ADMIN_USER_ID ?? "")
    .split(",")
    .map(s => parseInt(s.trim(), 10))
    .filter(n => !isNaN(n) && n > 0),
);

async function isAdmin(userId: number | undefined): Promise<boolean> {
  if (!userId) return false;
  // Fast path: explicitly listed in env
  if (HARDCODED_ADMIN_IDS.has(userId)) return true;
  // Fallback: check if the user is an admin/creator of the log channel
  if (LOG_CHANNEL_ID) {
    try {
      const member = await bot.telegram.getChatMember(LOG_CHANNEL_ID, userId);
      return member.status === "creator" || member.status === "administrator";
    } catch {}
  }
  return false;
}

// ── Pending admin broadcast state ─────────────────────────────────────────────
// Map<adminUserId, true> — set when admin sends /goforuser, cleared after message received
const pendingBroadcast = new Map<number, true>();

export const bot = new Telegraf(BOT_TOKEN);

// ── Helpers ───────────────────────────────────────────────────────────────────
function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

async function upsertUser(ctx: any): Promise<void> {
  try {
    const userId = ctx.from?.id;
    if (!userId) return;
    const chatId    = ctx.chat?.id ?? userId;
    const username  = ctx.from?.username || null;
    const firstName = ctx.from?.first_name || null;
    const now       = new Date();
    const existing  = await db.select().from(usersTable).where(eq(usersTable.chatId, chatId)).limit(1);
    if (existing.length > 0) {
      await db.update(usersTable).set({ username, firstName, lastSeen: now, isActive: true }).where(eq(usersTable.chatId, chatId));
    } else {
      await db.insert(usersTable).values({ id: generateFileId(), chatId, username, firstName, isActive: true, createdAt: now, lastSeen: now });
    }
  } catch (err) {
    logger.warn({ err }, "upsertUser failed");
  }
}

function getBaseUrl(): string {
  if (process.env.BASE_URL) return process.env.BASE_URL;
  const replitDomain = process.env.REPLIT_DOMAINS?.split(",")[0]?.trim();
  if (replitDomain) return `https://${replitDomain}`;
  return `http://localhost:${process.env.PORT || 8080}`;
}

async function isUserChannelMember(userId: number): Promise<boolean> {
  try {
    const member = await bot.telegram.getChatMember(REQUIRED_CHANNEL_ID, userId);
    return ["member", "administrator", "creator", "restricted"].includes(member.status);
  } catch (err: any) {
    logger.error({ err: err?.message || err, userId }, "Error checking channel membership");
    return false;
  }
}

async function sendForceJoinMessage(ctx: any) {
  const joinButton = Markup.inlineKeyboard([
    [Markup.button.url("🚀 Join Channel", `https://t.me/${CHANNEL_USERNAME}`)],
    [Markup.button.callback("✅ Check Join", "check_join")],
  ]);
  await ctx.replyWithHTML(
    `🔒 <b>Join Channel</b>\n\n` +
    `You must join <b>${CHANNEL_USERNAME}</b> to use this bot.\n\n` +
    `👇 Click the button below to join ${CHANNEL_USERNAME} community and get started! 🌐`,
    joinButton,
  );
}

async function logToChannel(
  fromChatId: number,
  fromMessageId: number,
  logText: string,
): Promise<{ logChatId: number; logMessageId: number } | null> {
  if (!LOG_CHANNEL_ID) {
    logger.warn("LOG_CHANNEL_ID is not set — skipping log channel forward");
    return null;
  }
  try {
    const forwarded = await bot.telegram.forwardMessage(LOG_CHANNEL_ID, fromChatId, fromMessageId);
    await bot.telegram.sendMessage(LOG_CHANNEL_ID, logText, { parse_mode: "HTML" });
    logger.info({ logChatId: forwarded.chat.id, logMessageId: forwarded.message_id }, "Forwarded to log channel");
    return { logChatId: forwarded.chat.id, logMessageId: forwarded.message_id };
  } catch (err: any) {
    logger.error({ err: err?.message || err }, "Failed to forward to log channel");
    return null;
  }
}

// ── Broadcast handler ─────────────────────────────────────────────────────────
// Called when admin sends a message after /goforuser.
// Uses copyMessage so recipients see it as sent by the bot, no "forwarded from" banner.
async function handleBroadcast(ctx: any): Promise<void> {
  const fromChatId = ctx.chat.id;
  const fromMsgId  = (ctx.message as any).message_id;

  let statusMsgId: number | null = null;
  try {
    const statusMsg = await ctx.replyWithHTML(
      `⏳ <b>Preparing broadcast…</b>\nFetching user list…`,
    );
    statusMsgId = statusMsg.message_id;
  } catch (err) {
    logger.error({ err }, "Failed to send broadcast status message");
  }

  const editStatus = async (text: string): Promise<void> => {
    if (!statusMsgId) return;
    try {
      await bot.telegram.editMessageText(fromChatId, statusMsgId, undefined, text, { parse_mode: "HTML" });
    } catch {}
  };

  try {
    const users = await db
      .select({ chatId: usersTable.chatId })
      .from(usersTable)
      .where(eq(usersTable.isActive, true));

    const targets = users.filter(u => u.chatId !== fromChatId);
    const total   = targets.length;

    if (total === 0) {
      await editStatus("ℹ️ <b>No active users</b> to broadcast to.");
      return;
    }

    await editStatus(
      `📡 <b>Broadcasting to ${total} users…</b>\n\n` +
      `0/${total} sent • Please wait…`,
    );

    let sent    = 0;
    let blocked = 0;
    let failed  = 0;

    // Progress update every 3 seconds so Railway doesn't timeout the edit
    const progressTimer = setInterval(async () => {
      const done = sent + blocked + failed;
      await editStatus(
        `📡 <b>Broadcasting…</b> ${done}/${total}\n` +
        `✅ Sent: ${sent} • 🚫 Blocked: ${blocked} • ❌ Failed: ${failed}`,
      );
    }, 3_000);

    for (const user of targets) {
      try {
        // copyMessage: bot sends the content directly — no forwarded-from header
        await bot.telegram.copyMessage(user.chatId, fromChatId, fromMsgId);
        sent++;
      } catch (err: any) {
        const code = err?.response?.error_code;
        if (code === 403 || code === 400) {
          // Bot blocked or user deactivated — mark inactive so we skip them next time
          try {
            await db.update(usersTable)
              .set({ isActive: false })
              .where(eq(usersTable.chatId, user.chatId));
          } catch {}
          blocked++;
        } else {
          failed++;
          logger.warn({ err: err?.message, chatId: user.chatId }, "Broadcast send failed");
        }
      }
      // 50 ms between sends = ~20 msgs/sec, safely below Telegram's 30/sec limit
      await sleep(50);
    }

    clearInterval(progressTimer);

    await editStatus(
      `✅ <b>Broadcast Complete!</b>\n\n` +
      `👥 Total targeted: <b>${total}</b>\n` +
      `✅ Delivered: <b>${sent}</b>\n` +
      `🚫 Blocked / inactive: <b>${blocked}</b>\n` +
      `❌ Other failures: <b>${failed}</b>`,
    );

    logger.info({ total, sent, blocked, failed }, "Broadcast done");
  } catch (err) {
    logger.error({ err }, "handleBroadcast crashed");
    await editStatus("❌ <b>Broadcast failed.</b> Check server logs for details.");
  }
}

// ── Channel membership middleware ─────────────────────────────────────────────
bot.use(async (ctx, next) => {
  if (ctx.chat?.type !== "private") return next();
  const userId = ctx.from?.id;
  if (!userId) return next();
  // Admins bypass channel check
  if (await isAdmin(userId)) return next();
  const isMember = await isUserChannelMember(userId);
  if (!isMember) {
    try {
      await sendForceJoinMessage(ctx);
    } catch (err: any) {
      if (err?.response?.error_code !== 403)
        logger.error({ err: err?.message || err, userId }, "Failed to send force join message");
    }
    return;
  }
  return next();
});

// ── Check Join callback ───────────────────────────────────────────────────────
bot.action("check_join", async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) {
    try { await ctx.answerCbQuery("❌ Error: Could not identify user", { show_alert: true }); } catch {}
    return;
  }
  try {
    const isMember = await isUserChannelMember(userId);
    if (isMember) {
      try { await ctx.deleteMessage(); } catch {}
      await ctx.answerCbQuery("✅ Welcome! You can now use the bot 🎉", { show_alert: true });
      await ctx.reply(
        `🎉 <b>Welcome to ${BOT_USERNAME}!</b>\n\n` +
        `📤 Forward any file to me and I'll generate:\n` +
        `⬇️ A direct <b>download link</b>\n` +
        `▶️ A <b>stream link</b> for videos and audio\n\n` +
        `📤 <i>Just forward or send any file to get started!</i>`,
        { parse_mode: "HTML" },
      );
    } else {
      await ctx.answerCbQuery(
        "❌ You haven't joined the channel yet. Please join first.",
        { show_alert: true },
      );
    }
  } catch (err: any) {
    if (err?.response?.error_code !== 403)
      logger.error({ err: err?.message || err, userId }, "Error in check_join callback");
  }
});

// ── /start ────────────────────────────────────────────────────────────────────
bot.start(async (ctx) => {
  await upsertUser(ctx);
  const startParam = ctx.startPayload;
  if (startParam) {
    try {
      const rows = await db.select().from(filesTable).where(eq(filesTable.id, startParam)).limit(1);
      if (rows.length > 0) {
        const file = rows[0]!;
        await db.update(filesTable).set({ accessCount: (file.accessCount || 0) + 1 }).where(eq(filesTable.id, startParam));
        const baseUrl    = getBaseUrl();
        const streamable = file.isStreamable || isStreamable(file.mimeType);
        const audioFile  = file.isAudio || isAudio(file.mimeType);
        const fileLabel  = file.fileName || "File";
        let msg = `${getTypeEmoji(file.fileType || "document")} <b>${fileLabel}</b>\n`;
        if (file.mimeType) msg += `🗂 Type: <code>${file.mimeType}</code>\n`;
        if (file.fileSize) msg += `📦 Size: ${formatSize(file.fileSize)}\n`;
        const buttons = buildButtons(baseUrl, file.id, streamable || audioFile);
        await ctx.replyWithHTML(msg, buttons);
        return;
      }
    } catch (err) {
      logger.error({ err }, "Error looking up file from start param");
    }
  }
  await ctx.replyWithHTML(
    `🌐 <b>Welcome to File2Link BOT</b>\n\n` +
    `Forward any file to me and I'll generate:\n` +
    `⬇️ A direct <b>download link</b>\n` +
    `▶️ A <b>stream link</b> for videos and audio\n\n` +
    `📤 <i>Just forward or send any file to get started!</i>`,
  );
});

// ── /goforuser — admin broadcast command ─────────────────────────────────────
bot.command("goforuser", async (ctx) => {
  if (ctx.chat?.type !== "private") return;
  if (!await isAdmin(ctx.from?.id)) {
    await ctx.reply("❌ Unauthorized.");
    return;
  }
  let userCount = 0;
  try {
    const rows = await db.select({ chatId: usersTable.chatId }).from(usersTable).where(eq(usersTable.isActive, true));
    userCount = rows.length;
  } catch {}

  pendingBroadcast.set(ctx.from.id, true);
  await ctx.replyWithHTML(
    `📢 <b>Broadcast Mode Active</b>\n\n` +
    `Will deliver to <b>${userCount} active users</b>.\n\n` +
    `Now send me the message you want to broadcast.\n` +
    `Can be <b>text, photo, video, audio, document, sticker</b> — anything!\n\n` +
    `<i>Recipients will see it as a message from the bot, not a forward.</i>`,
  );
});

// ── /stats — admin only ───────────────────────────────────────────────────────
bot.command("stats", async (ctx) => {
  if (ctx.chat?.type !== "private") return;
  if (!await isAdmin(ctx.from?.id)) {
    await ctx.reply("❌ Unauthorized.");
    return;
  }
  try {
    const [activeUsers] = await db.select({ chatId: usersTable.chatId }).from(usersTable).where(eq(usersTable.isActive, true));
    const [allFiles]    = await db.select({ id: filesTable.id }).from(filesTable);
    const mem = process.memoryUsage();
    await ctx.replyWithHTML(
      `📊 <b>Bot Stats</b>\n\n` +
      `👥 Active users: <b>${activeUsers ? 1 : 0}+</b>\n` +
      `📁 Files stored: <b>${allFiles ? 1 : 0}+</b>\n` +
      `🧠 RAM (RSS): <b>${(mem.rss / 1024 / 1024).toFixed(1)} MB</b>\n` +
      `🧠 Heap: <b>${(mem.heapUsed / 1024 / 1024).toFixed(1)}/${(mem.heapTotal / 1024 / 1024).toFixed(1)} MB</b>`,
    );
  } catch (err) {
    logger.error({ err }, "/stats error");
    await ctx.reply("❌ Failed to fetch stats.");
  }
});

// ── /cancel — cancel pending broadcast ───────────────────────────────────────
bot.command("cancel", async (ctx) => {
  if (ctx.chat?.type !== "private" || !await isAdmin(ctx.from?.id)) return;
  if (pendingBroadcast.delete(ctx.from.id)) {
    await ctx.reply("✅ Broadcast cancelled.");
  } else {
    await ctx.reply("Nothing to cancel.");
  }
});

// ── Main message handler ──────────────────────────────────────────────────────
bot.on("message", async (ctx) => {
  if (ctx.chat?.type !== "private") return;
  await upsertUser(ctx);
  const adminId = ctx.from?.id;

  // ── Admin broadcast intercept ─────────────────────────────────────────────
  if (adminId && pendingBroadcast.has(adminId) && await isAdmin(adminId)) {
    pendingBroadcast.delete(adminId);
    await handleBroadcast(ctx);
    return;
  }

  // ── Normal file handling ──────────────────────────────────────────────────
  const msg = ctx.message as any;
  let fileId: string | null      = null;
  let fileUniqueId: string | null = null;
  let fileName: string | null    = null;
  let mimeType: string | null    = null;
  let fileSize: number | null    = null;
  let fileType = "document";
  let duration: number | null    = null;
  let width: number | null       = null;
  let height: number | null      = null;

  if (msg.document) {
    fileId = msg.document.file_id;  fileUniqueId = msg.document.file_unique_id;
    fileName = msg.document.file_name || null;  mimeType = msg.document.mime_type || null;
    fileSize = msg.document.file_size || null;  fileType = "document";
  } else if (msg.video) {
    fileId = msg.video.file_id;  fileUniqueId = msg.video.file_unique_id;
    fileName = msg.video.file_name || null;  mimeType = msg.video.mime_type || "video/mp4";
    fileSize = msg.video.file_size || null;  fileType = "video";
    duration = msg.video.duration || null;  width = msg.video.width || null;  height = msg.video.height || null;
  } else if (msg.audio) {
    fileId = msg.audio.file_id;  fileUniqueId = msg.audio.file_unique_id;
    fileName = msg.audio.file_name || msg.audio.title || null;
    mimeType = msg.audio.mime_type || "audio/mpeg";
    fileSize = msg.audio.file_size || null;  fileType = "audio";
    duration = msg.audio.duration || null;
  } else if (msg.voice) {
    fileId = msg.voice.file_id;  fileUniqueId = msg.voice.file_unique_id;
    fileName = "voice_message.ogg";  mimeType = msg.voice.mime_type || "audio/ogg";
    fileSize = msg.voice.file_size || null;  fileType = "voice";
    duration = msg.voice.duration || null;
  } else if (msg.video_note) {
    fileId = msg.video_note.file_id;  fileUniqueId = msg.video_note.file_unique_id;
    fileName = "video_note.mp4";  mimeType = "video/mp4";
    fileSize = msg.video_note.file_size || null;  fileType = "video_note";
    duration = msg.video_note.duration || null;
  } else if (msg.animation) {
    fileId = msg.animation.file_id;  fileUniqueId = msg.animation.file_unique_id;
    fileName = msg.animation.file_name || "animation.mp4";
    mimeType = msg.animation.mime_type || "video/mp4";
    fileSize = msg.animation.file_size || null;  fileType = "animation";
    duration = msg.animation.duration || null;
  } else if (msg.sticker) {
    fileId = msg.sticker.file_id;  fileUniqueId = msg.sticker.file_unique_id;
    fileName = "sticker.webp";  mimeType = "image/webp";
    fileSize = msg.sticker.file_size || null;  fileType = "sticker";
  } else if (msg.photo && msg.photo.length > 0) {
    const photo = msg.photo[msg.photo.length - 1];
    fileId = photo.file_id;  fileUniqueId = photo.file_unique_id;
    fileName = "photo.jpg";  mimeType = "image/jpeg";
    fileSize = photo.file_size || null;  fileType = "photo";
    width = photo.width || null;  height = photo.height || null;
  } else {
    // Not a file — if admin, remind them about /goforuser syntax
    return;
  }

  if (!fileId || !fileUniqueId) return;

  const chatId      = ctx.chat.id;
  const messageId   = msg.message_id;
  const fromUserId  = msg.from?.id || null;
  const fromUsername = msg.from?.username || msg.from?.first_name || null;
  const caption     = msg.caption || null;
  const streamable  = isStreamable(mimeType);
  const audioFile   = isAudio(mimeType);
  const imageFile   = (mimeType?.startsWith("image/") ?? false) || fileType === "photo" || fileType === "sticker";

  try {
    const existing = await db.select().from(filesTable).where(eq(filesTable.fileUniqueId, fileUniqueId)).limit(1);
    let recordId: string;

    if (existing.length > 0) {
      recordId = existing[0]!.id;
      await db.update(filesTable).set({ fileId, chatId, messageId }).where(eq(filesTable.id, recordId));
    } else {
      recordId = generateFileId();
      await db.insert(filesTable).values({
        id: recordId, fileId, fileUniqueId, fileName, mimeType, fileSize, fileType,
        fromUserId, fromUsername, chatId, messageId, caption,
        duration, width, height, isStreamable: streamable, isAudio: audioFile,
      });
    }

    const baseUrl       = getBaseUrl();
    const downloadUrl   = `${baseUrl}/api/download/${recordId}`;
    const streamPageUrl = `${baseUrl}/api/stream-page/${recordId}`;
    const typeEmoji     = getTypeEmoji(fileType);
    const canStreamOnline = streamable || audioFile;
    const showOnlineLink  = canStreamOnline || imageFile;
    const onlineLabel     = canStreamOnline ? "▶️ Stream Link" : "🖼 View Link";

    let replyText = `${typeEmoji} <b>${fileName || "File"}</b>\n`;
    if (mimeType)  replyText += `🗂 Type: <code>${mimeType}</code>\n`;
    if (fileSize)  replyText += `📦 Size: ${formatSize(fileSize)}\n`;
    if (duration)  replyText += `⏱ Duration: ${formatDuration(duration)}\n`;
    replyText += `\n⬇️ <b>Download Link</b>\n<code>${downloadUrl}</code>\n`;
    if (showOnlineLink) replyText += `\n${onlineLabel}\n<code>${streamPageUrl}</code>\n`;
    replyText += `\n💡 <i>Tap a link to copy it. For the smoothest playback, open it in an <b>external browser</b> like Chrome, Safari or Firefox.</i> 🚀`;

    const buttons = buildButtons(baseUrl, recordId, canStreamOnline, imageFile);
    await ctx.replyWithHTML(replyText, {
      reply_parameters: { message_id: messageId },
      ...buttons,
    });

    const logMsg =
      `📥 <b>New File Received</b>\n` +
      `👤 From: ${fromUsername ? `@${fromUsername}` : "Unknown"} (${fromUserId})\n` +
      `${typeEmoji} File: ${fileName || "Untitled"}\n` +
      `🗂 Type: ${mimeType || fileType}\n` +
      `📦 Size: ${fileSize ? formatSize(fileSize) : "Unknown"}\n` +
      `🆔 ID: <code>${recordId}</code>\n` +
      `⬇️ <a href="${downloadUrl}">Download</a>` +
      (streamable || audioFile ? `\n▶️ <a href="${streamPageUrl}">Stream Online</a>` : imageFile ? `\n🖼 <a href="${streamPageUrl}">View Online</a>` : "");

    const logResult = await logToChannel(chatId, messageId, logMsg);
    if (logResult) {
      await db.update(filesTable)
        .set({ chatId: logResult.logChatId, messageId: logResult.logMessageId })
        .where(eq(filesTable.id, recordId));
    }
  } catch (err) {
    logger.error({ err }, "Error processing file message");
    await ctx.reply("❌ An error occurred while processing your file. Please try again.");
  }
});

// ── Utilities ─────────────────────────────────────────────────────────────────
function buildButtons(baseUrl: string, recordId: string, canStream: boolean, isImage = false) {
  const downloadUrl   = `${baseUrl}/api/download/${recordId}`;
  const streamPageUrl = `${baseUrl}/api/stream-page/${recordId}`;
  if (canStream) {
    return Markup.inlineKeyboard([
      [Markup.button.url("⬇️ Download", downloadUrl), Markup.button.url("▶️ Stream Online", streamPageUrl)],
    ]);
  }
  if (isImage) {
    return Markup.inlineKeyboard([
      [Markup.button.url("⬇️ Download", downloadUrl), Markup.button.url("🖼 View Online", streamPageUrl)],
    ]);
  }
  return Markup.inlineKeyboard([[Markup.button.url("⬇️ Download", downloadUrl)]]);
}

function getTypeEmoji(fileType: string): string {
  if (fileType === "video" || fileType === "animation" || fileType === "video_note") return "🎬";
  if (fileType === "audio" || fileType === "voice") return "🎵";
  if (fileType === "photo") return "🖼";
  if (fileType === "sticker") return "🎭";
  return "📄";
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatDuration(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

// ── Bot launch ────────────────────────────────────────────────────────────────
export function startBot(): void {
  logger.info("Starting Telegram bot...");

  bot.catch((err: any, ctx) => {
    const userId = ctx?.from?.id;
    const chatId = ctx?.chat?.id;
    if (err?.response?.error_code === 403) {
      logger.warn({ userId, chatId, errorCode: 403 }, "Bot blocked by user");
    } else if (err?.code === "ETELEGRAM") {
      logger.error({ userId, chatId, errorCode: err?.response?.error_code, description: err?.response?.description }, "Telegram API error");
    } else {
      logger.error({ err, userId, chatId }, "Error in bot handler");
    }
  });

  bot.launch().catch((err) => logger.error({ err }, "Main bot crashed"));
  logger.info("Telegram bot started");
}
