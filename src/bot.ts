/**
 * grammY bot instance — shared across webhook invocations.
 *
 * The bot is configured once at module scope (cold start) and reused
 * on subsequent warm invocations.
 */

import { Bot } from 'grammy';
import { getConfig } from './config.js';
import { logger } from './logger.js';

let _bot: Bot | null = null;
let _initPromise: Promise<void> | null = null;

export async function getBot(): Promise<Bot> {
  if (_bot) {
    if (_initPromise) await _initPromise;
    return _bot;
  }

  const config = getConfig();
  const bot = new Bot(config.botToken);

  // ── /start command ──────────────────────────────────────────────
  bot.command('start', async (ctx) => {
    const userId = ctx.from?.id;
    logger.info('Received /start command', {
      userId,
      updateType: 'command',
      requestId: ctx.update.update_id.toString(),
    });

    await ctx.reply(
      '👋 Welcome to Clipur!\n\n' +
        'Send me a Twitch clip or VOD link with clipping instructions ' +
        'and I will create a clip for you.\n\n' +
        'Example: https://clips.twitch.tv/... from 0:30 for 15 seconds',
    );
  });

  // ── Echo handler for any other text message ─────────────────────
  bot.on('message:text', async (ctx) => {
    const userId = ctx.from?.id;
    const text = ctx.message.text;

    logger.info('Received text message', {
      userId,
      updateType: 'message',
      requestId: ctx.update.update_id.toString(),
      textLength: text.length,
    });

    await ctx.reply(`✅ Received your message (${text.length} chars). Processing is not yet implemented.`);
  });

  // ── Catch-all error handler ─────────────────────────────────────
  bot.catch((err) => {
    logger.error('Unhandled bot error', {
      error: err.message,
      // Never log the full error object — it may contain sensitive context.
    });
  });

  _bot = bot;
  _initPromise = bot.init();
  await _initPromise;

  return _bot;
}
