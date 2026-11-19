/**
 * Structured logger for Clipur.
 *
 * Outputs JSON lines suitable for Vercel's log drain.
 * Never includes secrets — caller is responsible for not passing them.
 */

export interface LogContext {
  requestId?: string;
  userId?: number;
  updateType?: string;
  [key: string]: unknown;
}

type LogLevel = 'info' | 'warn' | 'error' | 'debug';

function emit(level: LogLevel, message: string, context: LogContext = {}): void {
  const entry = {
    level,
    message,
    timestamp: new Date().toISOString(),
    ...context,
  };
  // Vercel captures stdout/stderr as structured logs when outputting JSON lines.
  const output = JSON.stringify(entry);
  if (level === 'error') {
    process.stderr.write(output + '\n');
  } else {
    process.stdout.write(output + '\n');
  }
}

export const logger = {
  info: (message: string, context?: LogContext): void => emit('info', message, context),
  warn: (message: string, context?: LogContext): void => emit('warn', message, context),
  error: (message: string, context?: LogContext): void => emit('error', message, context),
  debug: (message: string, context?: LogContext): void => emit('debug', message, context),
};
