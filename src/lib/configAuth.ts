import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import logger from './logger.js';

// Account tokens and the mirror destination live in config/config_auth.yaml
// (gitignored; supplied in CI via the CONFIG_AUTH_YAML secret). Deliberately
// separate from config.yaml: loadConfig() rewrites that file, and secrets
// must never flow into it.
// Tokens can be obtained with account_login_poc (silver-palace-api-analysis).
// Both sections are optional so a file carrying only one of them still
// parses; each command checks for the section it actually needs.
const AccountAuthSchema = z.object({
  channelToken: z.string().min(1),
  heiToken: z.string().min(1),
  // Optional: defaults to launch.udid from config.yaml.
  udid: z.string().optional(),
  // Optional: restricts authenticated hotupdate probing to these
  // region+plat pairs. Tokens are bound to the issuing device/platform,
  // so probing other combinations only yields empty/failed responses.
  // Omit to probe all known targets.
  hotupdateTargets: z
    .array(
      z.object({
        region: z.string().min(1),
        plat: z.string().min(1),
      }),
    )
    .optional(),
});

const MirrorAuthSchema = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  // PAT for the mirror destination repo (needs release + asset write,
  // i.e. contents write on fine-grained tokens).
  token: z.string().min(1),
});

const ConfigAuthFileSchema = z.object({
  account: AccountAuthSchema.optional(),
  mirror: MirrorAuthSchema.optional(),
});

type ConfigAuthFile = z.infer<typeof ConfigAuthFileSchema>;

export interface AccountAuth {
  readonly channelToken: string;
  readonly heiToken: string;
  readonly udid?: string;
  readonly hotupdateTargets?: ReadonlyArray<{ readonly region: string; readonly plat: string }>;
}

export interface MirrorAuth {
  readonly owner: string;
  readonly repo: string;
  readonly token: string;
}

export const CONFIG_AUTH_PATH = path.resolve('config/config_auth.yaml');

async function parseConfigAuthFile(configPath: string): Promise<ConfigAuthFile | null> {
  const file = Bun.file(configPath);
  if (!(await file.exists())) return null;
  try {
    const rawText = await file.text();
    return ConfigAuthFileSchema.parse(rawText.trim() === '' ? {} : YAML.parse(rawText));
  } catch (error) {
    logger.warn(`failed to parse auth config ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

// Returns null (instead of throwing) when the file is absent or invalid so
// that authenticated archiving is skipped without failing the whole run.
export async function loadAccountAuth(configPath: string = CONFIG_AUTH_PATH): Promise<AccountAuth | null> {
  const parsed = await parseConfigAuthFile(configPath);
  const account = parsed?.account;
  if (account === undefined) return null;
  return {
    channelToken: account.channelToken,
    heiToken: account.heiToken,
    ...(account.udid !== undefined ? { udid: account.udid } : {}),
    ...(account.hotupdateTargets !== undefined ? { hotupdateTargets: account.hotupdateTargets } : {}),
  };
}

export async function loadMirrorAuth(configPath: string = CONFIG_AUTH_PATH): Promise<MirrorAuth | null> {
  const parsed = await parseConfigAuthFile(configPath);
  const mirror = parsed?.mirror;
  if (mirror === undefined) return null;
  return { owner: mirror.owner, repo: mirror.repo, token: mirror.token };
}
