/**
 * Job schema and type definitions for Clipur.
 *
 * Enforces strict typing and validation bounds across the application:
 * - Domain must strictly be Twitch (clips.twitch.tv, twitch.tv, m.twitch.tv).
 * - Start time must be non-negative.
 * - Duration capped between 5s and 60s.
 * - Quality limited to safe, manageable presets (default: 720p).
 */

import { z } from 'zod';

export const QualityPresetSchema = z.enum(['best', '720p', '480p', '360p']).default('720p');
export type QualityPreset = z.infer<typeof QualityPresetSchema>;

export const UrlTypeSchema = z.enum(['clip', 'vod']);
export type UrlType = z.infer<typeof UrlTypeSchema>;

export const JobStatusSchema = z.enum([
  'pending',
  'queued',
  'downloading',
  'processing',
  'ready',
  'failed',
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

/** Allowed Twitch domains to prevent SSRF and arbitrary URL injection. */
export const ALLOWED_TWITCH_HOSTS = [
  'clips.twitch.tv',
  'twitch.tv',
  'www.twitch.tv',
  'm.twitch.tv',
] as const;

/** Validate and normalize Twitch URLs. */
export function validateTwitchUrl(rawUrl: string): {
  valid: boolean;
  url?: string;
  type?: UrlType;
} {
  try {
    const parsed = new URL(rawUrl);
    const hostname = parsed.hostname.toLowerCase();

    const isAllowedHost = ALLOWED_TWITCH_HOSTS.some(
      (allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`),
    );
    if (!isAllowedHost) {
      return { valid: false };
    }

    // Protocol must be https or http
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { valid: false };
    }

    const pathname = parsed.pathname;

    // clips.twitch.tv/<clipId>
    if (hostname.includes('clips.twitch.tv') && pathname.length > 1) {
      return { valid: true, url: parsed.toString(), type: 'clip' };
    }

    // twitch.tv/<channel>/clip/<clipId>
    if (pathname.includes('/clip/') && pathname.length > 6) {
      return { valid: true, url: parsed.toString(), type: 'clip' };
    }

    // twitch.tv/videos/<vodId>, twitch.tv/<channel>/v/<vodId>, twitch.tv/v/<vodId>
    if (/(?:\/videos\/|\/video\/|\/v\/)\d+/.test(pathname)) {
      return { valid: true, url: parsed.toString(), type: 'vod' };
    }

    return { valid: false };
  } catch {
    return { valid: false };
  }
}

/** Schema for user clip request input */
export const ClipRequestSchema = z.object({
  sourceUrl: z
    .string()
    .url()
    .refine((url) => validateTwitchUrl(url).valid, {
      message: 'Source URL must be a valid Twitch clip or VOD link.',
    }),
  startTimeSeconds: z.number().min(0, 'Start time cannot be negative.').default(0),
  durationSeconds: z
    .number()
    .min(5, 'Duration must be at least 5 seconds.')
    .max(60, 'Duration cannot exceed 60 seconds.')
    .default(30),
  quality: QualityPresetSchema,
  title: z
    .string()
    .max(100, 'Title cannot exceed 100 characters.')
    .transform((t) => t.trim())
    .optional(),
});

export type ClipRequest = z.infer<typeof ClipRequestSchema>;

/** Full persisted job object */
export const ClipJobSchema = z.object({
  id: z.string(),
  userId: z.number(),
  chatId: z.number(),
  sourceUrl: z.string(),
  urlType: UrlTypeSchema,
  startTimeSeconds: z.number().min(0),
  durationSeconds: z.number().min(5).max(60),
  quality: QualityPresetSchema,
  title: z.string().max(100).optional(),
  status: JobStatusSchema,
  errorReason: z.string().optional(),
  output: z
    .object({
      blobUrl: z.string().url().optional(),
      fileSizeBytes: z.number().optional(),
      durationSeconds: z.number().optional(),
      telegramFileId: z.string().optional(),
    })
    .optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type ClipJob = z.infer<typeof ClipJobSchema>;
