import { describe, it, expect } from 'vitest';
import { getJobStore } from '../src/storage.js';
import { ClipJob, ClipJobSchema } from '../src/schema.js';

describe('Job Storage & Rate Limiting', () => {
  const store = getJobStore();

  it('validates, saves, and retrieves a ClipJob', async () => {
    const job: ClipJob = {
      id: 'test-job-123',
      userId: 7103941298,
      chatId: 7103941298,
      sourceUrl: 'https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk',
      urlType: 'clip',
      startTimeSeconds: 10,
      durationSeconds: 25,
      quality: '720p',
      title: 'Amazing Play',
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await store.saveJob(job);
    const retrieved = await store.getJob('test-job-123');

    expect(retrieved).not.toBeNull();
    expect(retrieved?.id).toBe('test-job-123');
    expect(retrieved?.title).toBe('Amazing Play');
    expect(retrieved?.durationSeconds).toBe(25);
  });

  it('updates an existing job status', async () => {
    const updated = await store.updateJob('test-job-123', {
      status: 'ready',
      output: {
        blobUrl: 'https://blob.vercel-storage.com/clip-123.mp4',
        fileSizeBytes: 14500000,
        durationSeconds: 25,
      },
    });

    expect(updated?.status).toBe('ready');
    expect(updated?.output?.fileSizeBytes).toBe(14500000);
  });

  it('enforces per-user rate limiting (max 5 requests per window)', async () => {
    const testUserId = 999999999;

    // First 5 requests must pass
    for (let i = 1; i <= 5; i++) {
      const res = await store.checkRateLimit(testUserId, 5, 60);
      expect(res.allowed).toBe(true);
      expect(res.remaining).toBe(5 - i);
    }

    // 6th request must be rejected
    const blockedRes = await store.checkRateLimit(testUserId, 5, 60);
    expect(blockedRes.allowed).toBe(false);
    expect(blockedRes.remaining).toBe(0);
    expect(blockedRes.resetSeconds).toBeGreaterThan(0);
  });

  it('rejects invalid job schema', () => {
    const invalidJob = {
      id: 'bad-job',
      userId: 'not-a-number', // should fail
      sourceUrl: 'not-a-url',
    };

    expect(() => ClipJobSchema.parse(invalidJob)).toThrow();
  });
});
