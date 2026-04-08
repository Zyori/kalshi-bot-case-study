import pino from 'pino';
import type { Side, ClientOrderId } from '../api/types.js';

const redactPaths = [
  'apiKey',
  'signature',
  'privateKey',
  '*.KALSHI-ACCESS-SIGNATURE',
  '*.KALSHI-ACCESS-KEY',
  'headers["KALSHI-ACCESS-SIGNATURE"]',
  'headers["KALSHI-ACCESS-KEY"]',
];

function createBaseLogger(logLevel?: string, nodeEnv?: string) {
  const level = logLevel ?? 'info';
  const isDev = (nodeEnv ?? 'development') === 'development';

  if (isDev) {
    return pino({
      level,
      redact: redactPaths,
      transport: {
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'SYS:standard' },
      },
    });
  }

  return pino({
    level,
    redact: redactPaths,
    transport: {
      targets: [
        { target: 'pino/file', options: { destination: 1 } },
        { target: 'pino/file', options: { destination: './logs/trades.log', mkdir: true } },
      ],
    },
  });
}

let logger: pino.Logger | undefined;

export function getLogger(logLevel?: string, nodeEnv?: string): pino.Logger {
  if (!logger) {
    logger = createBaseLogger(logLevel, nodeEnv);
  }
  return logger;
}

export function createPositionLogger(
  baseLogger: pino.Logger,
  marketTicker: string,
  side: Side,
  clientOrderId: ClientOrderId,
): pino.Logger {
  return baseLogger.child({ marketTicker, side, clientOrderId });
}
