/**
 * Minimal type declarations for Vercel Node.js serverless functions.
 * Avoids pulling in @vercel/node and its esbuild dependency chain.
 */

import type { IncomingMessage, ServerResponse } from 'http';

export interface VercelRequest extends IncomingMessage {
  query: Record<string, string | string[]>;
  body: unknown;
}

export interface VercelResponse extends ServerResponse {
  status(code: number): VercelResponse;
  json(body: unknown): VercelResponse;
  send(body: unknown): VercelResponse;
}
