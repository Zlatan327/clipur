import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { VercelRequest, VercelResponse } from '../src/vercel-types.js';

// Mock @vercel/blob
vi.mock('@vercel/blob', () => {
  return {
    list: vi.fn(),
    del: vi.fn(),
  };
});

import * as blobModule from '@vercel/blob';
import cleanupHandler from '../api/cron/cleanup.js';

function createMockReqRes(headers: Record<string, string> = {}) {
  const req = {
    headers,
    method: 'GET',
    url: '/api/cron/cleanup',
  } as unknown as VercelRequest;

  let statusCode = 200;
  const resHeaders: Record<string, string> = {};
  let responseBody = '';

  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    setHeader: (name: string, value: string) => {
      resHeaders[name] = value;
    },
    end: (body: string) => {
      responseBody = body;
    },
    getBody: () => responseBody,
    getStatus: () => statusCode,
  } as unknown as VercelResponse & { getBody: () => string; getStatus: () => number };

  return { req, res };
}

describe('Cron Cleanup Endpoint (api/cron/cleanup)', () => {
  const originalSecret = process.env.CRON_SECRET;

  afterEach(() => {
    process.env.CRON_SECRET = originalSecret;
    vi.clearAllMocks();
  });

  it('rejects unauthorized requests when CRON_SECRET is configured', async () => {
    process.env.CRON_SECRET = 'super-secret-token';
    const { req, res } = createMockReqRes({ authorization: 'Bearer wrong-token' });

    await cleanupHandler(req, res);

    expect(res.getStatus()).toBe(401);
    expect(JSON.parse(res.getBody())).toEqual({ error: 'Unauthorized' });
  });

  it('deletes blobs older than 24 hours and ignores recent blobs', async () => {
    process.env.CRON_SECRET = 'test-token';
    const { req, res } = createMockReqRes({ authorization: 'Bearer test-token' });

    const now = Date.now();
    const oldDate = new Date(now - 25 * 60 * 60 * 1000).toISOString(); // 25 hours ago
    const newDate = new Date(now - 2 * 60 * 60 * 1000).toISOString(); // 2 hours ago

    vi.mocked(blobModule.list).mockResolvedValueOnce({
      blobs: [
        {
          url: 'https://blob.example.com/clips/old.mp4',
          pathname: 'clips/old.mp4',
          size: 1000,
          uploadedAt: new Date(oldDate),
          downloadUrl: 'https://blob.example.com/clips/old.mp4',
        },
        {
          url: 'https://blob.example.com/clips/new.mp4',
          pathname: 'clips/new.mp4',
          size: 2000,
          uploadedAt: new Date(newDate),
          downloadUrl: 'https://blob.example.com/clips/new.mp4',
        },
      ],
      hasMore: false,
    });

    vi.mocked(blobModule.del).mockResolvedValueOnce(undefined as unknown as void);

    await cleanupHandler(req, res);

    expect(res.getStatus()).toBe(200);
    expect(blobModule.del).toHaveBeenCalledWith(['https://blob.example.com/clips/old.mp4']);

    const body = JSON.parse(res.getBody());
    expect(body.ok).toBe(true);
    expect(body.scannedCount).toBe(2);
    expect(body.deletedCount).toBe(1);
  });
});
