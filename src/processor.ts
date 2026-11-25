/**
 * Job Processor for Clipur.
 *
 * Runs asynchronously after the webhook returns:
 * 1. Updates job status to 'downloading'.
 * 2. Invokes downloader to resolve, stream, verify, and upload to Vercel Blob.
 * 3. Updates job status to 'ready' or 'failed'.
 * 4. Sends a completion notification to the user in Telegram using robust HTML formatting.
 */

import { InlineKeyboard } from 'grammy';
import { getJobStore } from './storage.js';
import { downloadAndUploadMedia } from './downloader.js';
import { logger } from './logger.js';
import { getBot } from './bot.js';
import { formatAspectRatioLabel } from './cropper.js';

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function processClipJob(jobId: string): Promise<void> {
  const store = getJobStore();
  const job = await store.getJob(jobId);

  if (!job) {
    logger.error('Cannot process missing job', { jobId });
    return;
  }

  // Update status to downloading
  await store.updateJob(jobId, { status: 'downloading' });
  logger.info('Processing job', { jobId, status: 'downloading', platform: job.platform });

  const result = await downloadAndUploadMedia(
    job.id,
    job.sourceUrl,
    job.startTimeSeconds,
    job.durationSeconds,
    job.quality,
    job.platform,
    job.aspectRatio || '16:9',
  );

  const bot = await getBot();

  if (result.success && result.blobUrl) {
    const sizeMb = ((result.fileSizeBytes || 0) / (1024 * 1024)).toFixed(2);

    await store.updateJob(jobId, {
      status: 'ready',
      output: {
        blobUrl: result.blobUrl,
        fileSizeBytes: result.fileSizeBytes,
        durationSeconds: result.durationSeconds,
      },
    });

    logger.info('Job processed successfully', {
      jobId,
      blobUrl: result.blobUrl,
      sizeMb,
      platform: job.platform,
    });

    // Send completion message or video directly to user
    try {
      const platformLabel =
        job.platform === 'kick' ? 'Kick' : job.platform === 'youtube' ? 'YouTube' : 'Twitch';

      const keyboard = new InlineKeyboard()
        .url('⬇️ Download MP4', result.blobUrl)
        .url(`📺 Source on ${platformLabel}`, job.sourceUrl);

      const formatLine =
        job.aspectRatio && job.aspectRatio !== '16:9'
          ? `\n📐 <b>Format:</b> <code>${escapeHtml(formatAspectRatioLabel(job.aspectRatio))}</code>`
          : '';

      const captionHtml =
        `🎉 <b>Your Clip is Ready!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 <b>ID:</b> <code>${escapeHtml(job.id)}</code>\n` +
        `📺 <b>Platform:</b> <code>${escapeHtml(platformLabel)}</code>\n` +
        `⏱️ <b>Duration:</b> <code>${result.durationSeconds || job.durationSeconds}s</code>\n` +
        `📦 <b>Size:</b> <code>${sizeMb} MB</code> | 🎚️ <code>${escapeHtml(job.quality)}</code>` +
        formatLine;

      let deliveredAsVideo = false;

      // Telegram Bot API enforces a 20 MB limit when sending media by URL.
      // Files <= 20 MB are rendered natively with an in-chat video player.
      const TELEGRAM_URL_LIMIT_BYTES = 20 * 1024 * 1024;

      if ((result.fileSizeBytes || 0) <= TELEGRAM_URL_LIMIT_BYTES) {
        try {
          await bot.api.sendVideo(job.chatId, result.blobUrl, {
            caption: captionHtml,
            parse_mode: 'HTML',
            supports_streaming: true,
            duration: result.durationSeconds || job.durationSeconds,
            reply_markup: keyboard,
          });
          deliveredAsVideo = true;
          logger.info('Delivered native Telegram video', { jobId });
        } catch (videoErr) {
          logger.warn('Direct sendVideo failed, falling back to message with download link', {
            jobId,
            error: videoErr instanceof Error ? videoErr.message : String(videoErr),
          });
        }
      }

      // High-speed CDN download link for files > 20 MB (or if sendVideo fails)
      if (!deliveredAsVideo) {
        const sizeNote =
          (result.fileSizeBytes || 0) > TELEGRAM_URL_LIMIT_BYTES
            ? `\n\n💡 <i>Telegram only embeds native in-chat video players for files under 20 MB. For an in-chat player, request a shorter duration (e.g. 15s) or 480p!</i>`
            : '';

        const messageHtml =
          `${captionHtml}\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `🔗 <a href="${escapeHtml(result.blobUrl)}"><b>Click here to download your clip</b></a>\n\n` +
          `<i>Direct link hosted on high-speed Vercel Blob CDN.</i>` +
          sizeNote;

        await bot.api.sendMessage(job.chatId, messageHtml, {
          parse_mode: 'HTML',
          reply_markup: keyboard,
        });
      }
    } catch (err) {
      logger.error('Failed to send Telegram completion notification', {
        jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    const errorReason = result.error || 'Failed to download or verify clip.';

    await store.updateJob(jobId, {
      status: 'failed',
      errorReason,
    });

    logger.warn('Job processing failed', { jobId, errorReason, platform: job.platform });

    // Send failure message to user in HTML
    try {
      const errorMessageHtml =
        `❌ <b>Clip Processing Failed</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 <b>Job ID:</b> <code>${escapeHtml(job.id)}</code>\n` +
        `⚠️ <b>Reason:</b> ${escapeHtml(errorReason)}\n\n` +
        `Please check that the link is public and try again.`;

      await bot.api.sendMessage(job.chatId, errorMessageHtml, { parse_mode: 'HTML' });
    } catch (err) {
      logger.error('Failed to send Telegram error notification', {
        jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
