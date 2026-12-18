import log4js from 'log4js';

export type LogLevelString = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const PATTERN = '%[%d{hh:mm:ss.SSS} %-5.0p >%] %m';

log4js.configure({
  appenders: {
    System: {
      type: 'stdout',
      layout: { type: 'pattern', pattern: PATTERN },
    },
  },
  categories: {
    default: { appenders: ['System'], level: 'info' },
  },
});

const logger: log4js.Logger = log4js.getLogger('System');

export function setLogLevel(level: LogLevelString): void {
  logger.level = level;
}

export const LOG_LEVEL_CHOICES: readonly LogLevelString[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

export function parseLogLevel(input: string | undefined, fallback: LogLevelString): LogLevelString {
  if (input === undefined) return fallback;
  return (LOG_LEVEL_CHOICES as readonly string[]).includes(input) ? (input as LogLevelString) : fallback;
}

export default logger;
