/**
 * Environment configuration with strict validation.
 *
 * Fails fast on startup if required variables are missing.
 * Never exposes secret values through getters or logs.
 */

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

export interface Config {
  /** Telegram bot token — never log this. */
  botToken: string;
  /** Random string used as the webhook URL path segment. */
  webhookSecret: string;
  /** Secret token sent by Telegram in the X-Telegram-Bot-Api-Secret-Token header. */
  telegramSecretToken: string;
  /** Base URL of the deployment, no trailing slash. */
  baseUrl: string;
  /** Optional Gemini API key for structured natural language parsing. */
  geminiApiKey?: string;
}

let _config: Config | null = null;

export function getConfig(): Config {
  if (_config) return _config;

  _config = {
    botToken: requireEnv('TELEGRAM_BOT_TOKEN'),
    webhookSecret: requireEnv('WEBHOOK_SECRET'),
    telegramSecretToken: requireEnv('TELEGRAM_SECRET_TOKEN'),
    baseUrl: requireEnv('BASE_URL'),
    geminiApiKey: process.env['GEMINI_API_KEY']?.trim() || undefined,
  };

  return _config;
}

/**
 * Returns the full webhook URL.
 * The WEBHOOK_SECRET acts as the non-guessable path segment.
 */
export function getWebhookUrl(config: Config): string {
  return `${config.baseUrl}/api/webhook/${config.webhookSecret}`;
}
