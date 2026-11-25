# Clipur v2 — Production Operations & Architecture Runbook

## 1. System Architecture Overview

Clipur is a multi-platform Telegram video clipping bot hosted on Vercel Serverless that captures clips, VOD segments, batches, highlight moments, and live stream windows from **Twitch**, **Kick**, and **YouTube (Beta)**, packages them into verified MP4 containers in-memory, uploads them to Vercel Blob storage, and delivers playable videos or CDN links into Telegram.

```
┌─────────────────┐       HTTPS Webhook Update        ┌───────────────────────────────────┐
│                 │ ────────────────────────────────> │ Vercel Serverless Function        │
│ Telegram Cloud  │   (Validated: Path + Secret)      │ /api/webhook/[WEBHOOK_SECRET]     │
│                 │ <──────────────────────────────── │ Returns 200 OK (< 500ms)          │
└─────────────────┘       Instant Confirmation        └───────────────────────────────────┘
         ▲                                                              │
         │                                               Offloads via waitUntil()
         │ Native sendVideo() (<=20MB) / Link (>20MB)                   ▼
┌─────────────────┐                                   ┌───────────────────────────────────┐
│ User on         │                                   │ Background Processors             │
│ Telegram App    │                                   │ src/processor.ts                  │
└─────────────────┘                                   │ src/batchProcessor.ts             │
         ▲                                            └───────────────────────────────────┘
         │                                                              │
         │                    ┌───────────────────┬─────────────────────┼────────────────────┐
         │                    ▼                   ▼                     ▼                    ▼
         │           ┌─────────────────┐ ┌─────────────────┐   ┌─────────────────┐  ┌─────────────────┐
         │           │ Twitch Clips/VOD│ │ Kick Clips/VOD  │   │ YouTube (Beta)  │  │ Live Stream     │
         │           │ GQL + Usher HLS │ │ yt-dlp + M3U8   │   │ yt-dlp Android  │  │ Sliding HLS     │
         │           └─────────────────┘ └─────────────────┘   └─────────────────┘  └─────────────────┘
         │                    │                   │                     │                    │
         │                    └─────────┬─────────┘                     │                    │
         │                              ▼                               │                    │
         │                   Pure-JS mux.js Transmuxer (TS -> MP4) ◄────┴────────────────────┘
         │                              │
         │                              ▼
┌─────────────────────────────────┐     │ MP4 Container Verify (ftyp + <=48MB)
│ Vercel Blob CDN                 │ ◄───┘
│ (https://...public.blob...mp4)  │
└─────────────────────────────────┘
```

---

## 2. Production Topology & Endpoints

| Resource | Value | Notes |
|---|---|---|
| **Production Domain** | `https://clipur-omega.vercel.app` | Global edge routing via Vercel |
| **Telegram Bot Handle** | `@clipur_bot` (`https://t.me/clipur_bot`) | Bot ID: `9036638090` |
| **Webhook Endpoint** | `/api/webhook/[WEBHOOK_SECRET]` | Protected by 64-character random hex token |
| **Cleanup Cron** | `/api/cron/cleanup` | Scheduled daily at `0 3 * * *` (3 AM UTC) |
| **Blob Storage Store** | `clipur-blob` (`store_fegwVlEzbyGGN2e9`) | Public CDN read access |
| **GitHub Repository** | `https://github.com/Zlatan327/clipur` | Branch: `master` |

---

## 3. Security Model

1. **Dual-Layer Webhook Gate** (`api/webhook/[secret].ts`):
   - **Path Secret**: Incoming requests must match `/api/webhook/[WEBHOOK_SECRET]`. Non-matching paths return `404 Not Found`.
   - **Origin Secret Token**: Requests must present `x-telegram-bot-api-secret-token`, checked using `crypto.timingSafeEqual`. Non-matching tokens return `403 Forbidden`.
   - **Method Enforcement**: Non-`POST` requests return `405 Method Not Allowed` (with `GET` returning a JSON health check).
2. **SSRF & Multi-Platform Domain Allowlist** (`src/schema.ts`):
   - `validateMediaUrl()` enforces strict allowlists for Twitch (`clips.twitch.tv`, `twitch.tv`, `www.twitch.tv`, `m.twitch.tv`), Kick (`kick.com`, `www.kick.com`), and YouTube (`youtube.com`, `www.youtube.com`, `m.youtube.com`, `youtu.be`).
   - Non-HTTP(S) schemes, lookalike domains (`clips.twitch.tv.attacker.com`), and reserved navigation paths (`/directory`, `/categories`, `/settings`) are rejected prior to network calls.
3. **Subprocess Isolation & Error Sanitization** (`src/downloader.ts`):
   - Twitch Clip & VOD paths run 100% subshell-free in pure Node.js (`fetch` + `mux.js`).
   - Kick, YouTube, and Live stream manifest resolvers invoke the bundled `yt-dlp` binary directly via `execFile` (never `exec` / shell interpolation) after URL validation.
   - `sanitizeDownloaderError()` strips `Command failed:` headers, filesystem paths, and Node stack traces before forwarding friendly error reasons to Telegram.
4. **Rate Limiting & Batch Concurrency Gates** (`src/storage.ts`, `src/batch.ts`):
   - Sliding-window rate limiter: **5 requests/min** per Telegram user ID.
   - Batch guardrails: max **5 parts**, **5s–60s** per part, **180s** total duration, and single active batch per user (`canUserStartBatch()`).

---

## 4. Video Ingestion & Processing

### A. Twitch Clips & VODs
- **Clips**: Resolves signed CloudFront playback MP4 via Twitch GraphQL (`kimne78kx3ncx6brgo4mv6wki5h1ko`), validates `ftyp` magic bytes, uploads to Blob.
- **VODs**: Fetches `videoPlaybackAccessToken` via GQL, retrieves master & variant playlists from `usher.ttvnw.net`, downloads only `.ts` segments overlapping `[start, start + duration]` (capped at 10 segments), transmuxes to MP4 via `mux.js`, and verifies container integrity.

### B. Kick Clips & VODs
- Resolves M3U8 manifest URL via `yt-dlp -j --no-warnings <url>`.
- Parses `#EXTINF` segment durations and optional `#EXT-X-BYTERANGE` byte ranges.
- Fetches target chunks in parallel, transmuxes MPEG-TS to MP4 via `mux.js`, validates `ftyp` header, and uploads to Blob.

### C. YouTube Videos, Shorts & Clips (Beta)
- Resolves progressive MP4 stream via `yt-dlp` using `--js-runtimes node` and Android/iOS player client extraction (`18/best[ext=mp4]/best`).
- Maps datacenter IP bot challenges (`429` / `Sign in to confirm`) and unavailable/private videos cleanly via `sanitizeDownloaderError()`.

### D. Ongoing Live Stream Clipping (Best-Effort)
- Supports live channel links (`https://twitch.tv/<channel>`, `https://kick.com/<channel>`) for trailing captures between **5s and 45s** (default **30s**).
- Uses `yt-dlp -g -f` capped at the requested quality (defaulting to `best[height<=720]/best`) to retrieve the active sliding `.m3u8` window, slices the most recent segments from the bottom of the playlist (up to 15 segments), and transmuxes in-memory via `mux.js`.
- Batch splitting and highlight scanning are explicitly blocked on live URLs at parse time.

### E. Batch & Series Processing (`src/batch.ts`, `src/batchProcessor.ts`)
- Parses sequential splits (`3 parts 15s`, `every 15s for 3 parts`) and explicit comma-separated ranges (`0:10-0:25, 0:40-0:55`), prioritizing explicit ranges when combined.
- Executes each part sequentially in background (`waitUntil`), persists progress per part, delivers ordered Telegram clips, and sends a final summary card.

### F. Electrifying-Moment / Highlight Detection (`src/highlights.ts`)
- Fetches Twitch VOD chat comments via GQL and evaluates 10-second windows using message velocity + word-boundary hype keyword matching (`POG`, `POGGERS`, `KEKW`, `CLIP IT`, `W`, `L`, etc.) weighted by volume confidence.
- Fuses chat velocity spikes with audio energy buckets (`fuseAndRankCandidates`), deduplicates peaks within 30 seconds, and renders interactive Telegram inline buttons (`hl_clip:<id>:<index>`, `hl_clip_all:<id>`).

---

## 5. Telegram Delivery & UX

- **$\le 20\text{ MB}$ (`TELEGRAM_URL_LIMIT_BYTES`)**: Bot delivers a native in-chat playable Telegram video (`bot.api.sendVideo()`) with `supports_streaming: true` (matching Telegram Bot API's 20 MB URL-fetch limit).
- **$> 20\text{ MB}$ (up to $48\text{ MB}$ hard container ceiling)**: Bot delivers a formatted HTML card with a high-speed Vercel Blob CDN link and a tip suggesting shorter durations or `480p` for inline playback.
- **Inline Action Buttons**: Every completed clip includes `⬇️ Download MP4` and `📺 Source on <Platform>` buttons.

---

## 6. Operational Runbook & Incident Playbooks

### Playbook A: Rotating Secrets & Tokens

If a secret is ever exposed or needs periodic rotation:

#### 1. Generate New Secrets
```bash
node -e "console.log('WEBHOOK_SECRET=' + require('crypto').randomBytes(32).toString('hex'))"
node -e "console.log('TELEGRAM_SECRET_TOKEN=' + require('crypto').randomBytes(32).toString('hex'))"
```

#### 2. Update Vercel Environment Variables
```bash
npx vercel env add WEBHOOK_SECRET production
npx vercel env add TELEGRAM_SECRET_TOKEN production
```

#### 3. Re-register the Webhook with Telegram
```bash
npx tsx scripts/set-webhook.ts
```

#### 4. Verify Live Webhook Status
```bash
node -e "require('dotenv').config({ path: '.env.local' }); fetch('https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN + '/getWebhookInfo').then(r => r.json()).then(console.log);"
```

---

### Playbook B: Inspecting Live Production Logs

```bash
# Stream latest live production logs
npx vercel logs clipur-omega.vercel.app

# Fetch the last 50 log entries
npx vercel logs clipur-omega.vercel.app -n 50
```

Search for the user's `jobId`, `batchJobId`, or `userId` in structured JSON logs to trace the full lifecycle:
1. `Received text message`
2. `Processing Telegram update`
3. `Job created successfully` / `Batch job created successfully`
4. `Resolving Twitch clip/VOD stream` / `Resolving Kick media stream` / `Resolving live stream HLS manifest`
5. `Uploading verified clip to Vercel Blob`
6. `Delivered native Telegram video`

---

### Playbook C: Telegram Webhook Fails to Deliver Messages

**Symptom**: User sends a message, but no confirmation message appears.

1. **Check Webhook Info**:
   ```bash
   node -e "require('dotenv').config({ path: '.env.local' }); fetch('https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN + '/getWebhookInfo').then(r => r.json()).then(console.log);"
   ```
2. **Review `last_error_message` and `pending_update_count`**:
   - `403 Forbidden`: Ensure `TELEGRAM_SECRET_TOKEN` in Vercel matches the token registered with Telegram.
   - `404 Not Found`: Ensure `WEBHOOK_SECRET` in Vercel matches the URL path registered with Telegram.
3. **Force Refresh Webhook**:
   ```bash
   npx tsx scripts/set-webhook.ts
   ```

---

### Playbook D: Manual Storage Purge

To manually trigger the Blob cleanup function outside the scheduled 3:00 AM UTC cron:

```bash
curl -X GET "https://clipur-omega.vercel.app/api/cron/cleanup" \
  -H "Authorization: Bearer <YOUR_CRON_SECRET>"
```
