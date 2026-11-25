import { describe, it, expect } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildScaleCropFilter,
  cropVideoBuffer,
  formatAspectRatioLabel,
  getAspectRatioFileSuffix,
  getFfmpegPath,
} from '../src/cropper.js';

const execFileAsync = promisify(execFile);

describe('Social-Ready Sizing & FFmpeg Cropper (Phase 11)', () => {
  it('builds correct scale+crop filters for 9:16, 1:1, and 16:9', () => {
    expect(buildScaleCropFilter('9:16')).toContain('ih*9/16');
    expect(buildScaleCropFilter('1:1')).toContain('min(iw\\,ih)');
    expect(buildScaleCropFilter('16:9')).toBeNull();
  });

  it('formats human-readable labels and blob file suffixes', () => {
    expect(formatAspectRatioLabel('9:16')).toBe('Vertical 9:16 (Reels/Shorts)');
    expect(formatAspectRatioLabel('1:1')).toBe('Square 1:1');
    expect(formatAspectRatioLabel('16:9')).toBe('Original 16:9');

    expect(getAspectRatioFileSuffix('9:16')).toBe('_9x16');
    expect(getAspectRatioFileSuffix('1:1')).toBe('_1x1');
    expect(getAspectRatioFileSuffix('16:9')).toBe('');
  });

  it('returns the original buffer untouched when aspectRatio is 16:9', async () => {
    const sample = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);
    const res = await cropVideoBuffer(sample, '16:9', 'noop-test');
    expect(res.buffer).toBe(sample);
    expect(res.durationMs).toBe(0);
    expect(res.aspectRatio).toBe('16:9');
  });

  it('crops a real 16:9 MP4 buffer cleanly into valid 9:16 and 1:1 MP4 containers', async () => {
    const ffmpeg = getFfmpegPath();
    const tmpInput = path.join(os.tmpdir(), `clipur_synth_in_${Date.now()}.mp4`);

    try {
      // Synthesize a tiny 0.4s 320x180 (16:9) MP4 test video deterministically via ffmpeg-static
      await execFileAsync(ffmpeg, [
        '-nostdin',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=320x180:d=0.4',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        tmpInput,
      ]);

      const inputBuf = await fs.promises.readFile(tmpInput);

      const resVertical = await cropVideoBuffer(inputBuf, '9:16', 'unit-9x16');
      expect(resVertical.aspectRatio).toBe('9:16');
      expect(resVertical.buffer.length).toBeGreaterThan(500);
      expect(resVertical.buffer.toString('utf8', 4, 8)).toBe('ftyp');

      const resSquare = await cropVideoBuffer(inputBuf, '1:1', 'unit-1x1');
      expect(resSquare.aspectRatio).toBe('1:1');
      expect(resSquare.buffer.length).toBeGreaterThan(500);
      expect(resSquare.buffer.toString('utf8', 4, 8)).toBe('ftyp');
    } finally {
      await fs.promises.unlink(tmpInput).catch(() => undefined);
    }
  });
});
