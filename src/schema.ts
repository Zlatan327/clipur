/**
 * Job schema and type definitions for Clipur.
 *
 * Implements Phase 1 through Phase 6:
 * - Multi-platform support: Twitch, Kick, and YouTube.
 * - Strict domain allow-lists to prevent SSRF and arbitrary command/URL injection.
 * - Bounded clipping parameters (duration: 5s-60s, non-negative start time).
 * - Safe quality presets (best, 720p, 480p, 360p).
 */

import { z } from 'zod';

export const PlatformSchema = z.enum(['twitch', 'kick', 'youtube']);
export type Platform = z.infer<typeof PlatformSchema>;

export const QualityPresetSchema = z.enum(['best', '720p', '480p', '360p']).default('720p');
export type QualityPreset = z.infer<typeof QualityPresetSchema>;

export const AspectRatioSchema = z.enum(['16:9', '9:16', '1:1']).default('16:9');
export type AspectRatio = z.infer<typeof AspectRatioSchema>;

export const UrlTypeSchema = z.enum(['clip', 'vod', 'video', 'short', 'live']);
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

/** Allowed domains to prevent SSRF and arbitrary URL injection. */
export const ALLOWED_TWITCH_HOSTS = [
  'clips.twitch.tv',
  'twitch.tv',
  'www.twitch.tv',
  'm.twitch.tv',
] as const;

export const ALLOWED_KICK_HOSTS = ['kick.com', 'www.kick.com'] as const;

export const ALLOWED_YOUTUBE_HOSTS = [
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
] as const;

export const ALLOWED_ALL_HOSTS = [
  ...ALLOWED_TWITCH_HOSTS,
  ...ALLOWED_KICK_HOSTS,
  ...ALLOWED_YOUTUBE_HOSTS,
] as const;

export interface ValidatedMediaInfo {
  valid: boolean;
  url?: string;
  platform?: Platform;
  type?: UrlType;
}

/** Validate and normalize media URLs across Twitch, Kick, and YouTube. */
export function validateMediaUrl(rawUrl: string): ValidatedMediaInfo {
  try {
    const parsed = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`);
    const hostname = parsed.hostname.toLowerCase();

    // Protocol check
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { valid: false };
    }

    // 1. Twitch Validation
    const isTwitch = ALLOWED_TWITCH_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
    if (isTwitch) {
      const pathname = parsed.pathname;

      // clips.twitch.tv/<clipId>
      if (hostname.includes('clips.twitch.tv') && pathname.length > 1) {
        return { valid: true, url: parsed.toString(), platform: 'twitch', type: 'clip' };
      }

      // twitch.tv/<channel>/clip/<clipId>
      if (pathname.includes('/clip/') && pathname.length > 6) {
        return { valid: true, url: parsed.toString(), platform: 'twitch', type: 'clip' };
      }

      // twitch.tv/videos/<vodId>, twitch.tv/<channel>/v/<vodId>, twitch.tv/v/<vodId>
      if (/(?:\/videos\/|\/video\/|\/v\/)\d+/.test(pathname)) {
        return { valid: true, url: parsed.toString(), platform: 'twitch', type: 'vod' };
      }

      // twitch.tv/<channel> (live channel stream)
      const channelMatch = pathname.match(/^\/([a-zA-Z0-9_]{3,30})\/?$/);
      if (channelMatch && channelMatch[1]) {
        const reserved = ['directory', 'videos', 'p', 'downloads', 'jobs', 'turbo', 'settings'];
        if (!reserved.includes(channelMatch[1].toLowerCase())) {
          return { valid: true, url: parsed.toString(), platform: 'twitch', type: 'live' };
        }
      }

      return { valid: false };
    }

    // 2. Kick Validation
    const isKick = ALLOWED_KICK_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
    if (isKick) {
      const pathname = parsed.pathname;
      const search = parsed.search;

      // kick.com/<channel>/clips/clip_<id> or kick.com/<channel>?clip=clip_<id>
      if (pathname.includes('/clips/') || search.includes('clip=')) {
        return { valid: true, url: parsed.toString(), platform: 'kick', type: 'clip' };
      }

      // kick.com/<channel>/videos/<id> or kick.com/video/<id>
      if (pathname.includes('/videos/') || pathname.startsWith('/video/')) {
        return { valid: true, url: parsed.toString(), platform: 'kick', type: 'vod' };
      }

      // kick.com/<channel> (live channel stream)
      const kickChannelMatch = pathname.match(/^\/([a-zA-Z0-9_]{3,30})\/?$/);
      if (kickChannelMatch && kickChannelMatch[1]) {
        const reserved = [
          'categories',
          'videos',
          'clips',
          'community',
          'privacy-policy',
          'terms-of-service',
        ];
        if (!reserved.includes(kickChannelMatch[1].toLowerCase())) {
          return { valid: true, url: parsed.toString(), platform: 'kick', type: 'live' };
        }
      }

      return { valid: false };
    }

    // 3. YouTube Validation
    const isYouTube = ALLOWED_YOUTUBE_HOSTS.some(
      (h) => hostname === h || hostname.endsWith(`.${h}`),
    );
    if (isYouTube) {
      const pathname = parsed.pathname;

      // youtube.com/live/<id> or youtube.com/@channel/live
      if (/\/live(?:\/|$)/.test(pathname)) {
        return { valid: true, url: parsed.toString(), platform: 'youtube', type: 'live' };
      }

      // youtu.be/<id>
      if (hostname === 'youtu.be' && pathname.length > 1) {
        return { valid: true, url: parsed.toString(), platform: 'youtube', type: 'video' };
      }

      // youtube.com/shorts/<id>
      if (pathname.startsWith('/shorts/') && pathname.length > 8) {
        return { valid: true, url: parsed.toString(), platform: 'youtube', type: 'short' };
      }

      // youtube.com/clip/<id>
      if (pathname.startsWith('/clip/') && pathname.length > 6) {
        return { valid: true, url: parsed.toString(), platform: 'youtube', type: 'clip' };
      }

      // youtube.com/watch?v=<id>
      if (pathname === '/watch' && parsed.searchParams.has('v')) {
        return { valid: true, url: parsed.toString(), platform: 'youtube', type: 'video' };
      }

      return { valid: false };
    }

    return { valid: false };
  } catch {
    return { valid: false };
  }
}

/** Backward compatibility helper for Twitch-only URL validation. */
export function validateTwitchUrl(rawUrl: string): {
  valid: boolean;
  url?: string;
  type?: UrlType;
} {
  const result = validateMediaUrl(rawUrl);
  if (result.valid && result.platform === 'twitch') {
    return { valid: true, url: result.url, type: result.type };
  }
  return { valid: false };
}

/** Schema for user clip request input */
export const ClipRequestSchema = z.object({
  sourceUrl: z
    .string()
    .url()
    .refine((url) => validateMediaUrl(url).valid, {
      message: 'Source URL must be a valid Twitch, Kick, or YouTube link.',
    }),
  platform: PlatformSchema.default('twitch'),
  startTimeSeconds: z.number().min(0, 'Start time cannot be negative.').default(0),
  durationSeconds: z
    .number()
    .min(5, 'Duration must be at least 5 seconds.')
    .max(60, 'Duration cannot exceed 60 seconds.')
    .default(30),
  quality: QualityPresetSchema,
  aspectRatio: AspectRatioSchema,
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
  platform: PlatformSchema.default('twitch'),
  urlType: UrlTypeSchema,
  startTimeSeconds: z.number().min(0),
  durationSeconds: z.number().min(5).max(60),
  quality: QualityPresetSchema,
  aspectRatio: AspectRatioSchema,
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

/** Schema for individual parts in a BatchJob (Phase 7) */
export const BatchPartSchema = z.object({
  partIndex: z.number().int().min(1).max(5),
  startTimeSeconds: z.number().min(0),
  durationSeconds: z.number().min(5).max(60),
  endTimeSeconds: z.number().min(0),
  status: JobStatusSchema.default('pending'),
  blobUrl: z.string().url().optional(),
  downloadUrl: z.string().url().optional(),
  fileSizeBytes: z.number().optional(),
  errorReason: z.string().optional(),
});
export type BatchPart = z.infer<typeof BatchPartSchema>;

/** Schema for Batch and Series clipping jobs (Phase 7) */
export const BatchJobSchema = z.object({
  id: z.string(),
  userId: z.number(),
  chatId: z.number(),
  sourceUrl: z.string(),
  platform: PlatformSchema.default('twitch'),
  urlType: UrlTypeSchema,
  quality: QualityPresetSchema,
  aspectRatio: AspectRatioSchema,
  status: JobStatusSchema.default('pending'),
  totalParts: z.number().int().min(1).max(5),
  totalDurationSeconds: z.number().min(5).max(180),
  parts: z.array(BatchPartSchema),
  completedParts: z.number().default(0),
  totalSizeBytes: z.number().default(0),
  errorReason: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BatchJob = z.infer<typeof BatchJobSchema>;

/** Schema for Highlight Detection Candidates & Jobs (Phase 8) */
export const HighlightCandidateSchema = z.object({
  candidateIndex: z.number().int().min(1).max(3),
  startTimeSeconds: z.number().min(0),
  durationSeconds: z.number().min(5).max(60),
  endTimeSeconds: z.number().min(0),
  score: z.number().min(0).max(100),
  reason: z.string(),
  signalType: z.enum(['chat', 'audio', 'hybrid']),
  status: JobStatusSchema.default('pending'),
  blobUrl: z.string().url().optional(),
});
export type HighlightCandidateItem = z.infer<typeof HighlightCandidateSchema>;

export const HighlightJobSchema = z.object({
  id: z.string(),
  userId: z.number(),
  chatId: z.number(),
  sourceUrl: z.string(),
  platform: PlatformSchema.default('twitch'),
  aspectRatio: AspectRatioSchema,
  status: JobStatusSchema.default('pending'),
  candidates: z.array(HighlightCandidateSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HighlightJob = z.infer<typeof HighlightJobSchema>;
