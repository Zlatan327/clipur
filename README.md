# Clipur 🎬

> A production-grade Telegram bot hosted on Vercel Serverless that clips Twitch livestreams and VODs, converts them into MP4 containers in-memory, and delivers native video messages directly into Telegram.

[![Live on Telegram](https://img.shields.io/badge/Telegram-@clipur__bot-blue?logo=telegram)](https://t.me/clipur_bot)
[![Vercel Deployment](https://img.shields.io/badge/Vercel-Deployed-black?logo=vercel)](https://clipur-omega.vercel.app)
[![Tests Passing](https://img.shields.io/badge/Vitest-34%20passed-brightgreen?logo=vitest)](https://github.com/Zlatan327/clipur)
[![TypeScript Strict](https://img.shields.io/badge/TypeScript-Strict-blue?logo=typescript)](https://www.typescriptlang.org)

---

## ✨ Features

- **Direct Twitch Clip Downloading**: Resolves official signed CloudFront stream URLs directly via Twitch GraphQL.
- **Twitch VOD Slicing**: Slices multi-hour Twitch VODs by downloading only the exact HLS `.ts` chunks corresponding to your requested timestamp window (e.g. `from 0:30 for 15s`).
- **Pure-JS In-Memory Transmuxing**: Uses `mux.js` to remux MPEG-TS chunks into standard MP4 containers in-memory with sub-second latency — zero Python or external binary dependencies.
- **Native Telegram Video Delivery**: Delivers videos directly via `bot.api.sendVideo()` with streaming enabled so you can watch, scrub, and save clips right in Telegram.
- **Smart Fallback**: Automatically provides high-speed Vercel Blob CDN download links for files $> 45\text{ MB}$.
- **Interactive Inline Buttons**: Action buttons (`⬇️ Download MP4`, `📺 Source on Twitch`) attached directly to video deliveries.
- **Dual-Layer Security Gates**: Webhook URL path secret + timing-safe `x-telegram-bot-api-secret-token` header validation to reject spoofed requests.
- **SSRF Protection & Rate Limiting**: Domain allowlist restricted strictly to official Twitch endpoints; 5 requests/min sliding-window rate limiter per user.
- **Automated Lifecycle Cleanup**: Scheduled daily cron (`0 3 * * *`) that prunes temporary blobs older than 24 hours from Vercel Blob storage.

---

## 🏗️ Architecture

```
Telegram Cloud  ──HTTPS Webhook──>  Vercel Serverless (/api/webhook/[SECRET])
                                            │
                                  waitUntil() Background Task
                                            │
                    ┌───────────────────────┴───────────────────────┐
                    ▼                                               ▼
          Twitch Clips (GQL)                              Twitch VODs (HLS)
          Signed MP4 Stream                         Target .ts Segment Chunks
                    │                                               │
                    │                                      mux.js Transmuxer
                    │                                               │
                    └───────────────────────┬───────────────────────┘
                                            ▼
                                  MP4 Container Verify
                                            │
                                  Vercel Blob Storage
                                            │
                                  bot.api.sendVideo()
                                            │
                                            ▼
                                  User on Telegram App
```

---

## 🚀 Quick Start

### 1. Prerequisites
- Node.js 22+
- A Telegram bot token from [@BotFather](https://t.me/BotFather)
- A [Vercel](https://vercel.com) account

### 2. Clone & Install
```bash
git clone https://github.com/Zlatan327/clipur.git
cd clipur
npm install
```

### 3. Configure Environment Variables
Copy `.env.example` to `.env.local` and populate the values:
```bash
cp .env.example .env.local
```

Generate random 32-byte hex secrets:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

| Variable | Description |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Token provided by @BotFather |
| `WEBHOOK_SECRET` | 64-char random hex string used in the webhook URL path |
| `TELEGRAM_SECRET_TOKEN` | Secret string verified in incoming Telegram request headers |
| `BASE_URL` | Deployment base URL (e.g. `https://clipur-omega.vercel.app`) |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob read-write access token |
| `CRON_SECRET` | *(Optional)* Secret for authorizing `/api/cron/cleanup` |
| `GEMINI_API_KEY` | *(Optional)* Google Gemini API key for natural language parsing fallback |

### 4. Run Tests & Typechecks
```bash
npm run typecheck    # TypeScript strict check (tsc --noEmit)
npm test             # Run 34 unit tests via Vitest
npm run format       # Prettier code formatting
```

### 5. Deploy & Register Webhook
```bash
# Deploy to Vercel Production
npx vercel --prod

# Register Webhook with Telegram
npx tsx scripts/set-webhook.ts
```

---

## 💬 Usage Examples

In your chat with [@clipur_bot](https://t.me/clipur_bot):

- **Bare Twitch Clip:**
  ```text
  https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk
  ```
- **VOD with Start Time & Duration:**
  ```text
  https://www.twitch.tv/videos/2932584079 0:30 15s
  ```
- **Twitch Mobile Link:**
  ```text
  twitch.tv/kaicenat/v/2932305259 30s
  ```
- **Natural Language Parsing:**
  ```text
  Clip from 1:20 for 10s in 720p https://www.twitch.tv/videos/2932584079
  ```
- **Check Status of Any Job:**
  ```text
  /status <jobId>
  ```

---

## 📖 Production Operations Runbook

For operational guidelines, token rotation procedures, log inspection, and troubleshooting, read the [Operations Runbook](docs/runbook.md).

---

## 📄 License

MIT © [Zlatan327](https://github.com/Zlatan327)
