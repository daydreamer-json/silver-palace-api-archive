import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import logger from './logger.js';

// Account tokens live in config/config_auth.yaml (gitignored; supplied in CI
// via the CONFIG_AUTH_YAML secret). Deliberately separate from config.yaml:
// loadConfig() rewrites that file, and secrets must never flow into it.
// Tokens can be obtained with account_login_poc (silver-palace-api-analysis).
const AccountAuthFileSchema = z.object({
  account: z.object({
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
  }),
});

export interface AccountAuth {
  readonly channelToken: string;
  readonly heiToken: string;
  readonly udid?: string;
  readonly hotupdateTargets?: ReadonlyArray<{ readonly region: string; readonly plat: string }>;
}

export const CONFIG_AUTH_PATH = path.resolve('config/config_auth.yaml');

// Returns null (instead of throwing) when the file is absent or invalid so
// that authenticated archiving is skipped without failing the whole run.
export async function loadAccountAuth(configPath: string = CONFIG_AUTH_PATH): Promise<AccountAuth | null> {
  const file = Bun.file(configPath);
  if (!(await file.exists())) {
    return null;
  }
  let parsed: z.infer<typeof AccountAuthFileSchema>;
  try {
    const rawText = await file.text();
    parsed = AccountAuthFileSchema.parse(rawText.trim() === '' ? {} : YAML.parse(rawText));
  } catch (error) {
    logger.warn(
      `failed to parse account auth config ${configPath}: ${error instanceof Error ? error.message : String(error)}; skipping authenticated archive`,
    );
    return null;
  }
  return {
    channelToken: parsed.account.channelToken,
    heiToken: parsed.account.heiToken,
    ...(parsed.account.udid !== undefined ? { udid: parsed.account.udid } : {}),
    ...(parsed.account.hotupdateTargets !== undefined ? { hotupdateTargets: parsed.account.hotupdateTargets } : {}),
  };
}
