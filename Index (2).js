const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const express = require("express");
const pino = require("pino");
const { Boom } = require("@hapi/boom");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
  getContentType,
} = require("@whiskeysockets/baileys");

// Crash guards: keep the server alive 24/7 even on temporary WhatsApp/network errors
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason?.message || reason);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err?.message || err);
});

let sharp = null;
try {
  sharp = require("sharp");
} catch (_) {
  console.log("sharp not installed — sticker command requires sharp in package.json.");
}

const PORT = Number(process.env.PORT) || 3000;
const BOT_NAME = process.env.BOT_NAME || "KingBot";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const OWNER_NUMBER = (process.env.OWNER_NUMBER || "").replace(/\D/g, "");
const SESSION_DATA = (process.env.SESSION_DATA || "").trim();
const AUTH_DIR = path.join(__dirname, "auth_info");
const CREDS_FILE = path.join(AUTH_DIR, "creds.json");
const DATA_FILE = path.join(__dirname, "data.json");

const logger = pino({ level: "silent" });
const botSentIds = new Set();
const awayCooldowns = new Map();
const messageCache = new Map();
const startedAt = Date.now();
const AWAY_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_CACHE_ITEMS = 400;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;

const OWNER_COMMANDS = new Set([
  "!help", "/help", "!ping", "/ping", "!uptime", "/uptime", "!session",
  "!autostatus", "!autolike", "!likeemoji", "!antidelete",
  "!autovv", "!autoread", "!alwaysonline",
  "!vv", "!save", "!s", "!sticker",
  "!remind", "!reminders", "!delreminder",
  "!note", "!notes", "!delnote", "!clearnotes",
  "!cmd", "!cmds", "!delcmd", "!away",
  "!ai", "/ai", "!study", "/study", "!quiz", "/quiz", "!summarize", "/summarize",
]);

let sock = null;
let connectionStatus = "initializing";
let lastPairingCode = "";
let linkedNumber = "";
let lastError = "";
let isConnecting = false;
let presenceTimer = null;
let sessionBackupSent = false;

function defaultData() {
  return {
    selfJid: "",
    notes: [],
    commands: {},
    reminders: [],
    autoStatusView: true,
    autoStatusLike: false,
    likeEmoji: "❤️",
    antiDelete: true,
    autoViewOnce: false,
    autoRead: false,
    alwaysOnline: false,
    away: {
      enabled: false,
      message: "I'm currently away from WhatsApp. I'll reply as soon as I'm back.",
    },
  };
}

function loadData() {
  const base = defaultData();
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      return {
        selfJid: typeof parsed.selfJid === "string" ? parsed.selfJid : "",
        notes: Array.isArray(parsed.notes) ? parsed.notes : [],
        commands: parsed.commands && typeof parsed.commands === "object" ? parsed.commands : {},
        reminders: Array.isArray(parsed.reminders) ? parsed.reminders : [],
        autoStatusView:
          typeof parsed.autoStatusView === "boolean" ? parsed.autoStatusView : base.autoStatusView,
        autoStatusLike: Boolean(parsed.autoStatusLike),
        likeEmoji: parsed.likeEmoji || base.likeEmoji,
        antiDelete:
          typeof parsed.antiDelete === "boolean" ? parsed.antiDelete : base.antiDelete,
        autoViewOnce: Boolean(parsed.autoViewOnce),
        autoRead: Boolean(parsed.autoRead),
        alwaysOnline: Boolean(parsed.alwaysOnline),
        away: {
          enabled: Boolean(parsed.away?.enabled),
          message: parsed.away?.message || base.away.message,
        },
      };
    }
  } catch (err) {
    console.error("Failed to load data.json:", err.message);
  }
  return base;
}

let store = loadData();

function saveData() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
  } catch (err) {
    console.error("Failed to save data.json:", err.message);
  }
}

function restoreSessionFromEnv() {
  if (!SESSION_DATA) return;
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    if (fs.existsSync(CREDS_FILE)) return;

    if (SESSION_DATA.startsWith("KB2:")) {
      const b64 = SESSION_DATA.slice(4).trim();
      const rawJson = zlib.gunzipSync(Buffer.from(b64, "base64")).toString("utf8");
      const bundle = JSON.parse(rawJson);
      if (bundle && typeof bundle.files === "object") {
        let count = 0;
        for (const [name, content] of Object.entries(bundle.files)) {
          const safeName = path.basename(name);
          if (!safeName || safeName === "." || safeName === "..") continue;
          fs.writeFileSync(path.join(AUTH_DIR, safeName), String(content));
          count++;
        }
        console.log(`Restored full WhatsApp session (${count} files) from SESSION_DATA.`);
        return;
      }
    }

    console.log("Skipping old SESSION_DATA format (use !session to generate a new KB2 backup).");
  } catch (err) {
    console.error("Failed to restore SESSION_DATA:", err.message);
  }
}

async function sendSessionBackupToOwner(targetJid) {
  try {
    if (!fs.existsSync(AUTH_DIR) || !fs.existsSync(CREDS_FILE) || !targetJid) return;
    const files = {};
    for (const entry of fs.readdirSync(AUTH_DIR)) {
      const fullPath = path.join(AUTH_DIR, entry);
      if (!fs.statSync(fullPath).isFile()) continue;
      if (
        entry === "creds.json" ||
        entry.startsWith("app-state-sync-") ||
        entry.startsWith("pre-key-") ||
        entry.startsWith("session-") ||
        entry.startsWith("sender-key-")
      ) {
        files[entry] = fs.readFileSync(fullPath, "utf8");
      }
    }
    const payload = JSON.stringify({ v: 2, files });
    const compressed = zlib.gzipSync(Buffer.from(payload, "utf8")).toString("base64");
    const encoded = `KB2:${compressed}`;

    await sendText(
      targetJid,
      "🔐 *Full Login Backup (v2)*\nLong-press the *next message*, copy it, and save it in Render → *Environment* as:\n*Key:* `SESSION_DATA`\n*Value:* (paste the next message)"
    );
    await sendText(targetJid, encoded);
    sessionBackupSent = true;
  } catch (err) {
    console.error("Session backup error:", err.message);
  }
}

function formatCode(code) {
  const clean = String(code || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  return clean;
}

function formatUptime(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(" ");
}

function parseDuration(str) {
  const match = String(str || "").trim().match(/^(\d+)([smhd])$/i);
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!value || value <= 0) return null;
  const multipliers = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  return value * multipliers[unit];
}

function trackSentId(id) {
  if (!id) return;
  botSentIds.add(id);
  if (botSentIds.size > 400) {
    const first = botSentIds.values().next().value;
    botSentIds.delete(first);
  }
}

function normalizeNum(jid) {
  return String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
}

function getOwnerJid() {
  // Prefer the exact JID of your active Message Yourself chat (handles @lid properly!)
  if (store.selfJid) return store.selfJid;
  const num = normalizeNum(sock?.user?.id) || OWNER_NUMBER;
  return num ? `${num}@s.whatsapp.net` : "";
}

function isFreshMessage(msg) {
  const ts = Number(msg?.messageTimestamp || 0);
  if (!ts) return true;
  const msgMs = ts > 1e12 ? ts : ts * 1000;
  return Math.abs(Date.now() - msgMs) < 300000;
}

function unwrapMessage(message) {
  if (!message) return null;
  if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
  if (message.viewOnceMessageV2Extension?.message) {
    return unwrapMessage(message.viewOnceMessageV2Extension.message);
  }
  if (message.documentWithCaptionMessage?.message) {
    return unwrapMessage(message.documentWithCaptionMessage.message);
  }
  return message;
}

function isMediaType(type) {
  return ["imageMessage", "videoMessage", "audioMessage", "stickerMessage", "documentMessage"].includes(
    type
  );
}

function isViewOnceMessage(message) {
  if (!message) return false;
  if (
    message.viewOnceMessage ||
    message.viewOnceMessageV2 ||
    message.viewOnceMessageV2Extension
  ) {
    return true;
  }
  const inner = unwrapMessage(message);
  return Boolean(
    inner?.imageMessage?.viewOnce ||
      inner?.videoMessage?.viewOnce ||
      inner?.audioMessage?.viewOnce
  );
}

function getMessageText(message) {
  const m = unwrapMessage(message);
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ""
  ).trim();
}

function getContextInfo(message) {
  const m = unwrapMessage(message);
  if (!m) return null;
  const type = getContentType(m);
  return m[type]?.contextInfo || null;
}

function cacheIncomingMessage(id, payload) {
  if (!id) return;
  messageCache.set(id, payload);
  if (messageCache.size > MAX_CACHE_ITEMS) {
    const firstKey = messageCache.keys().next().value;
    messageCache.delete(firstKey);
  }
}

async function safeDownloadMedia(rawMsg) {
  const inner = unwrapMessage(rawMsg?.message);
  if (!inner) return null;
  const type = getContentType(inner);
  if (!isMediaType(type)) return null;
  const media = inner[type];
  const fileLen = Number(media?.fileLength || 0);
  if (fileLen > MAX_MEDIA_BYTES) return null;

  // Strip viewOnce flag on a shallow copy so Baileys downloads cleanly
  const cleanMsg = { [type]: { ...media, viewOnce: false } };

  const buffer = await downloadMediaMessage(
    { key: rawMsg.key, message: cleanMsg },
    "buffer",
    {},
    { logger, reuploadRequest: sock.updateMediaMessage }
  );
  return { buffer, type, media };
}

async function forwardSavedMedia(rawMsg, targetJid, label) {
  const downloaded = await safeDownloadMedia(rawMsg);
  if (!downloaded) throw new Error("Media is missing, already expired, or larger than 8 MB.");
  const { buffer, type, media } = downloaded;
  const caption = [label, media?.caption || ""].filter(Boolean).join("\n");

  if (type === "imageMessage") {
    const sent = await sock.sendMessage(targetJid, { image: buffer, caption });
    trackSentId(sent?.key?.id);
    return true;
  }
  if (type === "videoMessage") {
    const sent = await sock.sendMessage(targetJid, { video: buffer, caption });
    trackSentId(sent?.key?.id);
    return true;
  }
  if (type === "audioMessage") {
    const sent = await sock.sendMessage(targetJid, {
      audio: buffer,
      mimetype: media?.mimetype || "audio/ogg; codecs=opus",
      ptt: Boolean(media?.ptt),
    });
    trackSentId(sent?.key?.id);
    if (label) await sendText(targetJid, label);
    return true;
  }
  if (type === "stickerMessage") {
    const sent = await sock.sendMessage(targetJid, { sticker: buffer });
    trackSentId(sent?.key?.id);
    if (label) await sendText(targetJid, label);
    return true;
  }
  if (type === "documentMessage") {
    const sent = await sock.sendMessage(targetJid, {
      document: buffer,
      mimetype: media?.mimetype || "application/octet-stream",
      fileName: media?.fileName || "saved-file",
      caption,
    });
    trackSentId(sent?.key?.id);
    return true;
  }
  return false;
}

async function sendStickerFromMessage(rawMsg, replyJid, quoted) {
  if (!sharp) {
    return sendText(
      replyJid,
      'Add "sharp": "^0.33.5" to package.json on GitHub so sticker conversion works.',
      quoted
    );
  }
  const downloaded = await safeDownloadMedia(rawMsg);
  if (!downloaded || downloaded.type !== "imageMessage") {
    return sendText(replyJid, "Reply to a photo with *!s* to make a sticker.", quoted);
  }
  const webp = await sharp(downloaded.buffer)
    .resize(512, 512, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .webp({ quality: 80 })
    .toBuffer();

  const sent = await sock.sendMessage(replyJid, { sticker: webp }, quoted ? { quoted } : undefined);
  trackSentId(sent?.key?.id);
}

function getQuotedRawMessage(msg) {
  const ctx = getContextInfo(msg.message);
  if (!ctx) return null;

  // 1) Prefer the ORIGINAL cached incoming message (keeps full view-once media keys!)
  if (ctx.stanzaId && messageCache.has(ctx.stanzaId)) {
    const cached = messageCache.get(ctx.stanzaId);
    if (cached?.rawMsg) return cached.rawMsg;
  }

  // 2) Fallback to WhatsApp's quotedMessage payload
  if (!ctx.quotedMessage) return null;
  return {
    key: {
      remoteJid: ctx.remoteJid || msg.key.remoteJid,
      fromMe: ctx.participant
        ? normalizeNum(ctx.participant) === normalizeNum(sock?.user?.id)
        : false,
      id: ctx.stanzaId,
      participant: ctx.participant,
    },
    message: ctx.quotedMessage,
  };
}

async function askGemini(prompt) {
  if (!GEMINI_API_KEY) return "GEMINI_API_KEY is not set on the server yet.";
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": GEMINI_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text: `You are ${BOT_NAME}, a private personal WhatsApp assistant for your owner only. Keep replies clear, helpful, and concise for WhatsApp.`,
            },
          ],
        },
        contents: [{ parts: [{ text: prompt }] }],
      }),
    }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
  return (
    data.candidates?.[0]?.content?.parts?.[0]?.text ||
    "Sorry, I couldn't generate a reply right now."
  );
}

function getHelpText() {
  return (
    `*${BOT_NAME} — Private Commands (Owner Only)*\n\n` +
    `*System*\n` +
    `• *!ping* — check if bot is online\n` +
    `• *!uptime* — see uptime\n` +
    `• *!session* — resend full login backup\n\n` +
    `*Status & Privacy*\n` +
    `• *!autostatus on/off* — auto-view statuses\n` +
    `• *!autolike on/off* — auto-react to statuses\n` +
    `• *!likeemoji <emoji>* — set reaction emoji\n` +
    `• *!antidelete on/off* — recover deleted messages\n` +
    `• *!autovv on/off* — auto-save view-once media\n` +
    `• *!autoread on/off* — auto-read 1:1 DMs\n` +
    `• *!alwaysonline on/off* — stay appearing online\n\n` +
    `*Media Tools (reply in any chat)*\n` +
    `• *!vv* — save a view-once photo/video privately\n` +
    `• *!save* — save any status, photo, or video\n` +
    `• *!s* — turn any photo into a sticker\n\n` +
    `*Reminders & Notes*\n` +
    `• *!remind 30m <text>* — set a timer (s/m/h/d)\n` +
    `• *!reminders* / *!delreminder <n>*\n` +
    `• *!note <text>* / *!notes* / *!delnote <n>*\n` +
    `• *!clearnotes* — delete all notes\n\n` +
    `*Custom Commands & Away*\n` +
    `• *!cmd !trigger = reply* — add command\n` +
    `• *!cmds* / *!delcmd !trigger*\n` +
    `• *!away on <msg>* / *!away off* / *!away*\n\n` +
    `*AI & Study*\n` +
    `• *!ai <q>* • *!study <topic>*\n` +
    `• *!quiz <topic>* • *!summarize <notes>*`
  );
}

function buildPromptFromCommand(text) {
  const lower = text.toLowerCase();
  if (lower.startsWith("!ai ") || lower.startsWith("/ai ")) return text.slice(4).trim();
  if (lower.startsWith("!study ") || lower.startsWith("/study ")) {
    return `Explain this topic clearly for exam revision with simple bullet points: ${text.slice(7).trim()}`;
  }
  if (lower.startsWith("!quiz ") || lower.startsWith("/quiz ")) {
    return `Give 3 short exam-ready practice questions with brief model answers right below each one for: ${text.slice(6).trim()}`;
  }
  if (lower.startsWith("!summarize ") || lower.startsWith("/summarize ")) {
    return `Summarize these notes into crisp, exam-ready bullet points:\n\n${text.slice(11).trim()}`;
  }
  return null;
}

async function sendText(jid, text, quoted) {
  if (!sock || !jid) return;
  const sent = await sock.sendMessage(
    jid,
    { text: String(text).slice(0, 4000) },
    quoted ? { quoted } : undefined
  );
  trackSentId(sent?.key?.id);
}

function startPresenceLoop() {
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = setInterval(() => {
    if (!sock || connectionStatus !== "connected") return;
    if (store.alwaysOnline) sock.sendPresenceUpdate("available").catch(() => {});
  }, 25000);
}

function startReminderLoop() {
  setInterval(async () => {
    if (!sock || connectionStatus !== "connected" || !store.reminders.length) return;
    const ownerJid = getOwnerJid();
    if (!ownerJid) return;
    const now = Date.now();
    const due = store.reminders.filter((r) => r.dueAt <= now);
    if (!due.length) return;

    store.reminders = store.reminders.filter((r) => r.dueAt > now);
    saveData();

    for (const r of due) {
      await sendText(ownerJid, `⏰ *Reminder:* ${r.text}`).catch(() => {});
    }
  }, 10000);
}

async function handleToggle(jid, msg, key, label, rawArg) {
  const arg = rawArg.trim().toLowerCase();
  if (!arg) return sendText(jid, `${label}: *${store[key] ? "ON" : "OFF"}*`, msg);
  if (arg === "on") {
    store[key] = true;
    saveData();
    if (key === "alwaysOnline" && sock && connectionStatus === "connected") {
      sock.sendPresenceUpdate("available").catch(() => {});
    }
    return sendText(jid, `${label} turned *ON*.`, msg);
  }
  if (arg === "off") {
    store[key] = false;
    saveData();
    if (key === "alwaysOnline" && sock && connectionStatus === "connected") {
      sock.sendPresenceUpdate("unavailable").catch(() => {});
    }
    return sendText(jid, `${label} turned *OFF*.`, msg);
  }
  return sendText(jid, `Use *on* or *off*. Example: *${label.toLowerCase()} on*`, msg);
}

async function handleOwnerMediaCommands(jid, text, msg) {
  const lower = text.toLowerCase();
  const cmdKey = lower.split(/\s+/)[0];
  const ownerJid = getOwnerJid() || jid;

  if (cmdKey === "!vv") {
    const quoted = getQuotedRawMessage(msg);
    if (!quoted) {
      await sendText(ownerJid, "Reply directly to a view-once photo or video with *!vv*.");
      return true;
    }
    try {
      const ok = await forwardSavedMedia(quoted, ownerJid, "👁️ *Saved View-Once Media*");
      if (!ok) {
        await sendText(ownerJid, "No photo/video found in that replied view-once message.");
      }
    } catch (err) {
      await sendText(ownerJid, `Could not save view-once: ${err.message}`);
    }
    return true;
  }

  if (cmdKey === "!save") {
    const quoted = getQuotedRawMessage(msg);
    const inner = unwrapMessage(msg.message);
    const innerType = inner ? getContentType(inner) : "";
    const target = quoted || (isMediaType(innerType) ? msg : null);
    if (!target) {
      await sendText(ownerJid, "Reply directly to a status, photo, or video with *!save*.");
      return true;
    }
    try {
      const ok = await forwardSavedMedia(target, ownerJid, "💾 *Saved Media*");
      if (!ok) await sendText(ownerJid, "No supported photo/video/audio found to save.");
    } catch (err) {
      await sendText(ownerJid, `Could not save media: ${err.message}`);
    }
    return true;
  }

  if (cmdKey === "!s" || cmdKey === "!sticker") {
    const quoted = getQuotedRawMessage(msg);
    const inner = unwrapMessage(msg.message);
    const source = quoted || (inner?.imageMessage ? msg : null);
    if (!source) {
      await sendText(jid, "Reply to a photo with *!s* to make a sticker.", msg);
      return true;
    }
    try {
      await sendStickerFromMessage(source, jid, msg);
    } catch (err) {
      await sendText(jid, `Sticker error: ${err.message}`, msg);
    }
    return true;
  }

  return false;
}

async function handleOwnerMessage(jid, text, msg) {
  // Always remember the exact active JID of your Message Yourself chat (including @lid!)
  if (store.selfJid !== jid) {
    store.selfJid = jid;
    saveData();
  }

  const handledMedia = await handleOwnerMediaCommands(jid, text, msg);
  if (handledMedia) return;

  const lower = text.toLowerCase();
  const cmdKey = lower.split(/\s+/)[0];

  if (cmdKey === "!help" || cmdKey === "/help") return sendText(jid, getHelpText(), msg);
  if (cmdKey === "!ping" || cmdKey === "/ping") {
    return sendText(
      jid,
      `*${BOT_NAME}* is online.\nUptime: ${formatUptime(Date.now() - startedAt)}\nBackup saved: ${SESSION_DATA.startsWith("KB2:") ? "Yes" : "No (send !session)"}`,
      msg
    );
  }
  if (cmdKey === "!uptime" || cmdKey === "/uptime") {
    return sendText(jid, `Uptime: *${formatUptime(Date.now() - startedAt)}*`, msg);
  }
  if (cmdKey === "!session") {
    return sendSessionBackupToOwner(jid);
  }

  if (cmdKey === "!autostatus") {
    return handleToggle(jid, msg, "autoStatusView", "Auto Status View", text.slice(11));
  }
  if (cmdKey === "!autolike") {
    return handleToggle(jid, msg, "autoStatusLike", "Auto Status Like", text.slice(9));
  }
  if (lower.startsWith("!likeemoji ")) {
    const emoji = text.slice(11).trim();
    if (!emoji) return sendText(jid, "Usage: *!likeemoji 🔥*", msg);
    store.likeEmoji = emoji;
    saveData();
    return sendText(jid, `Status reaction emoji set to ${emoji}`, msg);
  }
  if (cmdKey === "!antidelete") {
    return handleToggle(jid, msg, "antiDelete", "Anti-Delete", text.slice(11));
  }
  if (cmdKey === "!autovv") {
    return handleToggle(jid, msg, "autoViewOnce", "Auto View-Once Saver", text.slice(7));
  }
  if (cmdKey === "!autoread") {
    return handleToggle(jid, msg, "autoRead", "Auto-Read DMs", text.slice(9));
  }
  if (cmdKey === "!alwaysonline") {
    return handleToggle(jid, msg, "alwaysOnline", "Always Online", text.slice(13));
  }

  if (lower.startsWith("!remind ")) {
    const parts = text.slice(8).trim().split(/\s+/);
    const delayMs = parseDuration(parts[0]);
    const reminderText = parts.slice(1).join(" ").trim();
    if (!delayMs || !reminderText) {
      return sendText(jid, "Usage: *!remind 30m Check assignments* (units: s, m, h, d)", msg);
    }
    store.reminders.push({
      id: Date.now().toString(36),
      text: reminderText,
      dueAt: Date.now() + delayMs,
    });
    saveData();
    return sendText(jid, `⏰ Reminder set for *${parts[0]}*: "${reminderText}"`, msg);
  }
  if (cmdKey === "!reminders") {
    if (!store.reminders.length) return sendText(jid, "No active reminders.", msg);
    const list = store.reminders
      .map((r, i) => `${i + 1}. ${r.text} (in ${formatUptime(r.dueAt - Date.now())})`)
      .join("\n");
    return sendText(jid, `*Active Reminders*\n${list}`, msg);
  }
  if (lower.startsWith("!delreminder ")) {
    const idx = Number(text.slice(13).trim()) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= store.reminders.length) {
      return sendText(jid, "Invalid reminder number. Check *!reminders* first.", msg);
    }
    const [removed] = store.reminders.splice(idx, 1);
    saveData();
    return sendText(jid, `Cancelled reminder: "${removed.text}"`, msg);
  }

  if (lower.startsWith("!note ")) {
    const noteText = text.slice(6).trim();
    if (!noteText) return sendText(jid, "Usage: *!note Buy notebooks*", msg);
    store.notes.push(noteText);
    saveData();
    return sendText(jid, `Saved note #${store.notes.length}.`, msg);
  }
  if (cmdKey === "!notes") {
    if (!store.notes.length) return sendText(jid, "No saved notes yet.", msg);
    const list = store.notes.map((n, i) => `${i + 1}. ${n}`).join("\n");
    return sendText(jid, `*Your Notes*\n${list}`, msg);
  }
  if (lower.startsWith("!delnote ")) {
    const idx = Number(text.slice(9).trim()) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= store.notes.length) {
      return sendText(jid, "Invalid note number. Check *!notes* first.", msg);
    }
    const [removed] = store.notes.splice(idx, 1);
    saveData();
    return sendText(jid, `Deleted note: "${removed}"`, msg);
  }
  if (cmdKey === "!clearnotes") {
    store.notes = [];
    saveData();
    return sendText(jid, "All notes cleared.", msg);
  }

  if (lower.startsWith("!cmd ")) {
    const body = text.slice(5).trim();
    const eqIndex = body.indexOf("=");
    if (eqIndex === -1) return sendText(jid, "Usage: *!cmd !trigger = your reply*", msg);
    const trigger = body.slice(0, eqIndex).trim().toLowerCase();
    const reply = body.slice(eqIndex + 1).trim();
    if (!trigger || !reply) return sendText(jid, "Both a trigger and a reply are required.", msg);
    store.commands[trigger] = reply;
    saveData();
    return sendText(jid, `Custom command saved: *${trigger}*`, msg);
  }
  if (cmdKey === "!cmds") {
    const keys = Object.keys(store.commands);
    if (!keys.length) return sendText(jid, "No custom commands saved yet.", msg);
    return sendText(jid, `*Custom Commands*\n${keys.map((k) => `• ${k}`).join("\n")}`, msg);
  }
  if (lower.startsWith("!delcmd ")) {
    const trigger = text.slice(8).trim().toLowerCase();
    if (!store.commands[trigger]) return sendText(jid, `No custom command found for *${trigger}*.`, msg);
    delete store.commands[trigger];
    saveData();
    return sendText(jid, `Deleted custom command *${trigger}*.`, msg);
  }

  if (cmdKey === "!away") {
    const arg = text.slice(5).trim();
    const argLower = arg.toLowerCase();
    if (!arg) {
      return sendText(
        jid,
        `Away mode: *${store.away.enabled ? "ON" : "OFF"}*\nMessage: ${store.away.message}`,
        msg
      );
    }
    if (argLower === "off") {
      store.away.enabled = false;
      saveData();
      return sendText(jid, "Away mode turned *OFF*.", msg);
    }
    if (argLower === "on") {
      store.away.enabled = true;
      saveData();
      return sendText(jid, `Away mode turned *ON*.\nMessage: ${store.away.message}`, msg);
    }
    if (argLower.startsWith("on ")) {
      store.away.enabled = true;
      store.away.message = arg.slice(3).trim();
      saveData();
      return sendText(jid, `Away mode turned *ON*.\nMessage: ${store.away.message}`, msg);
    }
    return sendText(jid, "Usage: *!away on <message>* or *!away off*", msg);
  }

  if (store.commands[lower]) return sendText(jid, store.commands[lower], msg);
  if (store.commands[cmdKey]) return sendText(jid, store.commands[cmdKey], msg);

  const cmdPrompt = buildPromptFromCommand(text);
  if (cmdPrompt) {
    const reply = await askGemini(cmdPrompt);
    return sendText(jid, reply, msg);
  }

  if (!text.startsWith("*")) {
    const reply = await askGemini(text);
    return sendText(jid, reply, msg);
  }
}

async function startBot() {
  if (isConnecting) return;
  isConnecting = true;
  lastError = "";

  try {
    restoreSessionFromEnv();
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      browser: ["Ubuntu", "Chrome", "20.0.04"],
      markOnlineOnConnect: store.alwaysOnline,
      syncFullHistory: false,
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === "open") {
        connectionStatus = "connected";
        lastPairingCode = "";
        lastError = "";
        linkedNumber = normalizeNum(sock.user?.id);
        startPresenceLoop();
        console.log(`${BOT_NAME} connected as ${linkedNumber} (lid: ${sock.user?.lid || "none"})`);

        if (!SESSION_DATA.startsWith("KB2:") && !sessionBackupSent) {
          setTimeout(() => {
            sendSessionBackupToOwner(getOwnerJid());
          }, 5000);
        }
      } else if (connection === "close") {
        const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        if (shouldReconnect) {
          connectionStatus = "reconnecting";
          console.log(`Connection closed (${statusCode}). Reconnecting in 4s...`);
          setTimeout(() => {
            isConnecting = false;
            startBot();
          }, 4000);
          return;
        }

        connectionStatus = "logged_out";
        linkedNumber = "";
        lastPairingCode = "";
        sessionBackupSent = false;
        console.log("Logged out. Clearing auth_info...");
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        setTimeout(() => {
          isConnecting = false;
          startBot();
        }, 2000);
        return;
      } else if (connection === "connecting") {
        connectionStatus = state.creds.registered ? "connecting" : "waiting_to_link";
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify" && type !== "append") return;

      for (const msg of messages) {
        try {
          if (!msg.message || !msg.key.remoteJid) continue;
          const jid = msg.key.remoteJid;
          const ownerJid = getOwnerJid();
          const inner = unwrapMessage(msg.message);
          const innerType = inner ? getContentType(inner) : "";

          if (type === "append" && (!msg.key.fromMe || !isFreshMessage(msg))) continue;

          if (jid === "status@broadcast") {
            if (!msg.key.fromMe && msg.key.id) {
              // Cache recent statuses so !save can grab them cleanly
              if (isMediaType(innerType)) {
                cacheIncomingMessage(msg.key.id, {
                  fromJid: msg.key.participant || jid,
                  senderName: msg.pushName || "",
                  text: getMessageText(msg.message),
                  rawMsg: msg,
                });
              }
              if (store.autoStatusView || store.autoStatusLike) {
                const delayMs = 1500 + Math.floor(Math.random() * 2000);
                setTimeout(async () => {
                  try {
                    if (store.autoStatusView) await sock.readMessages([msg.key]);
                    if (store.autoStatusLike) {
                      await sock.sendMessage(
                        "status@broadcast",
                        { react: { key: msg.key, text: store.likeEmoji || "❤️" } },
                        { statusJidList: [msg.key.participant, sock.user?.id].filter(Boolean) }
                      );
                    }
                  } catch (_) {}
                }, delayMs);
              }
            }
            continue;
          }

          if (botSentIds.has(msg.key.id)) continue;

          // Anti-delete recovery
          if (inner?.protocolMessage?.type === 0 && inner.protocolMessage.key?.id) {
            if (store.antiDelete && !msg.key.fromMe && ownerJid) {
              const deleted = messageCache.get(inner.protocolMessage.key.id);
              if (deleted) {
                const who = deleted.senderName || normalizeNum(deleted.fromJid);
                if (deleted.rawMsg && isMediaType(getContentType(unwrapMessage(deleted.rawMsg.message)))) {
                  await forwardSavedMedia(deleted.rawMsg, ownerJid, `🗑️ *Deleted media from ${who}*`).catch(
                    () => {}
                  );
                } else if (deleted.text) {
                  await sendText(ownerJid, `🗑️ *Deleted message from ${who}:*\n${deleted.text}`);
                }
              }
            }
            continue;
          }

          const isGroup = jid.endsWith("@g.us");
          const myNumber = normalizeNum(sock.user?.id);
          const myLid = normalizeNum(sock.user?.lid);
          const remoteNumber = normalizeNum(jid);
          const remoteAltNumber = normalizeNum(msg.key.remoteJidAlt || msg.key.senderPn || "");
          const isSelfChat =
            !isGroup &&
            ((Boolean(myNumber) && (remoteNumber === myNumber || remoteAltNumber === myNumber)) ||
              (Boolean(myLid) && (remoteNumber === myLid || remoteAltNumber === myLid)) ||
              (Boolean(store.selfJid) && jid === store.selfJid) ||
              (Boolean(OWNER_NUMBER) &&
                (remoteNumber === OWNER_NUMBER || remoteAltNumber === OWNER_NUMBER)));

          const text = getMessageText(msg.message);
          const firstWord = text.toLowerCase().split(/\s+/)[0];

          // ALWAYS cache media messages even when they have a caption (fixes !vv, !save, anti-delete!)
          if (!msg.key.fromMe && msg.key.id && (!isGroup || isViewOnceMessage(msg.message))) {
            cacheIncomingMessage(msg.key.id, {
              fromJid: jid,
              senderName: msg.pushName || "",
              text: text || "",
              rawMsg: isMediaType(innerType) ? msg : null,
            });
          }

          // Auto-save view-once media if enabled
          if (!msg.key.fromMe && store.autoViewOnce && isViewOnceMessage(msg.message) && ownerJid) {
            const who = msg.pushName || normalizeNum(jid);
            await forwardSavedMedia(msg, ownerJid, `👁️ *Auto-Saved View-Once from ${who}*`).catch(
              () => {}
            );
          }

          // Owner-only media commands (!vv, !save, !s) in ANY chat (only your own messages)
          if (msg.key.fromMe && !isSelfChat && ["!vv", "!save", "!s", "!sticker"].includes(firstWord)) {
            await handleOwnerMediaCommands(jid, text, msg);
            continue;
          }

          if (isGroup) continue;

          const isLidOwnerCmd =
            msg.key.fromMe &&
            jid.endsWith("@lid") &&
            (OWNER_COMMANDS.has(firstWord) || Boolean(store.commands[firstWord]));

          if ((isSelfChat || isLidOwnerCmd) && text) {
            await handleOwnerMessage(jid, text, msg);
            continue;
          }

          if (!msg.key.fromMe && store.autoRead) {
            sock.readMessages([msg.key]).catch(() => {});
          }

          if (!msg.key.fromMe && store.away.enabled) {
            const lastSent = awayCooldowns.get(jid) || 0;
            if (Date.now() - lastSent > AWAY_COOLDOWN_MS) {
              awayCooldowns.set(jid, Date.now());
              await sendText(jid, store.away.message, msg);
            }
          }
        } catch (err) {
          console.error("Message handling error:", err.message || err);
        }
      }
    });

    if (!state.creds.registered) connectionStatus = "waiting_to_link";
  } catch (err) {
    lastError = err.message || String(err);
    connectionStatus = "error";
    console.error("Startup error:", lastError);
  } finally {
    isConnecting = false;
  }
}

startReminderLoop();

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.get("/status", (_, res) => {
  res.json({
    bot: BOT_NAME,
    status: connectionStatus,
    linkedNumber,
    pairingCode: lastPairingCode,
    sessionBackedUp: SESSION_DATA.startsWith("KB2:"),
    autoStatusView: store.autoStatusView,
    autoStatusLike: store.autoStatusLike,
    antiDelete: store.antiDelete,
    autoViewOnce: store.autoViewOnce,
    autoRead: store.autoRead,
    alwaysOnline: store.alwaysOnline,
    awayMode: store.away.enabled,
    reminders: store.reminders.length,
    uptime: formatUptime(Date.now() - startedAt),
    geminiConfigured: Boolean(GEMINI_API_KEY),
    error: lastError,
  });
});

app.post("/pair", async (req, res) => {
  try {
    const phone = String(req.body.phone || OWNER_NUMBER || "").replace(/\D/g, "");
    if (!phone || phone.length < 8) {
      return res.status(400).json({
        error: "Enter your full number with country code, digits only (e.g. 254712345678).",
      });
    }
    if (!sock) return res.status(503).json({ error: "Bot is still starting up. Try again in 5 seconds." });
    if (sock.authState?.creds?.registered) {
      return res.status(400).json({
        error: "WhatsApp is already linked. Tap Reset Link first if you want a new code.",
      });
    }

    const rawCode = await sock.requestPairingCode(phone);
    lastPairingCode = formatCode(rawCode);
    connectionStatus = "code_ready";
    lastError = "";
    return res.json({ code: lastPairingCode, phone });
  } catch (err) {
    lastError = err.message || "Could not get pairing code.";
    return res.status(500).json({ error: lastError });
  }
});

app.post("/logout", async (_, res) => {
  try {
    if (sock) await sock.logout().catch(() => {});
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    lastPairingCode = "";
    linkedNumber = "";
    sessionBackupSent = false;
    connectionStatus = "waiting_to_link";
    setTimeout(startBot, 1500);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Reset failed." });
  }
});

app.get("/", (_, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${BOT_NAME} — Link WhatsApp</title>
<style>
  * { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
  body { margin: 0; background: #0b1020; color: #eef2ff; padding: 20px; display: flex; justify-content: center; }
  .card { width: 100%; max-width: 420px; background: #141c33; border: 1px solid #26345f; border-radius: 18px; padding: 22px; box-shadow: 0 12px 35px rgba(0,0,0,.45); }
  h1 { margin: 0 0 6px; font-size: 22px; }
  .sub { margin: 0 0 16px; color: #9eb0df; font-size: 14px; }
  .pill { display: inline-block; padding: 5px 11px; border-radius: 999px; font-size: 12px; font-weight: 700; margin-bottom: 16px; background: #1e2d57; color: #8ec5ff; }
  .pill.ok { background: #123c2a; color: #5ef0a8; }
  .pill.err { background: #4a1820; color: #ff8e9e; }
  label { display: block; font-size: 13px; color: #b7c6ee; margin-bottom: 6px; }
  input { width: 100%; padding: 13px 14px; border-radius: 12px; border: 1px solid #304175; background: #0d1428; color: #fff; font-size: 16px; margin-bottom: 12px; }
  button { width: 100%; padding: 13px; border: 0; border-radius: 12px; background: #25d366; color: #052210; font-size: 15px; font-weight: 800; cursor: pointer; }
  button.sec { margin-top: 10px; background: #233056; color: #dbe6ff; font-weight: 600; }
  .codeBox { margin-top: 16px; padding: 16px; border-radius: 14px; background: #0a1022; border: 1px dashed #25d366; text-align: center; display: none; }
  .code { font-size: 30px; letter-spacing: 3px; font-weight: 900; color: #5ef0a8; margin: 4px 0 8px; }
  .steps { margin-top: 14px; font-size: 13px; color: #b7c6ee; line-height: 1.5; padding-left: 18px; }
  .msg { margin-top: 10px; font-size: 13px; color: #ff9eaa; min-height: 18px; }
</style>
</head>
<body>
  <div class="card">
    <h1>${BOT_NAME}</h1>
    <p class="sub">Private owner-only WhatsApp bot</p>
    <div id="badge" class="pill">Checking status...</div>

    <div id="linkForm">
      <label for="phone">WhatsApp Number (country code, no +)</label>
      <input id="phone" type="tel" inputmode="numeric" placeholder="254712345678" value="${OWNER_NUMBER}" />
      <button id="getCodeBtn">Get Pairing Code</button>
    </div>

    <div id="codeBox" class="codeBox">
      <div style="font-size:12px;color:#9eb0df;">Your pairing code</div>
      <div id="codeText" class="code">---- ----</div>
      <div style="font-size:12px;color:#9eb0df;">WhatsApp → Linked devices → Link a device → Link with phone number instead</div>
    </div>

    <div id="connectedBox" style="display:none;margin-top:10px;">
      <p style="margin:0 0 8px;color:#5ef0a8;font-weight:700;">Linked and running!</p>
      <p style="margin:0;font-size:13px;color:#b7c6ee;">Open your <b>Message Yourself</b> chat and type <b>!help</b>.</p>
    </div>

    <button id="resetBtn" class="sec" style="display:none;">Reset / Unlink WhatsApp</button>
    <div id="msg" class="msg"></div>

    <ol class="steps">
      <li>Tap <b>Get Pairing Code</b> above.</li>
      <li>Open WhatsApp → <b>⋮</b> → <b>Linked devices</b>.</li>
      <li>Tap <b>Link a device</b> → <b>Link with phone number instead</b>.</li>
      <li>Enter the 8-character code.</li>
    </ol>
  </div>

<script>
const badge = document.getElementById("badge");
const linkForm = document.getElementById("linkForm");
const codeBox = document.getElementById("codeBox");
const codeText = document.getElementById("codeText");
const connectedBox = document.getElementById("connectedBox");
const resetBtn = document.getElementById("resetBtn");
const msg = document.getElementById("msg");

async function refresh() {
  try {
    const r = await fetch("/status");
    const d = await r.json();
    badge.className = "pill";
    if (d.status === "connected") {
      badge.className = "pill ok";
      badge.textContent = "Connected (" + (d.linkedNumber || "WhatsApp") + ")";
      linkForm.style.display = "none";
      codeBox.style.display = "none";
      connectedBox.style.display = "block";
      resetBtn.style.display = "block";
    } else if (d.status === "code_ready" && d.pairingCode) {
      badge.textContent = "Code Ready — Enter in WhatsApp";
      linkForm.style.display = "block";
      codeBox.style.display = "block";
      codeText.textContent = d.pairingCode;
      connectedBox.style.display = "none";
      resetBtn.style.display = "block";
    } else if (d.status === "error") {
      badge.className = "pill err";
      badge.textContent = "Error";
      msg.textContent = d.error || "Startup error.";
    } else {
      badge.textContent = "Status: " + d.status.replace(/_/g, " ");
      linkForm.style.display = "block";
      connectedBox.style.display = "none";
      resetBtn.style.display = "none";
    }
    if (!d.geminiConfigured && !msg.textContent) {
      msg.textContent = "Note: Add GEMINI_API_KEY in your host Environment Variables.";
    }
  } catch (e) {}
}

document.getElementById("getCodeBtn").onclick = async () => {
  msg.textContent = "";
  const phone = document.getElementById("phone").value.trim();
  const btn = document.getElementById("getCodeBtn");
  btn.disabled = true;
  btn.textContent = "Requesting code...";
  try {
    const r = await fetch("/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone }),
    });
    const d = await r.json();
    if (!r.ok) {
      msg.textContent = d.error || "Failed to get code.";
    } else {
      codeBox.style.display = "block";
      codeText.textContent = d.code;
    }
  } catch (e) {
    msg.textContent = "Network error. Try again.";
  } finally {
    btn.disabled = false;
    btn.textContent = "Get Pairing Code";
    refresh();
  }
};

resetBtn.onclick = async () => {
  if (!confirm("Unlink this WhatsApp session?")) return;
  await fetch("/logout", { method: "POST" });
  msg.textContent = "Session cleared. You can link again.";
  refresh();
};

refresh();
setInterval(refresh, 4000);
</script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`${BOT_NAME} web pairing page running on port ${PORT}`);
  startBot();
});