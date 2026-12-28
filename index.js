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
} = require("@whiskeysockets/baileys");

const PORT = Number(process.env.PORT) || 3000;
const BOT_NAME = process.env.BOT_NAME || "KingBot";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const OWNER_NUMBER = (process.env.OWNER_NUMBER || "").replace(/\D/g, "");
const AUTH_DIR = path.join(__dirname, "auth_info");
const DATA_FILE = path.join(__dirname, "data.json");

const logger = pino({ level: "silent" });
const botSentIds = new Set();
const awayCooldowns = new Map();
const startedAt = Date.now();
const AWAY_COOLDOWN_MS = 30 * 60 * 1000;

let sock = null;
let connectionStatus = "initializing";
let lastPairingCode = "";
let linkedNumber = "";
let lastError = "";
let isConnecting = false;

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      return {
        notes: Array.isArray(parsed.notes) ? parsed.notes : [],
        commands: parsed.commands && typeof parsed.commands === "object" ? parsed.commands : {},
        away: {
          enabled: Boolean(parsed.away?.enabled),
          message:
            parsed.away?.message ||
            "I'm currently away from WhatsApp. I'll reply as soon as I'm back.",
        },
      };
    }
  } catch (err) {
    console.error("Failed to load data.json:", err.message);
  }
  return {
    notes: [],
    commands: {},
    away: {
      enabled: false,
      message: "I'm currently away from WhatsApp. I'll reply as soon as I'm back.",
    },
  };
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
  const totalSec = Math.floor(ms / 1000);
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

function trackSentId(id) {
  if (!id) return;
  botSentIds.add(id);
  if (botSentIds.size > 300) {
    const first = botSentIds.values().next().value;
    botSentIds.delete(first);
  }
}

function normalizeNum(jid) {
  return String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
}

async function askGemini(prompt) {
  if (!GEMINI_API_KEY) {
    return "GEMINI_API_KEY is not set on the server yet.";
  }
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
  if (!res.ok) {
    throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
  }
  return (
    data.candidates?.[0]?.content?.parts?.[0]?.text ||
    "Sorry, I couldn't generate a reply right now."
  );
}

function getMessageText(msg) {
  const m = msg.message;
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ""
  ).trim();
}

function getHelpText() {
  return (
    `*${BOT_NAME} — Private Commands (Owner Only)*\n\n` +
    `*System*\n` +
    `• *!ping* — check if bot is online\n` +
    `• *!uptime* — see how long bot has been running\n\n` +
    `*Private Notes*\n` +
    `• *!note <text>* — save a note\n` +
    `• *!notes* — view saved notes\n` +
    `• *!delnote <number>* — delete one note\n` +
    `• *!clearnotes* — delete all notes\n\n` +
    `*Custom Commands*\n` +
    `• *!cmd !trigger = reply text* — create a command\n` +
    `• *!cmds* — list your custom commands\n` +
    `• *!delcmd !trigger* — delete a custom command\n\n` +
    `*Automation*\n` +
    `• *!away on <message>* — auto-reply to 1:1 DMs\n` +
    `• *!away off* — turn off away mode\n` +
    `• *!away* — check away status\n\n` +
    `*AI & Study*\n` +
    `• *!ai <question>* — ask Gemini\n` +
    `• *!study <topic>* — exam-ready explanation\n` +
    `• *!quiz <topic>* — 3 practice questions + answers\n` +
    `• *!summarize <notes>* — bullet summary\n\n` +
    `_Only your "Message Yourself" chat can run commands._`
  );
}

function buildPromptFromCommand(text) {
  const lower = text.toLowerCase();
  if (lower.startsWith("!ai ") || lower.startsWith("/ai ")) {
    return text.slice(4).trim();
  }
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
  if (!sock) return;
  const sent = await sock.sendMessage(
    jid,
    { text: String(text).slice(0, 4000) },
    quoted ? { quoted } : undefined
  );
  trackSentId(sent?.key?.id);
}

async function handleOwnerMessage(jid, text, msg) {
  const lower = text.toLowerCase();
  const cmdKey = lower.split(/\s+/)[0];

  if (cmdKey === "!help" || cmdKey === "/help") {
    return sendText(jid, getHelpText(), msg);
  }
  if (cmdKey === "!ping" || cmdKey === "/ping") {
    return sendText(jid, `*${BOT_NAME}* is online.\nUptime: ${formatUptime(Date.now() - startedAt)}`, msg);
  }
  if (cmdKey === "!uptime" || cmdKey === "/uptime") {
    return sendText(jid, `Uptime: *${formatUptime(Date.now() - startedAt)}*`, msg);
  }

  // Notes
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

  // Custom Commands
  if (lower.startsWith("!cmd ")) {
    const body = text.slice(5).trim();
    const eqIndex = body.indexOf("=");
    if (eqIndex === -1) {
      return sendText(jid, "Usage: *!cmd !trigger = your reply*", msg);
    }
    const trigger = body.slice(0, eqIndex).trim().toLowerCase();
    const reply = body.slice(eqIndex + 1).trim();
    if (!trigger || !reply) {
      return sendText(jid, "Both a trigger and a reply are required.", msg);
    }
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
    if (!store.commands[trigger]) {
      return sendText(jid, `No custom command found for *${trigger}*.`, msg);
    }
    delete store.commands[trigger];
    saveData();
    return sendText(jid, `Deleted custom command *${trigger}*.`, msg);
  }

  // Away Mode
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

  // Check user-defined custom commands
  if (store.commands[lower]) {
    return sendText(jid, store.commands[lower], msg);
  }
  if (store.commands[cmdKey]) {
    return sendText(jid, store.commands[cmdKey], msg);
  }

  // AI commands
  const cmdPrompt = buildPromptFromCommand(text);
  if (cmdPrompt) {
    const reply = await askGemini(cmdPrompt);
    return sendText(jid, reply, msg);
  }

  // Plain text in Message Yourself chat goes to Gemini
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
      markOnlineOnConnect: false,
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
        console.log(`${BOT_NAME} connected as ${linkedNumber}`);
      } else if (connection === "close") {
        const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        if (shouldReconnect) {
          connectionStatus = "reconnecting";
          console.log(`Connection closed (${statusCode}). Reconnecting...`);
          setTimeout(() => {
            isConnecting = false;
            startBot();
          }, 3000);
          return;
        }

        connectionStatus = "logged_out";
        linkedNumber = "";
        lastPairingCode = "";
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
      if (type !== "notify") return;

      for (const msg of messages) {
        try {
          if (!msg.message || !msg.key.remoteJid) continue;
          const jid = msg.key.remoteJid;
          if (jid === "status@broadcast" || jid.endsWith("@g.us")) continue;
          if (botSentIds.has(msg.key.id)) continue;

          const text = getMessageText(msg);
          if (!text) continue;

          const myNumber = normalizeNum(sock.user?.id);
          const myLid = normalizeNum(sock.user?.lid);
          const remoteNumber = normalizeNum(jid);

          const isSelfChat =
            (Boolean(myNumber) && remoteNumber === myNumber) ||
            (Boolean(myLid) && remoteNumber === myLid);

          // Owner-only: ONLY your Message Yourself chat can run commands
          if (isSelfChat) {
            await handleOwnerMessage(jid, text, msg);
            continue;
          }

          // Optional away auto-reply for incoming 1:1 DMs only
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

    if (!state.creds.registered) {
      connectionStatus = "waiting_to_link";
    }
  } catch (err) {
    lastError = err.message || String(err);
    connectionStatus = "error";
    console.error("Startup error:", lastError);
  } finally {
    isConnecting = false;
  }
}

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.get("/status", (_, res) => {
  res.json({
    bot: BOT_NAME,
    status: connectionStatus,
    linkedNumber,
    pairingCode: lastPairingCode,
    awayMode: store.away.enabled,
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
    if (!sock) {
      return res.status(503).json({ error: "Bot is still starting up. Try again in 5 seconds." });
    }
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
    if (sock) {
      await sock.logout().catch(() => {});
    }
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    lastPairingCode = "";
    linkedNumber = "";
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
