/**
 * Job Processor for Clipur.
 *
 * Runs asynchronously after the webhook returns:
 * 1. Updates job status to 'downloading'.
 * 2. Invokes downloader to resolve, stream, verify, and upload to Vercel Blob.
 * 3. Updates job status to 'ready' or 'failed'.
 * 4. Sends a completion notification to the user in Telegram using robust HTML formatting.
 */

import { getJobStore } from './storage.js';
import { downloadAndUploadMedia } from './downloader.js';
import { logger } from './logger.js';
import { getBot } from './bot.js';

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
  logger.info('Processing job', { jobId, status: 'downloading' });

  const result = await downloadAndUploadMedia(
    job.id,
    job.sourceUrl,
    job.startTimeSeconds,
    job.durationSeconds,
    job.quality,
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

    logger.info('Job processed successfully', { jobId, blobUrl: result.blobUrl, sizeMb });

    // Send completion message to user in HTML
    try {
      const messageHtml =
        `🎉 <b>Your Clip is Ready!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 <b>Job ID:</b> <code>${escapeHtml(job.id)}</code>\n` +
        `📦 <b>File Size:</b> <code>${sizeMb} MB</code>\n` +
        `⏱️ <b>Duration:</b> <code>${result.durationSeconds || job.durationSeconds}s</code>\n` +
        `🎚️ <b>Quality:</b> <code>${escapeHtml(job.quality)}</code>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🔗 <a href="${escapeHtml(result.blobUrl)}"><b>Click here to download your clip</b></a>\n\n` +
        `<i>Direct link hosted on high-speed Vercel Blob storage.</i>`;

      await bot.api.sendMessage(job.chatId, messageHtml, { parse_mode: 'HTML' });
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

    logger.warn('Job processing failed', { jobId, errorReason });

    // Send failure message to user in HTML
    try {
      const errorMessageHtml =
        `❌ <b>Clip Processing Failed</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 <b>Job ID:</b> <code>${escapeHtml(job.id)}</code>\n` +
        `⚠️ <b>Reason:</b> ${escapeHtml(errorReason)}\n\n` +
        `Please check that the clip is public and try again.`;

      await bot.api.sendMessage(job.chatId, errorMessageHtml, { parse_mode: 'HTML' });
    } catch (err) {
      logger.error('Failed to send Telegram error notification', {
        jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
