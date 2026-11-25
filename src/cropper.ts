/**
 * Social-Ready Video Sizing & Cropping Stage for Clipur (Phase 11).
 *
 * Uses bundled ffmpeg-static to scale and centre-crop landscape clips into
 * Instagram Reels / YouTube Shorts (9:16) or Square (1:1) MP4 containers.
 */

import ffmpegStatic from 'ffmpeg-static';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);

export type AspectRatio = '16:9' | '9:16' | '1:1';

const FFMPEG_TIMEOUT_MS = 28_000;
const MAX_OUTPUT_BYTES = 48 * 1024 * 1024;

export function getFfmpegPath(): string {
  const resolved = typeof ffmpegStatic === 'string' ? ffmpegStatic : undefined;
  if (resolved && fs.existsSync(resolved)) {
    return resolved;
  }
  return 'ffmpeg';
}

export function formatAspectRatioLabel(ratio: AspectRatio): string {
  switch (ratio) {
    case '9:16':
      return 'Vertical 9:16 (Reels/Shorts)';
    case '1:1':
      return 'Square 1:1';
    default:
      return 'Original 16:9';
  }
}

export function getAspectRatioFileSuffix(ratio: AspectRatio): string {
  if (ratio === '9:16') return '_9x16';
  if (ratio === '1:1') return '_1x1';
  return '';
}

export function buildScaleCropFilter(aspectRatio: AspectRatio): string | null {
  if (aspectRatio === '9:16') {
    // Centre-crop 9:16 at source height (avoids 3x pixel upscaling on 720p VODs), then cap width at 720px
    return "crop=trunc(ih*9/16/2)*2:ih,scale='min(720,iw)':-2";
  }
  if (aspectRatio === '1:1') {
    return "crop=trunc(min(iw\\,ih)/2)*2:trunc(min(iw\\,ih)/2)*2,scale='min(720,iw)':-2";
  }
  return null;
}

/**
 * Scales and centre-crops an MP4 Buffer into the requested social aspect ratio.
 * Returns the original buffer untouched when aspectRatio is '16:9'.
 */
export async function cropVideoBuffer(
  inputBuffer: Buffer,
  aspectRatio: AspectRatio,
  jobId: string,
): Promise<{ buffer: Buffer; aspectRatio: AspectRatio; durationMs: number }> {
  const filter = buildScaleCropFilter(aspectRatio);
  if (!filter) {
    return { buffer: inputBuffer, aspectRatio: '16:9', durationMs: 0 };
  }

  const startTime = Date.now();
  const safeId = jobId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const tmpDir = os.tmpdir();
  const inputPath = path.join(tmpDir, `clipur_in_${safeId}_${Date.now()}.mp4`);
  const outputPath = path.join(tmpDir, `clipur_out_${safeId}_${Date.now()}.mp4`);

  try {
    await fs.promises.writeFile(inputPath, inputBuffer);

    const ffmpegPath = getFfmpegPath();
    const args = [
      '-nostdin',
      '-y',
      '-i',
      inputPath,
      '-vf',
      filter,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '24',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'copy',
      '-movflags',
      '+faststart',
      outputPath,
    ];

    logger.info('Starting FFmpeg social sizing crop', {
      jobId,
      aspectRatio,
      inputSizeBytes: inputBuffer.length,
    });

    await execFileAsync(ffmpegPath, args, {
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });

    const outBuffer = await fs.promises.readFile(outputPath);
    if (outBuffer.length === 0) {
      throw new Error('Cropped MP4 output is empty (0 bytes).');
    }
    if (outBuffer.length > MAX_OUTPUT_BYTES) {
      throw new Error(
        `Cropped video (${(outBuffer.length / (1024 * 1024)).toFixed(1)} MB) exceeds Telegram 48 MB ceiling.`,
      );
    }
    if (outBuffer.length < 12 || outBuffer.toString('utf8', 4, 8) !== 'ftyp') {
      throw new Error('Cropped output failed MP4 ftyp magic bytes validation.');
    }

    const durationMs = Date.now() - startTime;
    logger.info('Completed FFmpeg social sizing crop', {
      jobId,
      aspectRatio,
      outputSizeBytes: outBuffer.length,
      durationMs,
    });

    return { buffer: outBuffer, aspectRatio, durationMs };
  } finally {
    await Promise.allSettled([
      fs.promises.unlink(inputPath).catch(() => undefined),
      fs.promises.unlink(outputPath).catch(() => undefined),
    ]);
  }
}
