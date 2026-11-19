/**
 * grammY bot instance — shared across webhook invocations.
 *
 * Implements Phase 1 & 2:
 * - Robust HTML formatting (no Markdown entity parsing bugs).
 * - Message parsing, Rate Limiting, Job Storage.
 * - Asynchronous background clip downloading & Vercel Blob delivery.
 */

import { Bot, InlineKeyboard } from 'grammy';
import crypto from 'crypto';
import { waitUntil } from '@vercel/functions';
import { getConfig } from './config.js';
import { logger } from './logger.js';
import { parseMessage } from './parser.js';
import { getJobStore } from './storage.js';
import { ClipJob } from './schema.js';
import { processClipJob, escapeHtml } from './processor.js';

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
      '👋 <b>Welcome to Clipur!</b>\n\n' +
        'Send me any Twitch clip or VOD link with your clipping requirements.\n\n' +
        '<b>Examples:</b>\n' +
        '• <code>https://clips.twitch.tv/...</code>\n' +
        '• <code>https://twitch.tv/videos/... 14:30 20s</code>\n' +
        '• <code>https://twitch.tv/videos/... from 1:20 for 30s 720p</code>\n' +
        '• Natural language: <i>"Clip from 0:45 for 15s in best quality https://..."</i>\n\n' +
        'Use /status <code>&lt;jobId&gt;</code> to check the status of any job.',
      { parse_mode: 'HTML' },
    );
  });

  // ── /status command ─────────────────────────────────────────────
  bot.command('status', async (ctx) => {
    const userId = ctx.from?.id;
    const text = ctx.message?.text || '';
    const parts = text.trim().split(/\s+/);
    const jobId = parts[1];

    if (!jobId) {
      await ctx.reply('⚠️ Please provide a Job ID: <code>/status &lt;jobId&gt;</code>', {
        parse_mode: 'HTML',
      });
      return;
    }

    const job = await store.getJob(jobId);
    if (!job) {
      await ctx.reply(`❌ Job not found: <code>${escapeHtml(jobId)}</code>`, {
        parse_mode: 'HTML',
      });
      return;
    }

    // Security: users can only view their own jobs
    if (job.userId !== userId) {
      await ctx.reply('🔒 You do not have permission to inspect this job.', { parse_mode: 'HTML' });
      return;
    }

    const downloadLink = job.output?.blobUrl
      ? `\n🔗 <a href="${escapeHtml(job.output.blobUrl)}"><b>Download Clip</b></a>`
      : '';

    const keyboard = job.output?.blobUrl
      ? new InlineKeyboard()
          .url('⬇️ Download Clip', job.output.blobUrl)
          .url('📺 Watch on Twitch', job.sourceUrl)
      : undefined;

    await ctx.reply(
      `📋 <b>Job Status</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 <b>ID:</b> <code>${escapeHtml(job.id)}</code>\n` +
        `📊 <b>Status:</b> <code>${escapeHtml(job.status.toUpperCase())}</code>\n` +
        `⏱️ <b>Time Range:</b> ${formatTimestamp(job.startTimeSeconds)} (+${job.durationSeconds}s)\n` +
        `🎚️ <b>Quality:</b> <code>${escapeHtml(job.quality)}</code>\n` +
        `📅 <b>Created:</b> ${new Date(job.createdAt).toLocaleTimeString()}` +
        (job.errorReason ? `\n❌ <b>Error:</b> ${escapeHtml(job.errorReason)}` : '') +
        downloadLink,
      { parse_mode: 'HTML', reply_markup: keyboard },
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
        `⏳ <b>Rate limit reached.</b> Please wait ${rateLimit.resetSeconds}s before submitting another request.`,
        { parse_mode: 'HTML' },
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
    const titleLine = job.title ? `\n🏷️ <b>Title:</b> <i>${escapeHtml(job.title)}</i>` : '';

    await ctx.reply(
      `🎬 <b>Clip Job Confirmed!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 <b>Job ID:</b> <code>${escapeHtml(job.id)}</code>\n` +
        `📺 <b>Type:</b> Twitch ${job.urlType.toUpperCase()}\n` +
        `⏱️ <b>Start:</b> <code>${startTimeStr}</code> (${job.startTimeSeconds}s)\n` +
        `⏳ <b>Duration:</b> <code>${job.durationSeconds}s</code>\n` +
        `🎚️ <b>Quality:</b> <code>${escapeHtml(job.quality)}</code>${titleLine}\n` +
        `📊 <b>Status:</b> <code>PENDING</code>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `<i>Check status anytime with:</i> <code>/status ${escapeHtml(job.id)}</code>`,
      { parse_mode: 'HTML' },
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
