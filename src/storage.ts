/**
 * Job Storage and Rate Limiting for Clipur.
 *
 * Provides a resilient persistence layer:
 * - If Upstash Redis / Vercel KV environment variables are present, uses REST API.
 * - Otherwise falls back to an in-memory store (ideal for local testing and lightweight previews).
 *
 * Enforces per-user rate limiting (e.g. max 5 requests per minute).
 */

import {
  ClipJob,
  ClipJobSchema,
  BatchJob,
  BatchJobSchema,
  HighlightJob,
  HighlightJobSchema,
} from './schema.js';
import { logger } from './logger.js';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetSeconds: number;
}

export interface JobStore {
  saveJob(job: ClipJob): Promise<void>;
  getJob(jobId: string): Promise<ClipJob | null>;
  updateJob(jobId: string, updates: Partial<ClipJob>): Promise<ClipJob | null>;
  listUserJobs(userId: number, limit?: number): Promise<ClipJob[]>;
  saveBatchJob(job: BatchJob): Promise<void>;
  getBatchJob(jobId: string): Promise<BatchJob | null>;
  updateBatchJob(jobId: string, updates: Partial<BatchJob>): Promise<BatchJob | null>;
  canUserStartBatch(userId: number): Promise<{ allowed: boolean; reason?: string }>;
  saveHighlightJob(job: HighlightJob): Promise<void>;
  getHighlightJob(jobId: string): Promise<HighlightJob | null>;
  updateHighlightJob(jobId: string, updates: Partial<HighlightJob>): Promise<HighlightJob | null>;
  checkRateLimit(
    userId: number,
    maxRequests?: number,
    windowSeconds?: number,
  ): Promise<RateLimitResult>;
}

// ──────────────────────────────────────────────────────────────────
// In-Memory Implementation (with auto-expiring rate-limit windows)
// ──────────────────────────────────────────────────────────────────

class MemoryJobStore implements JobStore {
  private jobs = new Map<string, ClipJob>();
  private batchJobs = new Map<string, BatchJob>();
  private highlightJobs = new Map<string, HighlightJob>();
  private userRequests = new Map<number, number[]>(); // userId -> timestamps[]

  async saveJob(job: ClipJob): Promise<void> {
    const validated = ClipJobSchema.parse(job);
    this.jobs.set(validated.id, validated);
  }

  async getJob(jobId: string): Promise<ClipJob | null> {
    return this.jobs.get(jobId) || null;
  }

  async updateJob(jobId: string, updates: Partial<ClipJob>): Promise<ClipJob | null> {
    const existing = this.jobs.get(jobId);
    if (!existing) return null;

    const merged: ClipJob = {
      ...existing,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    const validated = ClipJobSchema.parse(merged);
    this.jobs.set(jobId, validated);
    return validated;
  }

  async listUserJobs(userId: number, limit = 10): Promise<ClipJob[]> {
    const userJobs: ClipJob[] = [];
    for (const job of this.jobs.values()) {
      if (job.userId === userId) {
        userJobs.push(job);
      }
    }
    return userJobs
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, limit);
  }

  async saveBatchJob(job: BatchJob): Promise<void> {
    const validated = BatchJobSchema.parse(job);
    this.batchJobs.set(validated.id, validated);
  }

  async getBatchJob(jobId: string): Promise<BatchJob | null> {
    return this.batchJobs.get(jobId) || null;
  }

  async updateBatchJob(jobId: string, updates: Partial<BatchJob>): Promise<BatchJob | null> {
    const existing = this.batchJobs.get(jobId);
    if (!existing) return null;

    const merged: BatchJob = {
      ...existing,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    const validated = BatchJobSchema.parse(merged);
    this.batchJobs.set(jobId, validated);
    return validated;
  }

  async canUserStartBatch(userId: number): Promise<{ allowed: boolean; reason?: string }> {
    for (const batch of this.batchJobs.values()) {
      if (
        batch.userId === userId &&
        (batch.status === 'pending' ||
          batch.status === 'queued' ||
          batch.status === 'downloading' ||
          batch.status === 'processing')
      ) {
        return {
          allowed: false,
          reason: 'You already have an active batch job in progress. Please wait for it to complete.',
        };
      }
    }
    return { allowed: true };
  }

  async saveHighlightJob(job: HighlightJob): Promise<void> {
    const validated = HighlightJobSchema.parse(job);
    this.highlightJobs.set(validated.id, validated);
  }

  async getHighlightJob(jobId: string): Promise<HighlightJob | null> {
    return this.highlightJobs.get(jobId) || null;
  }

  async updateHighlightJob(jobId: string, updates: Partial<HighlightJob>): Promise<HighlightJob | null> {
    const existing = this.highlightJobs.get(jobId);
    if (!existing) return null;

    const merged: HighlightJob = {
      ...existing,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    const validated = HighlightJobSchema.parse(merged);
    this.highlightJobs.set(jobId, validated);
    return validated;
  }

  async checkRateLimit(
    userId: number,
    maxRequests = 5,
    windowSeconds = 60,
  ): Promise<RateLimitResult> {
    const now = Date.now();
    const windowStart = now - windowSeconds * 1000;

    let timestamps = this.userRequests.get(userId) || [];
    // Filter out timestamps outside current window
    timestamps = timestamps.filter((t) => t > windowStart);

    if (timestamps.length >= maxRequests) {
      const oldestInWindow = timestamps[0] || now;
      const resetSeconds = Math.max(
        1,
        Math.ceil((oldestInWindow + windowSeconds * 1000 - now) / 1000),
      );
      return { allowed: false, remaining: 0, resetSeconds };
    }

    timestamps.push(now);
    this.userRequests.set(userId, timestamps);

    return {
      allowed: true,
      remaining: maxRequests - timestamps.length,
      resetSeconds: windowSeconds,
    };
  }
}

// ──────────────────────────────────────────────────────────────────
// Upstash / Vercel KV REST Implementation
// ──────────────────────────────────────────────────────────────────

class UpstashRedisJobStore implements JobStore {
  constructor(
    private restUrl: string,
    private restToken: string,
  ) {}

  private async fetchRedis<T>(command: string[]): Promise<T> {
    const res = await fetch(`${this.restUrl}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.restToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
    });

    if (!res.ok) {
      throw new Error(`Redis REST error: ${res.status} ${res.statusText}`);
    }

    const data = (await res.json()) as { result: T; error?: string };
    if (data.error) throw new Error(`Redis error: ${data.error}`);
    return data.result;
  }

  async saveJob(job: ClipJob): Promise<void> {
    const validated = ClipJobSchema.parse(job);
    const key = `job:${validated.id}`;
    const userKey = `user_jobs:${validated.userId}`;

    // Store job as JSON string with 7 days TTL (604800s)
    await this.fetchRedis(['SET', key, JSON.stringify(validated), 'EX', '604800']);
    // Add to user job set
    await this.fetchRedis(['LPUSH', userKey, validated.id]);
    await this.fetchRedis(['LTRIM', userKey, '0', '49']); // keep last 50
  }

  async getJob(jobId: string): Promise<ClipJob | null> {
    const raw = await this.fetchRedis<string | null>(['GET', `job:${jobId}`]);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return ClipJobSchema.parse(parsed);
    } catch {
      return null;
    }
  }

  async updateJob(jobId: string, updates: Partial<ClipJob>): Promise<ClipJob | null> {
    const existing = await this.getJob(jobId);
    if (!existing) return null;

    const merged: ClipJob = {
      ...existing,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    const validated = ClipJobSchema.parse(merged);
    await this.saveJob(validated);
    return validated;
  }

  async listUserJobs(userId: number, limit = 10): Promise<ClipJob[]> {
    const userKey = `user_jobs:${userId}`;
    const ids = await this.fetchRedis<string[]>(['LRANGE', userKey, '0', String(limit - 1)]);
    if (!ids || ids.length === 0) return [];

    const jobs: ClipJob[] = [];
    for (const id of ids) {
      const job = await this.getJob(id);
      if (job) jobs.push(job);
    }
    return jobs;
  }

  async saveBatchJob(job: BatchJob): Promise<void> {
    const validated = BatchJobSchema.parse(job);
    const key = `batch_job:${validated.id}`;
    const userKey = `user_batch_jobs:${validated.userId}`;

    await this.fetchRedis(['SET', key, JSON.stringify(validated), 'EX', '604800']);
    await this.fetchRedis(['LPUSH', userKey, validated.id]);
    await this.fetchRedis(['LTRIM', userKey, '0', '19']);
  }

  async getBatchJob(jobId: string): Promise<BatchJob | null> {
    const raw = await this.fetchRedis<string | null>(['GET', `batch_job:${jobId}`]);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return BatchJobSchema.parse(parsed);
    } catch {
      return null;
    }
  }

  async updateBatchJob(jobId: string, updates: Partial<BatchJob>): Promise<BatchJob | null> {
    const existing = await this.getBatchJob(jobId);
    if (!existing) return null;

    const merged: BatchJob = {
      ...existing,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    const validated = BatchJobSchema.parse(merged);
    await this.saveBatchJob(validated);
    return validated;
  }

  async canUserStartBatch(userId: number): Promise<{ allowed: boolean; reason?: string }> {
    const userKey = `user_batch_jobs:${userId}`;
    const ids = await this.fetchRedis<string[]>(['LRANGE', userKey, '0', '4']);
    if (!ids || ids.length === 0) return { allowed: true };

    for (const id of ids) {
      const batch = await this.getBatchJob(id);
      if (
        batch &&
        (batch.status === 'pending' ||
          batch.status === 'queued' ||
          batch.status === 'downloading' ||
          batch.status === 'processing')
      ) {
        return {
          allowed: false,
          reason: 'You already have an active batch job in progress. Please wait for it to complete.',
        };
      }
    }
    return { allowed: true };
  }

  async saveHighlightJob(job: HighlightJob): Promise<void> {
    const validated = HighlightJobSchema.parse(job);
    const key = `highlight_job:${validated.id}`;
    await this.fetchRedis(['SET', key, JSON.stringify(validated), 'EX', '604800']);
  }

  async getHighlightJob(jobId: string): Promise<HighlightJob | null> {
    const raw = await this.fetchRedis<string | null>(['GET', `highlight_job:${jobId}`]);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return HighlightJobSchema.parse(parsed);
    } catch {
      return null;
    }
  }

  async updateHighlightJob(jobId: string, updates: Partial<HighlightJob>): Promise<HighlightJob | null> {
    const existing = await this.getHighlightJob(jobId);
    if (!existing) return null;

    const merged: HighlightJob = {
      ...existing,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    const validated = HighlightJobSchema.parse(merged);
    await this.saveHighlightJob(validated);
    return validated;
  }

  async checkRateLimit(
    userId: number,
    maxRequests = 5,
    windowSeconds = 60,
  ): Promise<RateLimitResult> {
    const key = `ratelimit:${userId}`;
    // Atomic INCR
    const current = await this.fetchRedis<number>(['INCR', key]);
    if (current === 1) {
      await this.fetchRedis(['EXPIRE', key, String(windowSeconds)]);
    }

    if (current > maxRequests) {
      const ttl = await this.fetchRedis<number>(['TTL', key]);
      return {
        allowed: false,
        remaining: 0,
        resetSeconds: ttl > 0 ? ttl : windowSeconds,
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - current),
      resetSeconds: windowSeconds,
    };
  }
}

// ──────────────────────────────────────────────────────────────────
// Singleton Store Factory
// ──────────────────────────────────────────────────────────────────

let _store: JobStore | null = null;

export function getJobStore(): JobStore {
  if (_store) return _store;

  const restUrl = process.env['UPSTASH_REDIS_REST_URL'] || process.env['KV_REST_API_URL'];
  const restToken = process.env['UPSTASH_REDIS_REST_TOKEN'] || process.env['KV_REST_API_TOKEN'];

  if (restUrl && restToken) {
    logger.info('Using Redis/KV store for jobs and rate limiting');
    _store = new UpstashRedisJobStore(restUrl, restToken);
  } else {
    logger.info('Using In-Memory store for jobs and rate limiting (no KV configured)');
    _store = new MemoryJobStore();
  }

  return _store;
}
