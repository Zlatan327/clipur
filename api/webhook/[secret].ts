/**
 * Webhook handler for Telegram updates.
 *
 * Route: POST /api/webhook/[secret]
 *
 * Security model:
 * 1. The [secret] path segment must match WEBHOOK_SECRET — this makes the
 *    URL non-guessable, so only Telegram (which we registered it with) knows it.
 * 2. The X-Telegram-Bot-Api-Secret-Token header must match TELEGRAM_SECRET_TOKEN —
 *    this is Telegram's own verification mechanism.
 * 3. Only POST is accepted; everything else gets 405.
 *
 * The handler is deliberately thin: parse, validate, hand to grammY, return 200.
 * grammY handles the actual reply via Telegram API calls.
 */

import type { VercelRequest, VercelResponse } from '../../src/vercel-types.js';
import { getBot } from '../../src/bot.js';
import { getConfig } from '../../src/config.js';
import { logger } from '../../src/logger.js';
import crypto from 'crypto';

/** Generate a request ID for correlation. */
function generateRequestId(): string {
  return crypto.randomBytes(8).toString('hex');
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const requestId = generateRequestId();
  const startTime = Date.now();

  // ── Method check ────────────────────────────────────────────────
  if (req.method !== 'POST') {
    logger.warn('Non-POST request rejected', { requestId, method: req.method });
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  // ── Path secret check ──────────────────────────────────────────
  const config = getConfig();
  const pathSecret = req.query['secret'];

  if (typeof pathSecret !== 'string' || pathSecret !== config.webhookSecret) {
    logger.warn('Invalid webhook path secret', { requestId });
    // Return 404 to not reveal the endpoint exists.
    res.status(404).json({ error: 'Not found' });
    return;
  }

  // ── Telegram secret token header check ─────────────────────────
  const headerToken = req.headers['x-telegram-bot-api-secret-token'];

  if (typeof headerToken !== 'string') {
    logger.warn('Missing Telegram secret token header', { requestId });
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  // Constant-time comparison to prevent timing attacks.
  const expected = Buffer.from(config.telegramSecretToken, 'utf8');
  const received = Buffer.from(headerToken, 'utf8');

  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    logger.warn('Invalid Telegram secret token', { requestId });
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  // ── Hand off to grammY ─────────────────────────────────────────
  try {
    const bot = await getBot();

    const update = req.body as unknown;

    if (!update || typeof update !== 'object') {
      logger.warn('Empty or invalid request body', { requestId });
      res.status(400).json({ error: 'Bad request' });
      return;
    }

    // Extract basic info for logging (never log message content).
    const updateObj = update as Record<string, unknown>;
    const updateId = updateObj['update_id'];
    const updateType = updateObj['message']
      ? 'message'
      : updateObj['callback_query']
        ? 'callback_query'
        : updateObj['edited_message']
          ? 'edited_message'
          : 'other';

    logger.info('Processing Telegram update', {
      requestId,
      updateId: typeof updateId === 'number' ? updateId : undefined,
      updateType,
    });

    await bot.handleUpdate(update as Parameters<typeof bot.handleUpdate>[0]);

    const duration = Date.now() - startTime;
    logger.info('Update processed successfully', {
      requestId,
      durationMs: duration,
      updateType,
    });

    res.status(200).json({ ok: true });
  } catch (error) {
    const duration = Date.now() - startTime;
    const message = error instanceof Error ? error.message : 'Unknown error';

    logger.error('Failed to process update', {
      requestId,
      durationMs: duration,
      error: message,
    });

    // Always return 200 to Telegram to prevent retry storms.
    res.status(200).json({ ok: true });
  }
}
