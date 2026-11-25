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
import { ClipJob, BatchJob, HighlightJob } from './schema.js';
import { processClipJob, escapeHtml } from './processor.js';
import { processBatchJob } from './batchProcessor.js';
import { extractVodId } from './downloader.js';
import { formatAspectRatioLabel } from './cropper.js';
import {
  fetchTwitchVodComments,
  analyzeChatVelocity,
  fuseAndRankCandidates,
  detectTwitchVodHighlightsV2,
  HighlightCandidate,
  HighlightModeSensitivity,
} from './highlights.js';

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
        '<b>Social-Ready Sizing (Reels / Shorts):</b>\n' +
        '• <code>https://clips.twitch.tv/... vertical</code> or <code>9:16</code>\n' +
        '• <code>https://twitch.tv/videos/... 0:30 15s for ig reels</code>\n' +
        '• <code>https://kick.com/.../videos/... 10s square</code> (<code>1:1</code>)\n\n' +
        '<b>Batch &amp; Series Examples:</b>\n' +
        '• <code>https://twitch.tv/videos/... 3 parts 15s</code>\n' +
        '• <code>https://kick.com/.../videos/... 0:10-0:25, 0:40-0:55</code>\n\n' +
        '<b>Highlight Mode (Twitch VODs):</b>\n' +
        '• <code>https://twitch.tv/videos/... highlights</code>\n' +
        '• <code>https://twitch.tv/videos/... top 3 highlights vertical</code>\n\n' +
        '<b>Live Stream Clipping:</b>\n' +
        '• <code>https://twitch.tv/tarik 30s</code> (clips last 30s of live stream)\n' +
        '• <code>https://kick.com/xqc last 30s</code>\n\n' +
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
        '• Two-stage VOD highlight detection (multi-offset chat + AI re-ranking)\n' +
        '• Live stream sliding window clipping (last 30-45s)\n\n' +
        '🟢 <b>Kick:</b> Full Support\n' +
        '• Clips & VODs (M3U8 HLS segment transmuxing)\n' +
        '• Live stream sliding window clipping\n\n' +
        '🔴 <b>YouTube:</b> Beta Support\n' +
        '• Short public videos, clips, and shorts\n' +
        '• Protected against bot challenges & rate limits\n\n' +
        '📐 <b>Social-Ready Sizing:</b> Active\n' +
        '• <code>9:16</code> (Vertical Reels/Shorts/TikTok): add <code>vertical</code> or <code>for reels</code>\n' +
        '• <code>1:1</code> (Square): add <code>square</code> or <code>1:1</code>\n' +
        '• <code>16:9</code> (Original landscape default)\n\n' +
        '📦 <b>Batch &amp; Series Clipper:</b> Active\n' +
        '• Sequential splitting: <code>3 parts 15s</code>\n' +
        '• Range slicing: <code>0:10-0:25, 0:40-0:55</code>\n\n' +
        '⚡ <b>Highlight Mode:</b> Active (Twitch VODs)\n' +
        '• Multi-offset VOD baseline scoring + strict Gemini re-ranking\n' +
        '• Interactive Telegram Inline buttons (Clip #1, Clip #2, Auto-Clip)\n\n' +
        '🔴 <b>Live Clipping:</b> Active (Best-Effort)\n' +
        '• Captures sliding HLS window of active Twitch / Kick streams\n' +
        '• e.g. <code>https://twitch.tv/channel 30s</code>\n\n' +
        '💡 <i>Tip: Send any supported link with timestamp parameters!</i>',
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
          const statusIcon = p.status === 'ready' ? '✅' : p.status === 'failed' ? '❌' : '⏳';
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

      const sourceUrl = parseResult.sourceUrl || extractUrls(text)[0]!;

      const batchJob: BatchJob = {
        id: batchJobId,
        userId,
        chatId,
        sourceUrl,
        platform: parseResult.platform || 'twitch',
        urlType: parseResult.urlType || 'vod',
        quality: plan.quality,
        aspectRatio: plan.aspectRatio || '16:9',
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

      const formatLine =
        batchJob.aspectRatio && batchJob.aspectRatio !== '16:9'
          ? `\n📐 <b>Format:</b> <code>${escapeHtml(formatAspectRatioLabel(batchJob.aspectRatio))}</code>`
          : '';

      await ctx.reply(
        `🎬 <b>Batch Series Confirmed!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `🆔 <b>Batch ID:</b> <code>${escapeHtml(batchJob.id)}</code>\n` +
          `📺 <b>Platform:</b> ${escapeHtml(platformLabel)} ${batchJob.urlType.toUpperCase()}\n` +
          `📦 <b>Planned Parts:</b> <code>${plan.totalParts} clips</code>\n` +
          `⏱️ <b>Total Duration:</b> <code>${plan.totalDurationSeconds}s</code>\n` +
          `🎚️ <b>Quality:</b> <code>${escapeHtml(plan.quality)}</code>${formatLine}\n` +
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

    // ── Highlight / Hype Detection Flow (Phase 11 Two-Stage) ──────
    if (parseResult.isHighlight) {
      const sourceUrl = parseResult.sourceUrl || extractUrls(text)[0]!;
      const platform = parseResult.platform || 'twitch';
      const count = parseResult.highlightCount || 3;
      const requestedAspectRatio = parseResult.aspectRatio || '16:9';

      // Platform rule (11.4): Twitch VODs only — never fabricate highlights on Kick/YouTube
      if (platform !== 'twitch' || parseResult.urlType !== 'vod') {
        await ctx.reply(
          `⚠️ <b>Highlight Detection is Twitch VOD Only</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `Time-synced VOD chat logs required for reliable highlight scoring are not available for <b>${escapeHtml(platform.toUpperCase())} ${escapeHtml((parseResult.urlType || 'link').toUpperCase())}</b> links.\n\n` +
            `💡 Send explicit timestamps or batch splits instead:\n` +
            `• <code>0:30 20s</code>\n` +
            `• <code>3 parts 15s</code>`,
          { parse_mode: 'HTML' },
        );
        return;
      }

      const vodId = extractVodId(sourceUrl);
      if (!vodId) {
        await ctx.reply('❌ Could not extract a valid Twitch VOD ID from this link.');
        return;
      }

      // Dedicated highlight rate limit (max 3 heavy VOD scans per minute per user)
      const hlRateLimit = await store.checkRateLimit(userId + 1_000_000_000, 3, 60);
      if (!hlRateLimit.allowed) {
        await ctx.reply(
          `⏳ <b>Highlight scan limit reached.</b> Please wait ${hlRateLimit.resetSeconds}s before running another VOD highlight scan.`,
          { parse_mode: 'HTML' },
        );
        return;
      }

      const sensitivity: HighlightModeSensitivity = /\brelaxed\b/i.test(text)
        ? 'relaxed'
        : 'strict';
      const highlightV2Enabled = process.env['ENABLE_HIGHLIGHT_V2'] !== 'false';

      const progressMsg = await ctx.reply(
        `⚡ <b>Highlight Mode Activated!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `📺 <b>Platform:</b> TWITCH VOD (${sensitivity.toUpperCase()})\n` +
          `🔍 <b>Stage 1:</b> Sampling multi-offset chat velocity across VOD...\n` +
          `<i>Filtering noise and ranking real peaks within compute budget...</i>`,
        { parse_mode: 'HTML' },
      );

      let candidates: HighlightCandidate[] = [];
      let pagesFetched = 0;
      let shortlistCount = 0;
      let usedLlm = false;

      try {
        if (highlightV2Enabled) {
          const result = await detectTwitchVodHighlightsV2(vodId, {
            requestedCount: count,
            geminiApiKey: config.geminiApiKey,
            sensitivity,
          });
          candidates = result.candidates;
          pagesFetched = result.pagesFetched;
          shortlistCount = result.shortlistCount;
          usedLlm = result.usedLlm;
        } else {
          // Legacy fallback under feature flag (strictly zero mock candidates)
          const comments = await fetchTwitchVodComments(vodId, 0);
          pagesFetched = 1;
          if (comments.length > 0) {
            const chatSpikes = analyzeChatVelocity(comments, 10);
            candidates = fuseAndRankCandidates(chatSpikes, [], count, 20);
            shortlistCount = candidates.length;
          }
        }
      } catch (err) {
        logger.warn('Twitch chat highlight extraction failed', {
          vodId,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // 11.1 Non-negotiable: NEVER return fake mock timestamps when no valid candidates exist
      if (candidates.length === 0) {
        await ctx.api.editMessageText(
          chatId,
          progressMsg.message_id,
          `⚠️ <b>No Reliable Highlights Detected</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `Sampled <code>${pagesFetched}</code> segments across the VOD, but no windows exceeded the <b>${sensitivity}</b> hype threshold (chat remained near baseline or quiet).\n\n` +
            `💡 <b>Try:</b>\n` +
            `• Sending a specific timestamp: <code>12:30 20s</code>\n` +
            `• Trying relaxed mode: <code>highlights relaxed</code>\n` +
            `• Splitting a section: <code>from 30:00 3 parts 15s</code>`,
          { parse_mode: 'HTML' },
        );
        return;
      }

      // Persist HighlightJob
      const highlightJobId = crypto.randomUUID();
      const now = new Date().toISOString();
      const highlightJob: HighlightJob = {
        id: highlightJobId,
        userId,
        chatId,
        sourceUrl,
        platform,
        aspectRatio: requestedAspectRatio,
        status: 'ready',
        candidates: candidates.map((c) => ({
          ...c,
          status: 'pending',
        })),
        createdAt: now,
        updatedAt: now,
      };

      await store.saveHighlightJob(highlightJob);

      // Build interactive Telegram Inline Keyboard
      const keyboard = new InlineKeyboard();
      for (const c of candidates) {
        const timeStr = formatTimestamp(c.startTimeSeconds);
        keyboard.text(
          `🎬 Clip #${c.candidateIndex} (${timeStr})`,
          `hl_clip:${highlightJobId}:${c.candidateIndex}`,
        );
      }
      keyboard.row().text('🚀 Auto-Clip All Highlights', `hl_clip_all:${highlightJobId}`);

      const candidatesListHtml = candidates
        .map((c) => {
          const startStr = formatTimestamp(c.startTimeSeconds);
          const endStr = formatTimestamp(c.endTimeSeconds);
          const icon = c.signalType === 'hybrid' ? '🔥' : c.signalType === 'chat' ? '💬' : '🔊';
          return (
            `${icon} <b>Highlight #${c.candidateIndex} at <code>${startStr} - ${endStr}</code></b> (${c.durationSeconds}s)\n` +
            `📊 <b>Score:</b> <code>${c.score}/100</code>\n` +
            `💡 <i>${escapeHtml(c.reason)}</i>\n`
          );
        })
        .join('\n');

      const formatNote =
        requestedAspectRatio !== '16:9'
          ? `\n📐 <b>Output Size:</b> <code>${escapeHtml(formatAspectRatioLabel(requestedAspectRatio))}</code>`
          : '';
      const modeTag = usedLlm ? 'Chat + Gemini Re-Ranked' : 'VOD-Baseline Chat Peaks';

      await ctx.api.editMessageText(
        chatId,
        progressMsg.message_id,
        `⚡ <b>Top Highlights Detected!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `📺 <b>Platform:</b> TWITCH VOD (<code>${escapeHtml(modeTag)}</code>)\n` +
          `🎯 <b>Shortlisted:</b> <code>${shortlistCount} windows</code> → Top <code>${candidates.length}</code>${formatNote}\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `${candidatesListHtml}` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `<i>Tap a button below to render your clip, or auto-clip all:</i>`,
        { parse_mode: 'HTML', reply_markup: keyboard },
      );

      // If user specified auto-clip upfront (e.g. "auto highlights"), immediately trigger all
      if (parseResult.autoClip) {
        const batchJobId = crypto.randomUUID();
        const batchJob: BatchJob = {
          id: batchJobId,
          userId,
          chatId,
          sourceUrl,
          platform,
          urlType: 'vod',
          quality: '720p',
          aspectRatio: requestedAspectRatio,
          status: 'pending',
          totalParts: candidates.length,
          totalDurationSeconds: candidates.reduce((acc, c) => acc + c.durationSeconds, 0),
          parts: candidates.map((c, idx) => ({
            partIndex: idx + 1,
            startTimeSeconds: c.startTimeSeconds,
            durationSeconds: c.durationSeconds,
            endTimeSeconds: c.endTimeSeconds,
            status: 'pending',
          })),
          completedParts: 0,
          totalSizeBytes: 0,
          createdAt: now,
          updatedAt: now,
        };

        await store.saveBatchJob(batchJob);
        try {
          waitUntil(processBatchJob(batchJob.id));
        } catch {
          void processBatchJob(batchJob.id);
        }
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
      aspectRatio: req.aspectRatio || '16:9',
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

    const liveNotice =
      job.urlType === 'live'
        ? `\n🔴 <i>Live stream capture: fetching the most recent ${job.durationSeconds}s from the live broadcast buffer.</i>\n`
        : '';
    const formatLine =
      job.aspectRatio && job.aspectRatio !== '16:9'
        ? `\n📐 <b>Format:</b> <code>${escapeHtml(formatAspectRatioLabel(job.aspectRatio))}</code>`
        : '';

    await ctx.reply(
      `🎬 <b>Clip Job Confirmed!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 <b>Job ID:</b> <code>${escapeHtml(job.id)}</code>\n` +
        `📺 <b>Platform:</b> ${escapeHtml(platformLabel)} ${job.urlType.toUpperCase()}\n` +
        (job.urlType === 'live'
          ? `⏳ <b>Capture Window:</b> Last <code>${job.durationSeconds}s</code> of broadcast\n`
          : `⏱️ <b>Start:</b> <code>${startTimeStr}</code> (${job.startTimeSeconds}s)\n` +
            `⏳ <b>Duration:</b> <code>${job.durationSeconds}s</code>\n`) +
        `🎚️ <b>Quality:</b> <code>${escapeHtml(job.quality)}</code>${formatLine}${titleLine}\n` +
        `📊 <b>Status:</b> <code>PENDING</code>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `${liveNotice}` +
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

  // ── Callback Query Handlers for Highlight Actions (Phase 8) ──────
  bot.callbackQuery(/^hl_clip:([^:]+):(\d+)$/, async (ctx) => {
    const match = ctx.match;
    const highlightJobId = match[1]!;
    const candidateIdx = parseInt(match[2]!, 10);
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;

    if (!userId || !chatId) return;

    await ctx.answerCallbackQuery({ text: `🎬 Rendering Highlight #${candidateIdx}...` });

    const highlightJob = await store.getHighlightJob(highlightJobId);
    if (!highlightJob) {
      await ctx.reply('❌ Highlight session expired. Please send the link again to re-scan.');
      return;
    }

    const candidate = highlightJob.candidates.find((c) => c.candidateIndex === candidateIdx);
    if (!candidate) {
      await ctx.reply('❌ Candidate highlight not found.');
      return;
    }

    const now = new Date().toISOString();
    const clipJobId = crypto.randomUUID();

    const clipJob: ClipJob = {
      id: clipJobId,
      userId,
      chatId,
      sourceUrl: highlightJob.sourceUrl,
      platform: highlightJob.platform,
      urlType: 'vod',
      startTimeSeconds: candidate.startTimeSeconds,
      durationSeconds: candidate.durationSeconds,
      quality: '720p',
      aspectRatio: highlightJob.aspectRatio || '16:9',
      title: `Highlight #${candidate.candidateIndex} (${candidate.score} pts)`,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };

    await store.saveJob(clipJob);

    const startStr = formatTimestamp(clipJob.startTimeSeconds);
    const endStr = formatTimestamp(clipJob.startTimeSeconds + clipJob.durationSeconds);

    await ctx.reply(
      `🎬 <b>Rendering Highlight #${candidate.candidateIndex}!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `⏱️ <b>Range:</b> <code>${startStr} - ${endStr}</code> (${clipJob.durationSeconds}s)\n` +
        `📊 <b>Hype Score:</b> <code>${candidate.score}/100</code>\n` +
        `⏳ <i>Transmuxing video stream — delivery coming up!</i>`,
      { parse_mode: 'HTML' },
    );

    try {
      waitUntil(processClipJob(clipJob.id));
    } catch {
      void processClipJob(clipJob.id);
    }
  });

  bot.callbackQuery(/^hl_clip_all:(.+)$/, async (ctx) => {
    const highlightJobId = ctx.match[1]!;
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;

    if (!userId || !chatId) return;

    await ctx.answerCallbackQuery({ text: '🚀 Auto-clipping all highlights...' });

    const highlightJob = await store.getHighlightJob(highlightJobId);
    if (!highlightJob) {
      await ctx.reply('❌ Highlight session expired. Please send the link again to re-scan.');
      return;
    }

    const batchJobId = crypto.randomUUID();
    const now = new Date().toISOString();

    const batchJob: BatchJob = {
      id: batchJobId,
      userId,
      chatId,
      sourceUrl: highlightJob.sourceUrl,
      platform: highlightJob.platform,
      urlType: 'vod',
      quality: '720p',
      aspectRatio: highlightJob.aspectRatio || '16:9',
      status: 'pending',
      totalParts: highlightJob.candidates.length,
      totalDurationSeconds: highlightJob.candidates.reduce((acc, c) => acc + c.durationSeconds, 0),
      parts: highlightJob.candidates.map((c, idx) => ({
        partIndex: idx + 1,
        startTimeSeconds: c.startTimeSeconds,
        durationSeconds: c.durationSeconds,
        endTimeSeconds: c.endTimeSeconds,
        status: 'pending',
      })),
      completedParts: 0,
      totalSizeBytes: 0,
      createdAt: now,
      updatedAt: now,
    };

    await store.saveBatchJob(batchJob);

    await ctx.reply(
      `🚀 <b>Auto-Clipping All ${highlightJob.candidates.length} Highlights!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `<i>Processing highlights sequentially as an ordered series...</i>`,
      { parse_mode: 'HTML' },
    );

    try {
      waitUntil(processBatchJob(batchJob.id));
    } catch {
      void processBatchJob(batchJob.id);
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
