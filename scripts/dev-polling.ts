/**
 * Local development runner using long polling.
 *
 * This bypasses the webhook entirely and uses grammY's built-in polling
 * to test bot logic without needing a public URL or tunnel.
 *
 * Usage: npx tsx scripts/dev-polling.ts
 *
 * NOT for production — production uses the webhook handler.
 */

import 'dotenv/config';

// Only need the token for polling — override config to not require BASE_URL/WEBHOOK_SECRET.
process.env['WEBHOOK_SECRET'] = process.env['WEBHOOK_SECRET'] || 'dev-placeholder';
process.env['TELEGRAM_SECRET_TOKEN'] = process.env['TELEGRAM_SECRET_TOKEN'] || 'dev-placeholder';
process.env['BASE_URL'] = process.env['BASE_URL'] || 'http://localhost:3000';

import { getBot } from '../src/bot.js';

async function main(): Promise<void> {
  const bot = await getBot();

  // Delete any existing webhook so polling works.
  await bot.api.deleteWebhook({ drop_pending_updates: true });
  process.stdout.write('🔄 Webhook deleted. Starting long polling...\n');
  process.stdout.write('💡 Send /start or any message to the bot in Telegram.\n');
  process.stdout.write('   Press Ctrl+C to stop.\n\n');

  bot.start({
    onStart: () => {
      process.stdout.write('✅ Bot is running in polling mode.\n');
    },
  });
}

main().catch((err) => {
  process.stderr.write(`❌ Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
