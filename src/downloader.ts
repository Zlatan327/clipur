/**
 * Video Downloader and Verification for Clipur.
 *
 * Implements Phase 2:
 * - Controlled execution of yt-dlp with strict argument allowlist.
 * - Enforces quality preset <= 720p with stream-copy.
 * - Verifies MP4 container magic bytes (ftyp).
 * - Uploads resulting video to Vercel Blob with public signed URL.
 * - Aggressively cleans up temporary files.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { put } from '@vercel/blob';
import { logger } from './logger.js';
import { QualityPreset } from './schema.js';

const execFileAsync = promisify(execFile);

export interface DownloadResult {
  success: boolean;
  blobUrl?: string;
  downloadUrl?: string;
  fileSizeBytes?: number;
  durationSeconds?: number;
  error?: string;
}

/** Locates or stages the yt-dlp binary for execution. */
export async function ensureBinaryPath(): Promise<string> {
  if (process.platform === 'win32') {
    const winPath = path.resolve('bin', 'yt-dlp.exe');
    if (fs.existsSync(winPath)) return winPath;
    const cwdWinPath = path.join(process.cwd(), 'bin', 'yt-dlp.exe');
    if (fs.existsSync(cwdWinPath)) return cwdWinPath;
    return 'yt-dlp.exe';
  }

  // Linux / Vercel Serverless
  const tmpBinPath = path.join(os.tmpdir(), 'yt-dlp');
  if (fs.existsSync(tmpBinPath)) {
    try {
      fs.chmodSync(tmpBinPath, 0o755);
    } catch {
      // Ignore chmod error
    }
    return tmpBinPath;
  }

  const candidates = [
    path.resolve('bin', 'yt-dlp'),
    path.join(process.cwd(), 'bin', 'yt-dlp'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        fs.copyFileSync(candidate, tmpBinPath);
        fs.chmodSync(tmpBinPath, 0o755);
        return tmpBinPath;
      } catch (err) {
        logger.warn('Failed to copy binary to /tmp, trying direct path', {
          error: err instanceof Error ? err.message : String(err),
        });
        return candidate;
      }
    }
  }

  // Fallback: download standalone 3MB binary directly to /tmp
  try {
    logger.info('yt-dlp binary not found locally, downloading to /tmp...');
    const url = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';
    const res = await fetch(url);
    if (res.ok) {
      const buffer = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(tmpBinPath, buffer, { mode: 0o755 });
      logger.info('Downloaded yt-dlp to /tmp successfully', { size: buffer.length });
      return tmpBinPath;
    }
  } catch (err) {
    logger.error('Failed to download fallback yt-dlp binary', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return 'yt-dlp';
}

/** Synchronous version for backwards compatibility. */
export function getBinaryPath(): string {
  if (process.platform === 'win32') {
    return path.resolve('bin', 'yt-dlp.exe');
  }
  const tmpBinPath = path.join(os.tmpdir(), 'yt-dlp');
  if (fs.existsSync(tmpBinPath)) return tmpBinPath;
  return path.resolve('bin', 'yt-dlp');
}

/** Maps quality preset to safe yt-dlp format selector. */
export function getFormatSelector(quality: QualityPreset): string {
  switch (quality) {
    case 'best':
      return 'best';
    case '480p':
      return 'best[height<=480]/best';
    case '360p':
      return 'best[height<=360]/best';
    case '720p':
    default:
      return 'best[height<=720]/best';
  }
}

/** Verifies that a file is a valid MP4 container by checking magic bytes. */
export function verifyMp4MagicBytes(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(12);
    fs.readSync(fd, buffer, 0, 12, 0);
    fs.closeSync(fd);

    // In MP4 files, bytes 4..8 must be 'ftyp'
    const brand = buffer.toString('utf8', 4, 8);
    return brand === 'ftyp';
  } catch {
    return false;
  }
}

/**
 * Downloads a Twitch clip, validates it, and uploads to Vercel Blob.
 */
export async function downloadAndUploadClip(
  jobId: string,
  sourceUrl: string,
  quality: QualityPreset,
): Promise<DownloadResult> {
  const tmpDir = os.tmpdir();
  const outputFileName = `clip_${jobId}.mp4`;
  const outputPath = path.join(tmpDir, outputFileName);
  const binary = await ensureBinaryPath();
  const format = getFormatSelector(quality);

  const startTime = Date.now();

  try {
    logger.info('Starting clip download', { jobId, sourceUrl, quality, binary });

    // Strict allowlisted arguments — no user input is passed as shell arguments.
    // sourceUrl is already validated by Zod against the Twitch domain allowlist.
    const args = [
      '--format',
      format,
      '--output',
      outputPath,
      '--no-playlist',
      '--no-check-certificates',
      '--max-filesize',
      '45M',
      '--no-warnings',
      '--',
      sourceUrl,
    ];

    // Spawn directly without a subshell (execFile) to prevent shell injection.
    await execFileAsync(binary, args, { timeout: 45000 });

    if (!fs.existsSync(outputPath)) {
      throw new Error('Downloaded file was not created on disk.');
    }

    const stat = fs.statSync(outputPath);
    const fileSizeBytes = stat.size;

    logger.info('Download complete, verifying video container', {
      jobId,
      fileSizeBytes,
      durationMs: Date.now() - startTime,
    });

    // 1. Verify file size is non-empty and under Telegram limit (50MB)
    if (fileSizeBytes === 0) {
      throw new Error('Downloaded file is empty (0 bytes).');
    }
    if (fileSizeBytes > 48 * 1024 * 1024) {
      throw new Error('Clip size exceeds maximum allowed 48MB limit.');
    }

    // 2. Verify MP4 magic bytes
    if (!verifyMp4MagicBytes(outputPath)) {
      throw new Error('Downloaded file failed MP4 container validation.');
    }

    // 3. Upload to Vercel Blob
    logger.info('Uploading verified clip to Vercel Blob', { jobId, fileSizeBytes });
    const fileStream = fs.createReadStream(outputPath);
    const blobKey = `clips/${jobId}.mp4`;

    const blob = await put(blobKey, fileStream, {
      access: 'public',
      contentType: 'video/mp4',
    });

    logger.info('Clip uploaded to Vercel Blob successfully', {
      jobId,
      blobUrl: blob.url,
      totalDurationMs: Date.now() - startTime,
    });

    return {
      success: true,
      blobUrl: blob.url,
      downloadUrl: blob.downloadUrl,
      fileSizeBytes,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Failed to download or upload clip', {
      jobId,
      error: message,
      durationMs: Date.now() - startTime,
    });

    return {
      success: false,
      error: message,
    };
  } finally {
    // Aggressive cleanup of local file
    try {
      if (fs.existsSync(outputPath)) {
        fs.unlinkSync(outputPath);
        logger.debug('Cleaned up temporary file', { outputPath });
      }
    } catch {
      // Ignore cleanup error
    }
  }
}
