# Clipur v2 🎬

> A production-grade, multi-platform Telegram bot hosted on Vercel Serverless that captures clips, VOD segments, batches, highlight moments, and live stream windows from **Twitch**, **Kick**, and **YouTube (Beta)**, transmuxes them into MP4 containers in-memory, and delivers native playable videos directly into Telegram.

[![Version](https://img.shields.io/badge/Version-2.0.0-purple)](https://github.com/Zlatan327/clipur)
[![Live on Telegram](https://img.shields.io/badge/Telegram-@clipur__bot-blue?logo=telegram)](https://t.me/clipur_bot)
[![Vercel Deployment](https://img.shields.io/badge/Vercel-Deployed-black?logo=vercel)](https://clipur-omega.vercel.app)
[![Tests Passing](https://img.shields.io/badge/Vitest-94%20passed-brightgreen?logo=vitest)](https://github.com/Zlatan327/clipur)
[![TypeScript Strict](https://img.shields.io/badge/TypeScript-Strict-blue?logo=typescript)](https://www.typescriptlang.org)

---

## ✨ Features

### Multi-Platform Video Capture
- **Twitch (Full Support)**:
  - Official Clips via Twitch GraphQL signed CloudFront streams.
  - Multi-hour VOD slicing via Usher HLS playlists and pure-JS `.ts` segment transmuxing.
- **Kick (Full Support)**:
  - Clips and VODs via isolated `yt-dlp` manifest resolution + HLS byte-range/segment slicing and `mux.js` transmuxing.
- **YouTube (Beta Support)**:
  - Public short videos, clips, and Shorts with graceful serverless IP bot-challenge / rate-limit protection.

### Intelligent Clipping & Social Sizing
- **Single & Natural Language Clipping**: Send exact timestamps (`0:30 15s`, `10secs`, `from 1:20 for 30s 480p`) or natural phrasing parsed with deterministic fast-paths and optional Gemini structured fallback.
- **Social-Ready Sizing (`9:16` / `1:1`)**: Request vertical Reels/Shorts/TikTok clips (`"vertical"`, `"for ig reels"`, `"youtube shorts size"`, `"9:16"`) or square posts (`"square"`, `"1:1"`) — automatically centre-cropped via bundled FFmpeg (`ffmpeg-static`).
- **Batch & Series Clipper**: Split a VOD into sequential parts (`3 parts 15s`, `every 15s for 3 parts`) or slice multiple explicit ranges (`0:10-0:25, 0:40-0:55`, `2 parts 0:05-0:15, 0:25-0:35`) delivered in order (up to 5 parts / 180s total).
- **Two-Stage Highlight Detection (Twitch VODs)**:
  - **Stage 1**: Bounded multi-offset GQL chat sampling across the VOD, normalized against that VOD's own baseline rate (rejecting flat chatter, intros, bot commands, and resub spam).
  - **Stage 2**: Strict Gemini re-ranking on only the Top 8–12 shortlist candidates, scoring reaction, clutch skill, crowd energy, comedy, and clip-worthiness with transparent breakdowns (or clean VOD-baseline peaks when no API key is configured; zero fake timestamps).
- **Live Stream Clipping (Best-Effort)**: Clips the trailing 5s–45s (default 30s) directly from ongoing Twitch or Kick live HLS sliding windows (`https://twitch.tv/tarik 30s`, `https://kick.com/xqc last 30s`) with zero background daemons and clean offline detection.

### Delivery, Security & Operations
- **Pure-JS In-Memory Transmuxing**: Uses `mux.js` to remux MPEG-TS chunks into MP4 containers with `ftyp` magic-byte verification.
- **Native Telegram Delivery + Smart Fallback**: Files $\le 20\text{ MB}$ stream inline via `bot.api.sendVideo()`; larger clips (up to $48\text{ MB}$) automatically deliver high-speed Vercel Blob CDN links with inline action buttons (`⬇️ Download MP4`, `📺 Source`).
- **Dual-Layer Security & SSRF Protection**: Webhook path secret + timing-safe `x-telegram-bot-api-secret-token` header check, strict multi-platform domain allowlists, error sanitization, and 5 req/min per-user rate limiting.
- **Automated Lifecycle Cleanup**: Scheduled daily Vercel Cron (`0 3 * * *`) purging blobs older than 24 hours.

---

## 🏗️ Architecture

```
Telegram Cloud  ──HTTPS Webhook──>  Vercel Serverless (/api/webhook/[SECRET])
                                            │
                                  waitUntil() Background Jobs
                                 ┌──────────┴──────────┐
                                 ▼                     ▼
                       Single / Live Clip       Batch / Highlight Series
                       (src/processor.ts)       (src/batchProcessor.ts)
                                 │                     │
           ┌─────────────────────┼──────────┬──────────┴────────────┐
           ▼                     ▼          ▼                       ▼
     Twitch GQL/HLS          Kick HLS   YouTube (Beta)      Live Sliding HLS
     (Clips & VODs)         (M3U8/TS)  (Android/iOS CDN)    (Twitch / Kick)
           │                     │          │                       │
           └──────────┬──────────┘          │                       │
                      ▼                     │                       │
            mux.js Pure-JS Transmuxer ◄─────┴───────────────────────┘
                      │
                      ▼
            MP4 Container Verify (ftyp + <= 48 MB)
                      │
                      ▼
            Vercel Blob Storage (Public CDN)
                      │
          ┌───────────┴───────────┐
          ▼ <= 20 MB              ▼ > 20 MB
  bot.api.sendVideo()      CDN Download Link Card
          │                       │
          └───────────┬───────────┘
                      ▼
            User on Telegram App
```

---

## 🚀 Quick Start

### 1. Prerequisites
- Node.js 20+
- A Telegram bot token from [@BotFather](https://t.me/BotFather)
- A [Vercel](https://vercel.com) account with Blob storage enabled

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
| `GEMINI_API_KEY` | *(Optional)* Google Gemini API key for natural language parsing fallback |
| `ENABLE_HIGHLIGHT_V2` | *(Optional)* Set `"false"` to revert highlight detection to the legacy single-page heuristic (defaults to two-stage v2) |
| `CRON_SECRET` | *(Optional)* Secret for authorizing `/api/cron/cleanup` |

### 4. Run Checks & Tests
```bash
npm run typecheck    # TypeScript strict check (tsc --noEmit)
npm test             # Run 94 unit, cropper & highlight eval tests via Vitest
npm run lint         # ESLint check across src/, api/, scripts/
npm run format:check # Prettier formatting check
```

### 5. Deploy & Register Webhook
```bash
# Deploy to Vercel Production
npx vercel --prod --yes

# Register Webhook with Telegram
npm run set-webhook
```

---

## 💬 Usage Examples

In your chat with [@clipur_bot](https://t.me/clipur_bot):

- **Twitch Clip or VOD:**
  ```text
  https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk
  https://www.twitch.tv/videos/2932584079 0:30 15s
  twitch.tv/kaicenat/v/2932305259 10secs
  ```
- **Kick VOD / Clip:**
  ```text
  https://kick.com/xqc/videos/01a1f59e-bb58-7ee4-a5ad-0a97dc718b1a 10 secs 480p
  ```
- **Batch & Series Splitting:**
  ```text
  https://www.twitch.tv/videos/2932584079 3 parts 15s
  https://www.twitch.tv/videos/2932584079 2 parts 0:05-0:15, 0:25-0:35
  ```
- **Highlight / Hype Mode:**
  ```text
  https://www.twitch.tv/videos/2932584079 highlights
  ```
- **Live Stream Clipping (Twitch & Kick):**
  ```text
  https://twitch.tv/tarik 30s
  https://kick.com/xqc last 30s
  ```
- **Bot Commands:**
  - `/start` — Quick start examples
  - `/capabilities` — Platform & mode support matrix
  - `/status <jobId>` — Inspect progress of a single clip or batch job

---

## 📖 Production Operations Runbook

For operational guidelines, token rotation procedures, log inspection, and incident playbooks, read the [Operations Runbook](docs/runbook.md).

---

## 📄 License

MIT © [Zlatan327](https://github.com/Zlatan327)
