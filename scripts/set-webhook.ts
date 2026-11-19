/**
 * Register the Telegram webhook with the bot's secret token.
 *
 * Usage: npx tsx scripts/set-webhook.ts
 *
 * Requires TELEGRAM_BOT_TOKEN, WEBHOOK_SECRET, TELEGRAM_SECRET_TOKEN, BASE_URL
 * in a .env file or environment.
 */

import 'dotenv/config';
import { getConfig, getWebhookUrl } from '../src/config.js';

async function main(): Promise<void> {
  const config = getConfig();
  const webhookUrl = getWebhookUrl(config);

  // Using the Telegram Bot API directly to avoid needing the full bot instance.
  const apiUrl = `https://api.telegram.org/bot${config.botToken}/setWebhook`;

  const response = await fetch(apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: webhookUrl,
      secret_token: config.telegramSecretToken,
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: true,
    }),
  });

  const result = await response.json();

  if (result.ok) {
    // Log the URL with the secret redacted.
    const redactedUrl = webhookUrl.replace(config.webhookSecret, '[REDACTED]');
    process.stdout.write(`✅ Webhook set successfully: ${redactedUrl}\n`);
    process.stdout.write(`   Allowed updates: message, callback_query\n`);
    process.stdout.write(`   Secret token: configured\n`);
  } else {
    process.stderr.write(`❌ Failed to set webhook: ${JSON.stringify(result)}\n`);
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`❌ Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
