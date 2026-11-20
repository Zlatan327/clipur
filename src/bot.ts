/**
 * grammY bot instance — shared across webhook invocations.
 *
 * Implements Phase 1 through Phase 6:
 * - Robust HTML formatting (no Markdown entity parsing bugs).
 * - Multi-platform support: Twitch, Kick, and YouTube.
 * - Platform capabilities matrix command (/capabilities).
 * - Message parsing, Rate Limiting, Job Storage.
 * - Asynchronous background clip downloading & Vercel Blob delivery.
 */

import { Bot, InlineKeyboard } from 'grammy';
import crypto from 'crypto';
import { waitUntil } from '@vercel/functions';
import { getConfig } from './config.js';
import { logger } from './logger.js';
import { parseMessage, extractUrls } from './parser.js';
import { getJobStore } from './storage.js';
import { ClipJob, BatchJob } from './schema.js';
import { processClipJob, escapeHtml } from './processor.js';
import { processBatchJob } from './batchProcessor.js';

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
        'Send me any <b>Twitch</b>, <b>Kick</b>, or <b>YouTube</b> link with your clipping requirements.\n\n' +
        '<b>Single Clip Examples:</b>\n' +
        '• <code>https://clips.twitch.tv/...</code>\n' +
        '• <code>https://kick.com/.../videos/... 10secs</code>\n' +
        '• <code>https://twitch.tv/videos/... from 1:20 for 30s 720p</code>\n\n' +
        '<b>Batch & Series Examples (Phase 7):</b>\n' +
        '• <code>https://twitch.tv/videos/... 3 parts 15s</code>\n' +
        '• <code>https://kick.com/.../videos/... 0:10-0:25, 0:40-0:55</code>\n' +
        '• <code>https://twitch.tv/videos/... from 1:00 split 3 parts 10s</code>\n\n' +
        '<b>Commands:</b>\n' +
        '• /capabilities - View platform support matrix\n' +
        '• /status <code>&lt;jobId&gt;</code> - Check clip or batch status',
      { parse_mode: 'HTML' },
    );
  });

  // ── /capabilities command ───────────────────────────────────────
  bot.command('capabilities', async (ctx) => {
    await ctx.reply(
      '📊 <b>Clipur Platform Capabilities Matrix</b>\n' +
        '━━━━━━━━━━━━━━━━━━━━\n' +
        '🟣 <b>Twitch:</b> Full Support\n' +
        '• Clips (up to 1080p60) & VODs (HLS segment transmuxing)\n' +
        '• High reliability, instant CloudFront streaming\n\n' +
        '🟢 <b>Kick:</b> Full Support\n' +
        '• Clips & VODs (M3U8 HLS segment transmuxing)\n' +
        '• Fast in-memory pure-JS transmuxing\n\n' +
        '🔴 <b>YouTube:</b> Beta Support\n' +
        '• Short public videos, clips, and shorts\n' +
        '• Protected against bot challenges & rate limits\n\n' +
        '📦 <b>Batch & Series Clipper (Phase 7):</b> Active\n' +
        '• Sequential splitting: <code>3 parts 15s</code>\n' +
        '• Range slicing: <code>0:10-0:25, 0:40-0:55</code>\n' +
        '• Max 5 parts per batch, max 180s total\n' +
        '• Direct numbered Telegram video delivery\n\n' +
        '💡 <i>Tip: Send any supported link with timestamp parameters (e.g. <code>1:20 30s</code> or <code>3 parts 15s</code>).</i>',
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
      // Check if it is a BatchJob
      const batchJob = await store.getBatchJob(jobId);
      if (!batchJob) {
        await ctx.reply(`❌ Job not found: <code>${escapeHtml(jobId)}</code>`, {
          parse_mode: 'HTML',
        });
        return;
      }

      if (batchJob.userId !== userId) {
        await ctx.reply('🔒 You do not have permission to inspect this job.', {
          parse_mode: 'HTML',
        });
        return;
      }

      const platformLabel =
        batchJob.platform === 'kick'
          ? 'Kick'
          : batchJob.platform === 'youtube'
            ? 'YouTube'
            : 'Twitch';

      const partsBreakdown = batchJob.parts
        .map((p) => {
          const statusIcon =
            p.status === 'ready' ? '✅' : p.status === 'failed' ? '❌' : '⏳';
          const sizeInfo = p.fileSizeBytes
            ? ` (${((p.fileSizeBytes || 0) / (1024 * 1024)).toFixed(1)} MB)`
            : '';
          return `• <b>Part ${p.partIndex}:</b> ${statusIcon} <code>${formatTimestamp(p.startTimeSeconds)} - ${formatTimestamp(p.endTimeSeconds)}</code>${sizeInfo}`;
        })
        .join('\n');

      const totalSizeMb = ((batchJob.totalSizeBytes || 0) / (1024 * 1024)).toFixed(2);

      await ctx.reply(
        `📋 <b>Batch Series Status</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `🆔 <b>Batch ID:</b> <code>${escapeHtml(batchJob.id)}</code>\n` +
          `📺 <b>Platform:</b> <code>${escapeHtml(platformLabel)}</code>\n` +
          `📊 <b>Status:</b> <code>${escapeHtml(batchJob.status.toUpperCase())}</code>\n` +
          `📦 <b>Progress:</b> <code>${batchJob.completedParts}/${batchJob.totalParts} parts completed</code>\n` +
          `💾 <b>Total Size:</b> <code>${totalSizeMb} MB</code>\n` +
          `🎚️ <b>Quality:</b> <code>${escapeHtml(batchJob.quality)}</code>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `<b>Parts:</b>\n${partsBreakdown}`,
        { parse_mode: 'HTML' },
      );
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

    const platformLabel =
      job.platform === 'kick' ? 'Kick' : job.platform === 'youtube' ? 'YouTube' : 'Twitch';

    const keyboard = job.output?.blobUrl
      ? new InlineKeyboard()
          .url('⬇️ Download Clip', job.output.blobUrl)
          .url(`📺 Watch on ${platformLabel}`, job.sourceUrl)
      : undefined;

    await ctx.reply(
      `📋 <b>Job Status</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 <b>ID:</b> <code>${escapeHtml(job.id)}</code>\n` +
        `📺 <b>Platform:</b> <code>${escapeHtml(platformLabel)}</code>\n` +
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
    if (!parseResult.success) {
      await ctx.reply(parseResult.error || '❌ Could not parse your request.');
      return;
    }

    // ── Batch & Series Flow (Phase 7) ─────────────────────────────
    if (parseResult.isBatch && parseResult.batchPlan) {
      const canBatch = await store.canUserStartBatch(userId);
      if (!canBatch.allowed) {
        await ctx.reply(`⚠️ ${escapeHtml(canBatch.reason || 'Active batch running.')}`, {
          parse_mode: 'HTML',
        });
        return;
      }

      const plan = parseResult.batchPlan;
      const now = new Date().toISOString();
      const batchJobId = crypto.randomUUID();

      const rawUrls = extractUrls(text);
      const sourceUrl = rawUrls[0]!;

      const batchJob: BatchJob = {
        id: batchJobId,
        userId,
        chatId,
        sourceUrl,
        platform: parseResult.platform || 'twitch',
        urlType: parseResult.urlType || 'vod',
        quality: plan.quality,
        status: 'pending',
        totalParts: plan.totalParts,
        totalDurationSeconds: plan.totalDurationSeconds,
        parts: plan.parts.map((p) => ({
          partIndex: p.partIndex,
          startTimeSeconds: p.startTimeSeconds,
          durationSeconds: p.durationSeconds,
          endTimeSeconds: p.endTimeSeconds,
          status: 'pending',
        })),
        completedParts: 0,
        totalSizeBytes: 0,
        createdAt: now,
        updatedAt: now,
      };

      await store.saveBatchJob(batchJob);

      logger.info('Batch job created successfully', {
        batchJobId: batchJob.id,
        userId,
        totalParts: batchJob.totalParts,
        platform: batchJob.platform,
      });

      const platformLabel =
        batchJob.platform === 'kick'
          ? 'Kick'
          : batchJob.platform === 'youtube'
            ? 'YouTube'
            : 'Twitch';

      const partsListHtml = plan.parts
        .map(
          (p) =>
            `• <b>Part ${p.partIndex}:</b> <code>${formatTimestamp(p.startTimeSeconds)} - ${formatTimestamp(p.endTimeSeconds)}</code> (${p.durationSeconds}s)`,
        )
        .join('\n');

      await ctx.reply(
        `🎬 <b>Batch Series Confirmed!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `🆔 <b>Batch ID:</b> <code>${escapeHtml(batchJob.id)}</code>\n` +
          `📺 <b>Platform:</b> ${escapeHtml(platformLabel)} ${batchJob.urlType.toUpperCase()}\n` +
          `📦 <b>Planned Parts:</b> <code>${plan.totalParts} clips</code>\n` +
          `⏱️ <b>Total Duration:</b> <code>${plan.totalDurationSeconds}s</code>\n` +
          `🎚️ <b>Quality:</b> <code>${escapeHtml(plan.quality)}</code>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `<b>Planned Sequence:</b>\n` +
          `${partsListHtml}\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `<i>Processing parts sequentially — each part will be delivered as ready.</i>`,
        { parse_mode: 'HTML' },
      );

      try {
        waitUntil(processBatchJob(batchJob.id));
      } catch {
        void processBatchJob(batchJob.id);
      }
      return;
    }

    // ── Single Clip Flow ──────────────────────────────────────────
    if (!parseResult.request || !parseResult.urlType) {
      await ctx.reply('❌ Could not parse clip parameters.');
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
      platform: parseResult.platform || req.platform || 'twitch',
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
      platform: job.platform,
      urlType: job.urlType,
      parserUsed: parseResult.parserUsed,
    });

    // 4. Send Confirmation to User
    const startTimeStr = formatTimestamp(job.startTimeSeconds);
    const titleLine = job.title ? `\n🏷️ <b>Title:</b> <i>${escapeHtml(job.title)}</i>` : '';
    const platformLabel =
      job.platform === 'kick' ? 'Kick' : job.platform === 'youtube' ? 'YouTube' : 'Twitch';

    await ctx.reply(
      `🎬 <b>Clip Job Confirmed!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 <b>Job ID:</b> <code>${escapeHtml(job.id)}</code>\n` +
        `📺 <b>Platform:</b> ${escapeHtml(platformLabel)} ${job.urlType.toUpperCase()}\n` +
        `⏱️ <b>Start:</b> <code>${startTimeStr}</code> (${job.startTimeSeconds}s)\n` +
        `⏳ <b>Duration:</b> <code>${job.durationSeconds}s</code>\n` +
        `🎚️ <b>Quality:</b> <code>${escapeHtml(job.quality)}</code>${titleLine}\n` +
        `📊 <b>Status:</b> <code>PENDING</code>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `<i>Check status anytime with:</i> <code>/status ${escapeHtml(job.id)}</code>`,
      { parse_mode: 'HTML' },
    );

    // 5. Trigger Asynchronous Video Processing (Phase 2 & Phase 6)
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
      error: err.error instanceof Error ? err.error.message : String(err.error),
      ctx: err.ctx.update.update_id.toString(),
    });
  });

  // Initialize bot info for grammY webhook handling
  _initPromise = bot.init();
  await _initPromise;

  _bot = bot;
  return bot;
}
