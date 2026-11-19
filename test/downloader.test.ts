import { describe, it, expect } from 'vitest';
import {
  extractClipSlug,
  verifyMp4MagicBytes,
} from '../src/downloader.js';

describe('Downloader Module (Phase 2)', () => {
  it('extracts clip slug from various Twitch URL formats', () => {
    expect(extractClipSlug('https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk')).toBe(
      'AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk',
    );
    expect(
      extractClipSlug('https://www.twitch.tv/asianjeff/clip/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk'),
    ).toBe('AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk');
    expect(
      extractClipSlug('https://m.twitch.tv/clip/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk?tt_medium=my_clips'),
    ).toBe('AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk');
  });

  it('correctly verifies MP4 magic bytes (ftyp brand)', () => {
    // Minimal valid MP4 header structure: 4 bytes length, then 'ftyp'
    const validHeader = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    expect(verifyMp4MagicBytes(validHeader)).toBe(true);
  });

  it('rejects buffers without MP4 ftyp signature', () => {
    const invalidHeader = Buffer.from('NOT AN MP4 FILE HEADER');
    expect(verifyMp4MagicBytes(invalidHeader)).toBe(false);
  });
});
