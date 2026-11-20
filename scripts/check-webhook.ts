/**
 * Check current webhook status.
 *
 * Usage: npx tsx scripts/check-webhook.ts
 */

import 'dotenv/config';
import { getConfig } from '../src/config.js';

async function main(): Promise<void> {
  const config = getConfig();

  const apiUrl = `https://api.telegram.org/bot${config.botToken}/getWebhookInfo`;
  const response = await fetch(apiUrl);
  const result = await response.json();

  if (result.ok) {
    const info = result.result;
    // Redact the secret from the URL in output.
    const displayUrl =
      typeof info.url === 'string'
        ? info.url.replace(config.webhookSecret, '[REDACTED]')
        : '(not set)';

    process.stdout.write(`Webhook info:\n`);
    process.stdout.write(`  URL: ${displayUrl}\n`);
    process.stdout.write(`  Has custom certificate: ${info.has_custom_certificate}\n`);
    process.stdout.write(`  Pending update count: ${info.pending_update_count}\n`);
    process.stdout.write(`  Last error date: ${info.last_error_date || 'none'}\n`);
    process.stdout.write(`  Last error message: ${info.last_error_message || 'none'}\n`);
    process.stdout.write(`  Max connections: ${info.max_connections || 'default'}\n`);
    process.stdout.write(`  Allowed updates: ${JSON.stringify(info.allowed_updates) || 'all'}\n`);
  } else {
    process.stderr.write(`❌ Failed: ${JSON.stringify(result)}\n`);
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`❌ Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
