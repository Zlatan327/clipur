import { describe, it, expect } from 'vitest';
import { getJobStore } from '../src/storage.js';
import { BatchJob, ClipJob, ClipJobSchema, HighlightJob } from '../src/schema.js';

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

  it('saves, updates, and enforces single-active-batch lock for BatchJob', async () => {
    const batchUserId = 888888888;
    expect((await store.canUserStartBatch(batchUserId)).allowed).toBe(true);

    const now = new Date().toISOString();
    const batchJob: BatchJob = {
      id: 'batch-test-1',
      userId: batchUserId,
      chatId: batchUserId,
      sourceUrl: 'https://www.twitch.tv/videos/2932584079',
      platform: 'twitch',
      urlType: 'vod',
      quality: '720p',
      status: 'processing',
      totalParts: 2,
      totalDurationSeconds: 20,
      parts: [
        {
          partIndex: 1,
          startTimeSeconds: 0,
          durationSeconds: 10,
          endTimeSeconds: 10,
          status: 'ready',
        },
        {
          partIndex: 2,
          startTimeSeconds: 10,
          durationSeconds: 10,
          endTimeSeconds: 20,
          status: 'pending',
        },
      ],
      completedParts: 1,
      totalSizeBytes: 5000000,
      createdAt: now,
      updatedAt: now,
    };

    await store.saveBatchJob(batchJob);
    const retrieved = await store.getBatchJob('batch-test-1');
    expect(retrieved?.totalParts).toBe(2);

    // Concurrent batch for same user should be rejected while active
    const blocked = await store.canUserStartBatch(batchUserId);
    expect(blocked.allowed).toBe(false);

    // Completing the batch releases the lock
    await store.updateBatchJob('batch-test-1', { status: 'ready', completedParts: 2 });
    expect((await store.canUserStartBatch(batchUserId)).allowed).toBe(true);
  });

  it('saves and retrieves a HighlightJob', async () => {
    const now = new Date().toISOString();
    const hlJob: HighlightJob = {
      id: 'hl-test-1',
      userId: 777777777,
      chatId: 777777777,
      sourceUrl: 'https://www.twitch.tv/videos/2932584079',
      platform: 'twitch',
      status: 'ready',
      candidates: [
        {
          candidateIndex: 1,
          startTimeSeconds: 117,
          durationSeconds: 20,
          endTimeSeconds: 137,
          score: 95,
          reason: 'Chat velocity surge ("POG") + Audio loudness spike',
          signalType: 'hybrid',
          status: 'pending',
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    await store.saveHighlightJob(hlJob);
    const retrieved = await store.getHighlightJob('hl-test-1');
    expect(retrieved).not.toBeNull();
    expect(retrieved?.candidates[0]?.score).toBe(95);
    expect(retrieved?.candidates[0]?.signalType).toBe('hybrid');
  });
});
