import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import type { LogLevelString } from './logger.js';

const DEFAULT_SERVER_PUB_KEY_LAUNCH =
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEQ8VBykKJbU402qE1GM6+3Z7D4P+PDhuzi9ibuJzpNXCtsThy+I4c5DQhzA9OkjWq3QU+4TFoXU3f4lluzsACPg==';
const DEFAULT_SERVER_PUB_KEY_ACCOUNT =
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEkd8yy112w3su3dipez5r14KmsZ1U7Yz4lWB6KOwQgbSg5i2/c6c1qwPaVvNngZq5TNw6itYAlIn7U5MrLcT5GQ==';
const DEFAULT_SIGN_KEY_HEX = '646e4d7756546c4b627a464a656a4e556345566d626c5250556b68744e30566f';
const DEFAULT_AES192_KEY_HEX = '76733055394a6f31497a33547045666e544f52486d374568';
const DEFAULT_AES192_IV_HEX = '31614f524667357443324154354d424d';
const DEFAULT_LAUNCH_SERVER_BASE = 'aHR0cHM6Ly9sYXVuY2gtc2VydmVyLW9iLnNpbHZlcnBhbGFjZWdhbWUuY29t';
const DEFAULT_GLOBAL_URL_SVR_BASE = 'aHR0cHM6Ly9wZC1yZWxlYXNlLW9zLWdsb2JhbHVybHN2ci5zaWx2ZXJwYWxhY2VnYW1lLmNvbQ==';
const DEFAULT_ACCOUNT_LOGIN_BASE = 'aHR0cHM6Ly9sb2dpbi5lbGVtZW50YWdhbWVzLmNvbS92Mw==';
const DEFAULT_UDID = '00b5ee286d80b849cbf5dac7276cca5df64a';

const LogLevelSchema = z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);

const hex = (length: number) => z.string().regex(new RegExp(`^[0-9a-fA-F]{${length}}$`), `must be ${length} hex chars`);

const LysCipherSchema = z.object({
  serverPubKeyLaunch: z.string().min(1).default(DEFAULT_SERVER_PUB_KEY_LAUNCH),
  serverPubKeyAccount: z.string().min(1).default(DEFAULT_SERVER_PUB_KEY_ACCOUNT),
  signKeyHex: hex(64).default(DEFAULT_SIGN_KEY_HEX),
  aes192KeyHex: hex(48).default(DEFAULT_AES192_KEY_HEX),
  aes192IvHex: hex(32).default(DEFAULT_AES192_IV_HEX),
});
const defaultLysCipher = (): z.infer<typeof LysCipherSchema> => ({
  serverPubKeyLaunch: DEFAULT_SERVER_PUB_KEY_LAUNCH,
  serverPubKeyAccount: DEFAULT_SERVER_PUB_KEY_ACCOUNT,
  signKeyHex: DEFAULT_SIGN_KEY_HEX,
  aes192KeyHex: DEFAULT_AES192_KEY_HEX,
  aes192IvHex: DEFAULT_AES192_IV_HEX,
});

const ConfigFileSchema = z.object({
  cipher: z.object({ lys: LysCipherSchema.default(defaultLysCipher()) }).default({ lys: defaultLysCipher() }),
  api: z
    .object({
      base: z
        .object({
          launchServer: z.string().min(1).default(DEFAULT_LAUNCH_SERVER_BASE),
          globalUrlSvr: z.string().min(1).default(DEFAULT_GLOBAL_URL_SVR_BASE),
          accountLogin: z.string().min(1).default(DEFAULT_ACCOUNT_LOGIN_BASE),
        })
        .default({
          launchServer: DEFAULT_LAUNCH_SERVER_BASE,
          globalUrlSvr: DEFAULT_GLOBAL_URL_SVR_BASE,
          accountLogin: DEFAULT_ACCOUNT_LOGIN_BASE,
        }),
    })
    .default({
      base: {
        launchServer: DEFAULT_LAUNCH_SERVER_BASE,
        globalUrlSvr: DEFAULT_GLOBAL_URL_SVR_BASE,
        accountLogin: DEFAULT_ACCOUNT_LOGIN_BASE,
      },
    }),
  network: z
    .object({
      userAgent: z
        .object({
          minimum: z.string().min(1).default('Mozilla/5.0'),
        })
        .default({ minimum: 'Mozilla/5.0' }),
      timeout: z.number().int().positive().default(20000),
      retryCount: z.number().int().min(0).default(5),
    })
    .default({
      userAgent: { minimum: 'Mozilla/5.0' },
      timeout: 20000,
      retryCount: 5,
    }),
  launch: z
    .object({
      version: z.string().min(1).default('1.2.8.2345'),
      lang: z.string().min(1).default('ja_JP'),
      clientIp: z.string().min(1).default('127.0.0.1'),
      udid: z.string().min(1).default(DEFAULT_UDID),
      launchId: z.string().default(''),
    })
    .default({
      version: '1.2.8.2345',
      lang: 'ja_JP',
      clientIp: '127.0.0.1',
      udid: DEFAULT_UDID,
      launchId: '',
    }),
  threadCount: z
    .object({
      network: z.number().int().positive().default(4),
      // GitHub-hosted runners have limited disk/RAM; mirror uploads are
      // capped at 2 parallel slots by schema.
      mirror: z.number().int().min(1).max(2).default(2),
    })
    .default({ network: 4, mirror: 2 }),
  logger: z
    .object({
      logLevel: LogLevelSchema.default('info'),
    })
    .default({ logLevel: 'info' as const }),
});

export type ConfigFile = z.infer<typeof ConfigFileSchema>;

export interface Config {
  readonly cipher: {
    readonly lys: {
      readonly serverPubKeyLaunch: string;
      readonly serverPubKeyAccount: string;
      readonly signKeyHex: string;
      readonly aes192KeyHex: string;
      readonly aes192IvHex: string;
    };
  };
  readonly api: {
    readonly base: { readonly launchServer: string; readonly globalUrlSvr: string; readonly accountLogin: string };
  };
  readonly network: {
    readonly userAgent: { readonly minimum: string };
    readonly timeout: number;
    readonly retryCount: number;
  };
  readonly launch: {
    readonly version: string;
    readonly lang: string;
    readonly clientIp: string;
    readonly udid: string;
    readonly launchId: string;
  };
  readonly threadCount: { readonly network: number; readonly mirror: number };
  readonly logger: { readonly logLevel: LogLevelString };
}

function decodeBase64(input: string): string {
  return Buffer.from(input, 'base64').toString('utf8');
}

function toConfig(file: ConfigFile): Config {
  return {
    cipher: {
      lys: {
        serverPubKeyLaunch: file.cipher.lys.serverPubKeyLaunch,
        serverPubKeyAccount: file.cipher.lys.serverPubKeyAccount,
        signKeyHex: file.cipher.lys.signKeyHex,
        aes192KeyHex: file.cipher.lys.aes192KeyHex,
        aes192IvHex: file.cipher.lys.aes192IvHex,
      },
    },
    api: {
      base: {
        launchServer: decodeBase64(file.api.base.launchServer),
        globalUrlSvr: decodeBase64(file.api.base.globalUrlSvr),
        accountLogin: decodeBase64(file.api.base.accountLogin),
      },
    },
    network: {
      userAgent: {
        minimum: file.network.userAgent.minimum,
      },
      timeout: file.network.timeout,
      retryCount: file.network.retryCount,
    },
    launch: {
      version: file.launch.version,
      lang: file.launch.lang,
      clientIp: file.launch.clientIp,
      udid: file.launch.udid,
      launchId: file.launch.launchId,
    },
    threadCount: { network: file.threadCount.network, mirror: file.threadCount.mirror },
    logger: { logLevel: file.logger.logLevel },
  };
}

export const CONFIG_PATH = path.resolve('config/config.yaml');

export async function loadConfig(configPath: string = CONFIG_PATH): Promise<Config> {
  const file = Bun.file(configPath);
  if (!(await file.exists())) {
    const defaults = ConfigFileSchema.parse({});
    await Bun.write(configPath, YAML.stringify(defaults));
    return Object.freeze(toConfig(defaults));
  }
  const rawText = await file.text();
  const rawData: unknown = rawText.trim() === '' ? {} : YAML.parse(rawText);
  const parsed = ConfigFileSchema.parse(rawData ?? {});
  const normalized = JSON.stringify(parsed);
  const original = JSON.stringify(rawData ?? {});
  if (original !== normalized) {
    await Bun.write(configPath, YAML.stringify(parsed));
  }
  return Object.freeze(toConfig(parsed));
}
