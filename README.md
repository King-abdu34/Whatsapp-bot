# KingBot — WhatsApp AI Bot (Pairing Code / Baileys)

Personal WhatsApp AI chatbot powered by **Baileys** (Linked Devices 8-character pairing code) and **Gemini AI** (`gemini-3.5-flash-lite`).

## Files
- `Dockerfile` & `heroku.yml` — Docker container deploy (Render, Railway, Heroku, Koyeb, etc.)
- `app.json` — environment variables & app metadata
- `index.js` — Baileys bot + mobile-friendly web page to request your pairing code
- `package.json` — Node.js 20+ dependencies

## Setup (Phone-Friendly)
1. Upload these files to your GitHub repo (`King-abdu34/WhatsAppBot`).
2. Deploy the repo as a **Docker Web Service** on Render / Railway / Koyeb.
3. Add Environment Variables:
   - `GEMINI_API_KEY` (required — from Google AI Studio)
   - `BOT_NAME` (optional, default `KingBot`)
   - `AUTO_REPLY` (`commands` by default, or `all`)
   - `OWNER_NUMBER` (optional, digits only with country code e.g. `254712345678`)
4. Open your deployed app URL in Chrome, enter your WhatsApp number, and tap **Get Pairing Code**.
5. On WhatsApp: **⋮ → Linked devices → Link a device → Link with phone number instead** and type the 8-character code.

## Commands
- `!help` — show commands
- `!ping` — check if online
- `!ai <question>` — ask Gemini anything
- `!study <topic>` — exam-ready explanation
- `!quiz <topic>` — 3 practice questions + answers
- `!summarize <notes>` — bullet summary

> Tip: In your own **Message Yourself** chat, you can type normally without `!ai`.

## Notes
- **Unofficial library:** Baileys uses Linked Devices (not Meta's official Cloud API). Testing on a secondary number is safer than your main number.
- **Free hosts:** Most free Docker hosts reset local disk (`auth_info/`) on restart/redeploy, so you may need to enter a new pairing code after a redeploy.
