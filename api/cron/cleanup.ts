/**
 * Vercel Cron handler for cleaning up expired video blobs.
 *
 * Runs daily to delete clip blobs older than 24 hours from Vercel Blob storage,
 * keeping the storage quota clean and preventing storage accumulation.
 */

import type { VercelRequest, VercelResponse } from '../../src/vercel-types.js';
import { list, del } from '@vercel/blob';
import { logger } from '../../src/logger.js';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  // Check authorization (Vercel Cron sends Authorization: Bearer <CRON_SECRET>)
  const authHeader = req.headers['authorization'];
  const cronSecret = process.env.CRON_SECRET;

  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  const startTime = Date.now();
  logger.info('Starting Blob storage cleanup job');

  try {
    const cutoffTime = Date.now() - 24 * 60 * 60 * 1000; // 24 hours retention
    const { blobs } = await list({ prefix: 'clips/' });

    const expiredUrls: string[] = [];
    for (const blob of blobs) {
      if (new Date(blob.uploadedAt).getTime() < cutoffTime) {
        expiredUrls.push(blob.url);
      }
    }

    if (expiredUrls.length > 0) {
      await del(expiredUrls);
      logger.info('Cleaned up expired blobs', {
        count: expiredUrls.length,
        durationMs: Date.now() - startTime,
      });
    } else {
      logger.info('No expired blobs found to clean up', {
        scannedCount: blobs.length,
        durationMs: Date.now() - startTime,
      });
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        ok: true,
        scannedCount: blobs.length,
        deletedCount: expiredUrls.length,
        durationMs: Date.now() - startTime,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Failed to cleanup blobs', { error: message });

    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: message }));
  }
}
