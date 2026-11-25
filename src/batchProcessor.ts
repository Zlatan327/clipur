/**
 * Batch & Series Job Processor for Clipur (Phase 7).
 *
 * Runs asynchronously after the webhook returns:
 * 1. Sequentially processes each planned part of a BatchJob.
 * 2. Transmuxes, validates, and uploads each part to Vercel Blob.
 * 3. Delivers each part to Telegram as an ordered series (native video player if <= 20MB).
 * 4. Updates batch progress in storage and sends a final Batch Summary.
 */

import { InlineKeyboard } from 'grammy';
import { getJobStore } from './storage.js';
import { downloadAndUploadMedia } from './downloader.js';
import { logger } from './logger.js';
import { getBot } from './bot.js';
import { escapeHtml } from './processor.js';
import { BatchPart } from './schema.js';
import { formatAspectRatioLabel } from './cropper.js';

const TELEGRAM_URL_LIMIT_BYTES = 20 * 1024 * 1024;

function formatTimestamp(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);

  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export async function processBatchJob(batchJobId: string): Promise<void> {
  const store = getJobStore();
  const job = await store.getBatchJob(batchJobId);

  if (!job) {
    logger.error('Cannot process missing batch job', { batchJobId });
    return;
  }

  logger.info('Starting batch processing', {
    batchJobId,
    totalParts: job.totalParts,
    platform: job.platform,
  });

  await store.updateBatchJob(batchJobId, { status: 'processing' });
  const bot = await getBot();

  const platformLabel =
    job.platform === 'kick' ? 'Kick' : job.platform === 'youtube' ? 'YouTube' : 'Twitch';

  const updatedParts: BatchPart[] = [...job.parts];
  let completedParts = 0;
  let totalSizeBytes = 0;

  for (let i = 0; i < updatedParts.length; i++) {
    const part = updatedParts[i]!;
    const partJobId = `${job.id}_p${part.partIndex}`;

    logger.info('Processing batch part', {
      batchJobId,
      partIndex: part.partIndex,
      totalParts: job.totalParts,
      startTimeSeconds: part.startTimeSeconds,
      durationSeconds: part.durationSeconds,
    });

    part.status = 'downloading';
    await store.updateBatchJob(batchJobId, { parts: updatedParts });

    const result = await downloadAndUploadMedia(
      partJobId,
      job.sourceUrl,
      part.startTimeSeconds,
      part.durationSeconds,
      job.quality,
      job.platform,
      job.aspectRatio || '16:9',
    );

    if (result.success && result.blobUrl) {
      part.status = 'ready';
      part.blobUrl = result.blobUrl;
      part.downloadUrl = result.downloadUrl;
      part.fileSizeBytes = result.fileSizeBytes;
      completedParts++;
      totalSizeBytes += result.fileSizeBytes || 0;

      const sizeMb = ((result.fileSizeBytes || 0) / (1024 * 1024)).toFixed(2);
      const startStr = formatTimestamp(part.startTimeSeconds);
      const endStr = formatTimestamp(part.endTimeSeconds);

      const keyboard = new InlineKeyboard()
        .url('⬇️ Download MP4', result.blobUrl)
        .url(`📺 Source on ${platformLabel}`, job.sourceUrl);

      const formatLine =
        job.aspectRatio && job.aspectRatio !== '16:9'
          ? `\n📐 <b>Format:</b> <code>${escapeHtml(formatAspectRatioLabel(job.aspectRatio))}</code>`
          : '';

      const captionHtml =
        `🎬 <b>Part ${part.partIndex}/${job.totalParts} Ready!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `⏱️ <b>Range:</b> <code>${startStr} - ${endStr}</code> (${part.durationSeconds}s)\n` +
        `📦 <b>Size:</b> <code>${sizeMb} MB</code> | 🎚️ <code>${escapeHtml(job.quality)}</code>` +
        formatLine;

      // Deliver each part to user
      try {
        if ((result.fileSizeBytes || 0) <= TELEGRAM_URL_LIMIT_BYTES) {
          // Native Telegram in-chat player
          await bot.api.sendVideo(job.chatId, result.blobUrl, {
            caption: captionHtml,
            parse_mode: 'HTML',
            supports_streaming: true,
            reply_markup: keyboard,
          });
        } else {
          // Over 20MB fallback
          await bot.api.sendMessage(
            job.chatId,
            `${captionHtml}\n\n` +
              `🔗 <a href="${escapeHtml(result.blobUrl)}"><b>Click here to download Part ${part.partIndex}</b></a>\n\n` +
              `<i>Direct link hosted on high-speed Vercel Blob CDN.</i>`,
            {
              parse_mode: 'HTML',
              reply_markup: keyboard,
            },
          );
        }
      } catch (tgError) {
        logger.warn('Failed to deliver batch part via sendVideo, falling back to message', {
          batchJobId,
          partIndex: part.partIndex,
          error: tgError instanceof Error ? tgError.message : String(tgError),
        });

        try {
          await bot.api.sendMessage(
            job.chatId,
            `${captionHtml}\n\n🔗 <a href="${escapeHtml(result.blobUrl)}"><b>Download Part ${part.partIndex}</b></a>`,
            { parse_mode: 'HTML', reply_markup: keyboard },
          );
        } catch {
          // Ignore secondary delivery failure
        }
      }
    } else {
      part.status = 'failed';
      part.errorReason = result.error || 'Failed to download or transmux part';

      logger.warn('Batch part failed', {
        batchJobId,
        partIndex: part.partIndex,
        error: part.errorReason,
      });

      try {
        await bot.api.sendMessage(
          job.chatId,
          `⚠️ <b>Part ${part.partIndex}/${job.totalParts} Failed</b>\n` +
            `❌ Reason: ${escapeHtml(part.errorReason)}`,
          { parse_mode: 'HTML' },
        );
      } catch {
        // Ignore failure notice error
      }
    }

    // Persist part progress
    await store.updateBatchJob(batchJobId, {
      parts: updatedParts,
      completedParts,
      totalSizeBytes,
    });
  }

  // Final summary
  const finalStatus = completedParts > 0 ? 'ready' : 'failed';
  await store.updateBatchJob(batchJobId, {
    status: finalStatus,
    completedParts,
    totalSizeBytes,
  });

  const totalSizeMb = (totalSizeBytes / (1024 * 1024)).toFixed(2);

  try {
    if (completedParts > 0) {
      await bot.api.sendMessage(
        job.chatId,
        `🎉 <b>Batch Series Complete!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `🆔 <b>Batch ID:</b> <code>${escapeHtml(job.id)}</code>\n` +
          `📺 <b>Platform:</b> ${escapeHtml(platformLabel)}\n` +
          `✅ <b>Delivered:</b> <code>${completedParts}/${job.totalParts} parts</code>\n` +
          `💾 <b>Total Series Size:</b> <code>${totalSizeMb} MB</code>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `<i>All video clips delivered above as an ordered series.</i>`,
        { parse_mode: 'HTML' },
      );
    } else {
      await bot.api.sendMessage(
        job.chatId,
        `❌ <b>Batch Series Failed</b>\n` +
          `All parts failed to process. Please check the source link and try again.`,
        { parse_mode: 'HTML' },
      );
    }
  } catch (error) {
    logger.error('Failed to send batch completion summary', {
      batchJobId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
