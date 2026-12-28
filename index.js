const fs = require("fs");
const path = require("path");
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
const MAX_CACHE_ITEMS = 300;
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

function restoreSessionFromEnv() {
  if (!SESSION_DATA) return;
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    if (!fs.existsSync(CREDS_FILE)) {
      const jsonText = Buffer.from(SESSION_DATA, "base64").toString("utf8");
      JSON.parse(jsonText); // validate JSON
      fs.writeFileSync(CREDS_FILE, jsonText);
      console.log("Restored WhatsApp session from SESSION_DATA env var.");
    }
  } catch (err) {
    console.error("Failed to restore SESSION_DATA:", err.message);
  }
}

async function sendSessionBackupToOwner(targetJid) {
  try {
    if (!fs.existsSync(CREDS_FILE) || !targetJid) return;
    const raw = fs.readFileSync(CREDS_FILE, "utf8");
    const encoded = Buffer.from(raw, "utf8").toString("base64");
    await sendText(
      targetJid,
      "🔐 *Permanent Login Backup*\nLong-press the *next message*, copy it, and save it in Render → *Environment* as:\n*Key:* `SESSION_DATA`\n*Value:* (paste the next message)"
    );
    await sendText(targetJid, encoded);
    sessionBackupSent = true;
  } catch (err) {
    console.error("Session backup error:", err.message);
  }
}

function defaultData() {
  return {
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
  const num = normalizeNum(sock?.user?.id) || OWNER_NUMBER;
  return num ? `${num}@s.whatsapp.net` : "";
}

function isFreshMessage(msg) {
  const ts = Number(msg?.messageTimestamp || 0);
  if (!ts) return true;
  const msgMs = ts > 1e12 ? ts : ts * 1000;
  return Math.abs(Date.now() - msgMs) < 120000;
}

function unwrapMessage(message) {
  if (!message) return null;
  if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
  if (message.viewOnceMessageV2Extension?.message) {
    return unwrapMessage(message.viewOnceMessageV2Extension.message);
  }
  return message;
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
  const inner = unwrapMessage(rawMsg.message);
  if (!inner) return null;
  const type = getContentType(inner);
  const media = inner[type];
  const fileLen = Number(media?.fileLength || 0);
  if (fileLen > MAX_MEDIA_BYTES) return null;

  const buffer = await downloadMediaMessage(
    { key: rawMsg.key, message: inner },
    "buffer",
    {},
    { logger, reuploadRequest: sock.updateMediaMessage }
  );
  return { buffer, type, media };
}

async function forwardSavedMedia(rawMsg, targetJid, label) {
  const downloaded = await safeDownloadMedia(rawMsg);
  if (!downloaded) throw new Error("Media is missing or larger than 8 MB.");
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
  if (!ctx?.quotedMessage) return null;
  return {
    key: {
      remoteJid: ctx.remoteJid || msg.key.remoteJid,
      fromMe: ctx.participant ? normalizeNum(ctx.participant) === normalizeNum(sock?.user?.id) : false,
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
    `• *!session* — resend your Render backup code\n\n` +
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
  const ownerJid = getOwnerJid();

  if (cmdKey === "!vv") {
    const quoted = getQuotedRawMessage(msg);
    if (!quoted || !ownerJid) {
      return sendText(ownerJid || jid, "Reply to a view-once photo or video with *!vv*.", msg);
    }
    try {
      const ok = await forwardSavedMedia(quoted, ownerJid, "👁️ *Saved View-Once Media*");
      if (!ok) await sendText(ownerJid, "No supported photo/video found in that replied message.");
    } catch (err) {
      await sendText(ownerJid, `Could not save view-once: ${err.message}`);
    }
    return true;
  }

  if (cmdKey === "!save") {
    const quoted = getQuotedRawMessage(msg);
    const inner = unwrapMessage(msg.message);
    const target = quoted || (inner?.imageMessage || inner?.videoMessage ? msg : null);
    if (!target || !ownerJid) {
      return sendText(ownerJid || jid, "Reply to a status, photo, or video with *!save*.");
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
    if (!source) return sendText(jid, "Reply to a photo with *!s* to make a sticker.", msg);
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
  const handledMedia = await handleOwnerMediaCommands(jid, text, msg);
  if (handledMedia) return;

  const lower = text.toLowerCase();
  const cmdKey = lower.split(/\s+/)[0];

  if (cmdKey === "!help" || cmdKey === "/help") return sendText(jid, getHelpText(), msg);
  if (cmdKey === "!ping" || cmdKey === "/ping") {
    return sendText(
      jid,
      `*${BOT_NAME}* is online.\nUptime: ${formatUptime(Date.now() - startedAt)}\nBackup saved: ${SESSION_DATA ? "Yes" : "No (send !session)"}`,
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
      dueAt: Date.now() + delay
