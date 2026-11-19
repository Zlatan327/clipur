# Clipur

Telegram bot that clips Twitch videos, deployed on Vercel.

## Setup

1. Copy `.env.example` to `.env` and fill in your values
2. `npm install`
3. Deploy to Vercel or run `vercel dev` locally
4. Set the webhook: `npm run set-webhook`

## Environment Variables

| Variable | Description |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather |
| `WEBHOOK_SECRET` | Random hex string used as the webhook URL path |
| `TELEGRAM_SECRET_TOKEN` | Secret sent in Telegram's header to verify requests |
| `BASE_URL` | Deployment base URL (e.g. `https://clipur.vercel.app`) |

Generate secrets:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Development

```bash
npm run typecheck    # Type-check without emitting
npm run lint         # ESLint
npm run format       # Prettier (write)
npm run format:check # Prettier (check only)
```

## Architecture

- `api/webhook/[secret].ts` — Vercel serverless function, Telegram webhook entry point
- `src/bot.ts` — grammY bot instance and handlers
- `src/config.ts` — Environment variable validation
- `src/logger.ts` — Structured JSON logging
- `scripts/` — Utility scripts (webhook registration, etc.)
