import { pino, type DestinationStream, type Logger } from 'pino';

/** Mọi đường dẫn có thể chứa bí mật đều bị che trong log. */
export const REDACT_PATHS = [
  'authorization',
  'headers.authorization',
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'client_secret',
  'clientSecret',
  'secret',
  'password',
  '*.authorization',
  '*.client_secret',
  '*.clientSecret',
  '*.secret',
  '*.secret_hash',
  '*.password',
];

export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: 'inventory-service' },
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    destination,
  );
}

export type { Logger };
