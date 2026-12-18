import path from 'node:path';
import type { CommandModule } from 'yargs';
import { MirrorUploader } from '../lib/mirror.js';
import { loadConfig } from '../lib/config.js';
import { loadMirrorAuth } from '../lib/configAuth.js';
import logger, { LOG_LEVEL_CHOICES, parseLogLevel, setLogLevel, type LogLevelString } from '../lib/logger.js';

export interface MirrorArgs {
  readonly 'output-dir': string;
  readonly 'log-level'?: string | undefined;
  readonly limit?: number | undefined;
  readonly 'max-minutes'?: number | undefined;
}

export const mirrorCommand: CommandModule<{}, MirrorArgs> = {
  command: 'mirror',
  describe: 'Mirror heavy package binaries to GitHub Releases',
  builder: (yargs) =>
    yargs.options({
      'output-dir': {
        alias: 'o',
        type: 'string',
        default: path.resolve('output'),
        normalize: true,
        describe: 'Output root directory (parent is the archive git checkout)',
      },
      'log-level': {
        type: 'string',
        choices: LOG_LEVEL_CHOICES as unknown as string[],
        describe: 'Log level',
      },
      limit: {
        type: 'number',
        describe: 'Maximum number of queue entries to attempt in this run',
      },
      'max-minutes': {
        type: 'number',
        default: 300,
        describe: 'Stop starting new uploads after this many minutes (workflow timeout is 360)',
      },
    }),
  handler: async (argv) => {
    const config = await loadConfig();
    const level: LogLevelString = parseLogLevel(argv['log-level'], config.logger.logLevel);
    setLogLevel(level);
    if (argv.limit !== undefined && (!Number.isInteger(argv.limit) || argv.limit < 0)) {
      throw new Error('--limit must be a non-negative integer');
    }
    if (argv['max-minutes'] !== undefined && (!Number.isFinite(argv['max-minutes']) || argv['max-minutes'] <= 0)) {
      throw new Error('--max-minutes must be a positive number');
    }
    const auth = await loadMirrorAuth();
    if (auth === null) {
      throw new Error(
        'mirror auth not configured: add a mirror: { owner, repo, token } section to config/config_auth.yaml',
      );
    }
    const outputDir = path.resolve(argv['output-dir']);
    logger.info(`Output directory: ${outputDir}`);
    const uploader = new MirrorUploader(config, auth, {
      outputDir,
      ...(argv.limit !== undefined ? { limit: argv.limit } : {}),
      ...(argv['max-minutes'] !== undefined ? { maxMinutes: argv['max-minutes'] } : {}),
    });
    await uploader.run();
  },
};
