/**
 * Job Processor for Clipur.
 *
 * Runs asynchronously after the webhook returns:
 * 1. Updates job status to 'downloading'.
 * 2. Invokes downloader to download, verify, and upload to Vercel Blob.
 * 3. Updates job status to 'ready' or 'failed'.
 * 4. Sends a completion notification to the user in Telegram.
 */

import { getJobStore } from './storage.js';
import { downloadAndUploadClip } from './downloader.js';
import { logger } from './logger.js';
import { getBot } from './bot.js';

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

  const result = await downloadAndUploadClip(job.id, job.sourceUrl, job.quality);

  const bot = await getBot();

  if (result.success && result.blobUrl) {
    const sizeMb = ((result.fileSizeBytes || 0) / (1024 * 1024)).toFixed(2);

    await store.updateJob(jobId, {
      status: 'ready',
      output: {
        blobUrl: result.blobUrl,
        fileSizeBytes: result.fileSizeBytes,
      },
    });

    logger.info('Job processed successfully', { jobId, blobUrl: result.blobUrl, sizeMb });

    // Send completion message to user
    try {
      await bot.api.sendMessage(
        job.chatId,
        `🎉 *Your Clip is Ready!*\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `🆔 *Job ID:* \`${job.id}\`\n` +
          `📦 *File Size:* \`${sizeMb} MB\`\n` +
          `🎚️ *Quality:* \`${job.quality}\`\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `🔗 [Click here to download your clip](${result.blobUrl})\n\n` +
          `_Direct link valid and hosted on high-speed Vercel Blob storage._`,
        { parse_mode: 'Markdown' },
      );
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

    // Send failure message to user
    try {
      await bot.api.sendMessage(
        job.chatId,
        `❌ *Clip Processing Failed*\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `🆔 *Job ID:* \`${job.id}\`\n` +
          `⚠️ *Reason:* ${errorReason}\n\n` +
          `Please check that the clip is public and try again.`,
        { parse_mode: 'Markdown' },
      );
    } catch (err) {
      logger.error('Failed to send Telegram error notification', {
        jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
