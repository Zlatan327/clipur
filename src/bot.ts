/**
 * grammY bot instance — shared across webhook invocations.
 *
 * Implements Phase 1 Message Parsing, Rate Limiting, and Job Storage.
 */

import { Bot } from 'grammy';
import crypto from 'crypto';
import { waitUntil } from '@vercel/functions';
import { getConfig } from './config.js';
import { logger } from './logger.js';
import { parseMessage } from './parser.js';
import { getJobStore } from './storage.js';
import { ClipJob } from './schema.js';
import { processClipJob } from './processor.js';

let _bot: Bot | null = null;
let _initPromise: Promise<void> | null = null;

function formatTimestamp(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);

  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export async function getBot(): Promise<Bot> {
  if (_bot) {
    if (_initPromise) await _initPromise;
    return _bot;
  }

  const config = getConfig();
  const bot = new Bot(config.botToken);
  const store = getJobStore();

  // ── /start command ──────────────────────────────────────────────
  bot.command('start', async (ctx) => {
    const userId = ctx.from?.id;
    logger.info('Received /start command', {
      userId,
      updateType: 'command',
      requestId: ctx.update.update_id.toString(),
    });

    await ctx.reply(
      '👋 *Welcome to Clipur!*\n\n' +
        'Send me any Twitch clip or VOD link with your clipping requirements.\n\n' +
        '*Examples:*\n' +
        '• `https://clips.twitch.tv/AlertWimpy...`\n' +
        '• `https://twitch.tv/videos/1234567 14:30 20s`\n' +
        '• `https://twitch.tv/videos/1234567 from 1:20 for 30s 720p`\n' +
        '• Natural language: `"Clip from 0:45 for 15s in best quality https://..."`\n\n' +
        'Use /status `<jobId>` to check the status of any job.',
      { parse_mode: 'Markdown' },
    );
  });

  // ── /status command ─────────────────────────────────────────────
  bot.command('status', async (ctx) => {
    const userId = ctx.from?.id;
    const text = ctx.message?.text || '';
    const parts = text.trim().split(/\s+/);
    const jobId = parts[1];

    if (!jobId) {
      await ctx.reply('⚠️ Please provide a Job ID: `/status <jobId>`', { parse_mode: 'Markdown' });
      return;
    }

    const job = await store.getJob(jobId);
    if (!job) {
      await ctx.reply(`❌ Job not found: \`${jobId}\``, { parse_mode: 'Markdown' });
      return;
    }

    // Security: users can only view their own jobs
    if (job.userId !== userId) {
      await ctx.reply('🔒 You do not have permission to inspect this job.', { parse_mode: 'Markdown' });
      return;
    }

    await ctx.reply(
      `📋 *Job Status*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 *ID:* \`${job.id}\`\n` +
        `📊 *Status:* \`${job.status.toUpperCase()}\`\n` +
        `⏱️ *Time Range:* ${formatTimestamp(job.startTimeSeconds)} (+${job.durationSeconds}s)\n` +
        `🎚️ *Quality:* \`${job.quality}\`\n` +
        `📅 *Created:* ${new Date(job.createdAt).toLocaleTimeString()}` +
        (job.errorReason ? `\n❌ *Error:* ${job.errorReason}` : ''),
      { parse_mode: 'Markdown' },
    );
  });

  // ── Message handler (clips, links, natural language) ────────────
  bot.on('message:text', async (ctx) => {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    const text = ctx.message.text;

    if (!userId || !chatId) {
      return;
    }

    logger.info('Received text message', {
      userId,
      updateType: 'message',
      requestId: ctx.update.update_id.toString(),
      textLength: text.length,
    });

    // 1. Rate Limiting Check
    const rateLimit = await store.checkRateLimit(userId, 5, 60);
    if (!rateLimit.allowed) {
      logger.warn('Rate limit exceeded', { userId, resetSeconds: rateLimit.resetSeconds });
      await ctx.reply(
        `⏳ *Rate limit reached.* Please wait ${rateLimit.resetSeconds}s before submitting another request.`,
        { parse_mode: 'Markdown' },
      );
      return;
    }

    // 2. Parse Message
    const parseResult = await parseMessage(text, config.geminiApiKey);
    if (!parseResult.success || !parseResult.request || !parseResult.urlType) {
      await ctx.reply(parseResult.error || '❌ Could not parse your request.');
      return;
    }

    const req = parseResult.request;

    // 3. Construct and Persist Job
    const now = new Date().toISOString();
    const job: ClipJob = {
      id: crypto.randomUUID(),
      userId,
      chatId,
      sourceUrl: req.sourceUrl,
      urlType: parseResult.urlType,
      startTimeSeconds: req.startTimeSeconds,
      durationSeconds: req.durationSeconds,
      quality: req.quality,
      title: req.title,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };

    await store.saveJob(job);

    logger.info('Job created successfully', {
      jobId: job.id,
      userId,
      urlType: job.urlType,
      parserUsed: parseResult.parserUsed,
    });

    // 4. Send Confirmation to User
    const startTimeStr = formatTimestamp(job.startTimeSeconds);
    const titleLine = job.title ? `\n🏷️ *Title:* _${job.title}_` : '';

    await ctx.reply(
      `🎬 *Clip Job Confirmed!*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 *Job ID:* \`${job.id}\`\n` +
        `📺 *Type:* Twitch ${job.urlType.toUpperCase()}\n` +
        `⏱️ *Start:* \`${startTimeStr}\` (${job.startTimeSeconds}s)\n` +
        `⏳ *Duration:* \`${job.durationSeconds}s\`\n` +
        `🎚️ *Quality:* \`${job.quality}\`${titleLine}\n` +
        `📊 *Status:* \`PENDING\`\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `_Check status anytime with:_ \`/status ${job.id}\``,
      { parse_mode: 'Markdown' },
    );

    // 5. Trigger Asynchronous Video Processing (Phase 2)
    // Runs in the background without blocking the Telegram webhook response.
    try {
      waitUntil(processClipJob(job.id));
    } catch {
      // Fallback for local long polling or environments without waitUntil
      void processClipJob(job.id);
    }
  });

  // ── Catch-all error handler ─────────────────────────────────────
  bot.catch((err) => {
    logger.error('Unhandled bot error', {
      error: err.message,
    });
  });

  _bot = bot;
  _initPromise = bot.init();
  await _initPromise;

  return _bot;
}
