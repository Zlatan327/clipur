import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  getFormatSelector,
  verifyMp4MagicBytes,
  getBinaryPath,
} from '../src/downloader.js';

describe('Downloader Module (Phase 2)', () => {
  it('maps quality presets to safe yt-dlp format selectors', () => {
    expect(getFormatSelector('best')).toBe('best');
    expect(getFormatSelector('720p')).toBe('best[height<=720]/best');
    expect(getFormatSelector('480p')).toBe('best[height<=480]/best');
    expect(getFormatSelector('360p')).toBe('best[height<=360]/best');
  });

  it('correctly verifies MP4 magic bytes (ftyp brand)', () => {
    const tmpFile = path.join(os.tmpdir(), 'valid-mp4-test.bin');
    // Minimal valid MP4 header structure: 4 bytes length, then 'ftyp'
    const validHeader = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);
    fs.writeFileSync(tmpFile, validHeader);

    try {
      expect(verifyMp4MagicBytes(tmpFile)).toBe(true);
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it('rejects files without MP4 ftyp signature', () => {
    const tmpFile = path.join(os.tmpdir(), 'invalid-mp4-test.bin');
    fs.writeFileSync(tmpFile, Buffer.from('NOT AN MP4 FILE'));

    try {
      expect(verifyMp4MagicBytes(tmpFile)).toBe(false);
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it('resolves binary path without error', () => {
    const bin = getBinaryPath();
    expect(bin).toBeDefined();
    expect(typeof bin).toBe('string');
  });
});
