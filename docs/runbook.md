# Clipur — Production Operations & Architecture Runbook

## 1. System Architecture Overview

Clipur is a production-grade Telegram bot hosted on Vercel Serverless that clips Twitch streams and VODs, converts them into MP4 containers, uploads them to Vercel Blob storage, and delivers native video messages directly into Telegram.

```
┌─────────────────┐       HTTPS Webhook Update        ┌───────────────────────────────────┐
│                 │ ────────────────────────────────> │ Vercel Serverless Function        │
│ Telegram Cloud  │   (Validated: Path + Secret)      │ /api/webhook/[WEBHOOK_SECRET]     │
│                 │ <──────────────────────────────── │ Returns 200 OK (< 500ms)          │
└─────────────────┘       Instant Job Confirmation    └───────────────────────────────────┘
         ▲                                                              │
         │                                               Offloads via waitUntil()
         │ Native sendVideo() or Link Card                              ▼
┌─────────────────┐                                   ┌───────────────────────────────────┐
│ User on         │                                   │ Background Processor              │
│ Telegram App    │                                   │ (src/processor.ts)                │
└─────────────────┘                                   └───────────────────────────────────┘
         ▲                                                              │
         │ CDN Download URL                                             ├─────────────────────────────┐
         │                                                              ▼                             ▼
┌─────────────────────────────────┐                   ┌───────────────────┐         ┌───────────────────┐
│ Vercel Blob CDN                 │ <──────────────── │ Twitch Clip GQL   │         │ Twitch VOD HLS    │
│ (https://...public.blob...mp4)  │   Verified MP4    │ Signed Stream CDN │         │ Segment Slicer    │
└─────────────────────────────────┘                   └───────────────────┘         └───────────────────┘
                                                                                              │
                                                                                     Pure-JS mux.js
                                                                                     Transmuxer (TS -> MP4)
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

1. **Dual-Layer Gate**:
   - **Path Secret**: Incoming requests must hit the exact `/api/webhook/[WEBHOOK_SECRET]` path. Non-matching paths immediately return `404 Not Found`.
   - **Origin Secret Token**: Requests must present the `x-telegram-bot-api-secret-token` header. Tested using `crypto.timingSafeEqual` to prevent timing attacks. Non-matching tokens immediately return `403 Forbidden`.
   - **Method Enforcement**: Any non-`POST` request returns `405 Method Not Allowed`.
2. **SSRF & Domain Whitelist**:
   - `validateTwitchUrl()` strictly enforces domains: `clips.twitch.tv`, `twitch.tv`, `www.twitch.tv`, `m.twitch.tv`. Non-Twitch hosts are rejected prior to any network call.
3. **Subshell-Free Execution**:
   - Zero subprocesses or shell calls (`child_process.exec`). All video parsing and transmuxing operates in pure Node.js memory buffers.
4. **Rate Limiting**:
   - Sliding-window rate limiter (5 requests per minute per Telegram user ID). Prevents spam and abuse.

---

## 4. Video Ingestion & Processing

### A. Twitch Clips
- Extracted slug is queried against Twitch GraphQL endpoint (`https://gql.twitch.tv/gql`) with Web Client-Id `kimne78kx3ncx6brgo4mv6wki5h1ko`.
- Resolves official signed CloudFront playback URL with signature and access token.
- High-speed streaming directly into buffer.
- Verified: magic bytes must contain `ftyp` box at offset 4..8.
- Uploaded to Vercel Blob under `clips/${jobId}.mp4`.

### B. Twitch VODs & Trimming
- Numeric VOD ID is resolved from standard (`/videos/<id>`), mobile (`/<channel>/v/<id>`), or short (`/v/<id>`) URLs.
- Queries Twitch GQL for `videoPlaybackAccessToken`.
- Queries Usher API (`https://usher.ttvnw.net/vod/<id>.m3u8`) to retrieve master playlist.
- Evaluates quality preference (`best`, `720p`, `480p`, `360p`) and fetches the variant playlist.
- Evaluates time window: parses `#EXTINF` segment headers to select **only** the exact `.ts` chunks intersecting `[start, start + duration]`.
- Concurrently fetches the 2–4 target `.ts` chunks in parallel (max 10 chunks to guarantee memory safety $\le 30\text{ MB}$).
- Transmuxes MPEG-TS packets into MP4 in-memory using `mux.js`.
- Verified: magic bytes check and size threshold ($\le 48\text{ MB}$).

---

## 5. Telegram Delivery & UX

- **$\le 45\text{ MB}$**: Bot delivers a native Telegram video message (`bot.api.sendVideo()`) with `supports_streaming: true`. Users can play inline, scrub, and save directly to their devices.
- **$> 45\text{ MB}$**: Bot delivers a formatted HTML message with high-speed direct download link from Vercel Blob CDN.
- **Inline Action Buttons**: Every completed job features interactive buttons:
  - `⬇️ Download MP4`: Direct CDN link to file.
  - `📺 Source on Twitch`: Link back to streamer's original clip or VOD.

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
In your Vercel Dashboard or CLI:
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

To view real-time production logs and diagnose user requests:

```bash
# Stream latest live production logs
npx vercel logs clipur-omega.vercel.app

# Fetch the last 50 log entries
npx vercel logs clipur-omega.vercel.app -n 50
```

Search for the user's `jobId` or `userId` in the structured JSON logs to trace the full lifecycle:
1. `Received text message`
2. `Processing Telegram update`
3. `Job created successfully`
4. `Resolving Twitch clip/VOD stream`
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
   - If `last_error_message` mentions `Wrong response from webhook: 403 Forbidden`: Check that `TELEGRAM_SECRET_TOKEN` in Vercel matches the token registered with Telegram.
   - If `last_error_message` mentions `404 Not Found`: Check that `WEBHOOK_SECRET` in Vercel matches the URL path registered with Telegram.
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
