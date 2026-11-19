import { describe, it, expect } from 'vitest';
import { transmuxTsToMp4 } from '../src/transmuxer.js';
import { verifyMp4MagicBytes } from '../src/downloader.js';

describe('Transmuxer (TS to MP4)', () => {
  it('instantiates and handles empty buffer gracefully', async () => {
    const result = await transmuxTsToMp4([]);
    expect(result).toBeInstanceOf(Buffer);
    expect(result.length).toBe(0);
  });

  it('can be invoked without unhandled exceptions', async () => {
    // 188-byte dummy MPEG-TS packet starting with sync byte 0x47
    const dummyTsPacket = Buffer.alloc(188, 0);
    dummyTsPacket[0] = 0x47;

    const result = await transmuxTsToMp4([dummyTsPacket]);
    expect(result).toBeInstanceOf(Buffer);
  });
});
