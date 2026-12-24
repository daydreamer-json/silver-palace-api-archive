import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import PQueue from 'p-queue';
import { AccountApi } from './api/account.js';
import { GameApi, REDACTED } from './api/game.js';
import { LaunchServerApi } from './api/launchServer.js';
import { launchServer as launchServerSchemas } from './api/schemas/index.js';
import type { Config } from './config.js';
import { loadAccountAuth } from './configAuth.js';
import { collectNoticeFileUrls, downloadRawFile, saveSnapshot } from './io.js';
import logger from './logger.js';
import { discoverAndEnqueueMirror } from './mirrorDiscovery.js';
import { decryptAes192Cbc } from './lys.js';

export interface ArchiverOptions {
  readonly outputDir: string;
}

interface ManifestTarget {
  readonly ref: launchServerSchemas.ManifestRef;
  readonly nodes: readonly string[];
}

function md5Hex(data: Buffer): string {
  return createHash('md5').update(data).digest('hex');
}

function authSkipWarn(message: string): void {
  logger.warn(`queryversionres-auth skipped: ${message}`);
}

function compareVersionsDesc(a: string, b: string): number {
  const partsA = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const partsB = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < length; i++) {
    const diff = (partsB[i] ?? 0) - (partsA[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

const CLIENT_URL_CATEGORY = 'api/game/globalurlsvr/query_client_url';
const HOTUPDATE_PLATS = ['Win64', 'Android', 'IOS'] as const;
// HotUpdateUrl is read from the query_client_url latest snapshot (see
// collectHotUpdateTargets); only the area -> region mapping lives here.
// The overseas areas share one backend (fuzz-verified), so ASIA represents glb_release.
const HOTUPDATE_TARGETS = [
  { area: 'ASIA', region: 'glb_release' },
  { area: 'CN', region: 'cn_release' },
] as const;
// Notice hosts per area from query_client_url. The four overseas areas
// currently share one backend/content, CN is a separate backend.
const NOTICE_AREAS = ['ASIA', 'EU', 'NA', 'HMT', 'CN'] as const;

function extractHotUpdateUrl(value: unknown, area: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const rsp: unknown = (value as { rsp?: unknown }).rsp;
  if (typeof rsp !== 'object' || rsp === null) return undefined;
  const data: unknown = (rsp as { Data?: unknown }).Data;
  if (typeof data !== 'object' || data === null) return undefined;
  const urls: unknown = (data as { urls?: unknown }).urls;
  if (typeof urls !== 'object' || urls === null) return undefined;
  const areaEntry: unknown = (urls as Record<string, unknown>)[area];
  if (typeof areaEntry !== 'object' || areaEntry === null) return undefined;
  const areaUrls: unknown = (areaEntry as { urls?: unknown }).urls;
  if (typeof areaUrls !== 'object' || areaUrls === null) return undefined;
  const hotUpdateUrl: unknown = (areaUrls as { HotUpdateUrl?: unknown }).HotUpdateUrl;
  return typeof hotUpdateUrl === 'string' && hotUpdateUrl !== '' ? hotUpdateUrl : undefined;
}

function extractAnnouncementUrl(value: unknown, area: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const rsp: unknown = (value as { rsp?: unknown }).rsp;
  if (typeof rsp !== 'object' || rsp === null) return undefined;
  const data: unknown = (rsp as { Data?: unknown }).Data;
  if (typeof data !== 'object' || data === null) return undefined;
  const urls: unknown = (data as { urls?: unknown }).urls;
  if (typeof urls !== 'object' || urls === null) return undefined;
  const areaEntry: unknown = (urls as Record<string, unknown>)[area];
  if (typeof areaEntry !== 'object' || areaEntry === null) return undefined;
  const areaUrls: unknown = (areaEntry as { urls?: unknown }).urls;
  if (typeof areaUrls !== 'object' || areaUrls === null) return undefined;
  const announcementUrl: unknown = (areaUrls as { AnnouncementUrl?: unknown }).AnnouncementUrl;
  return typeof announcementUrl === 'string' && announcementUrl !== '' ? announcementUrl : undefined;
}

function extractVersionCurrent(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const rsp: unknown = (value as { rsp?: unknown }).rsp;
  if (typeof rsp !== 'object' || rsp === null) return undefined;
  const version: unknown = (rsp as { version?: unknown }).version;
  if (typeof version !== 'object' || version === null) return undefined;
  const current: unknown = (version as { current?: unknown }).current;
  return typeof current === 'string' && current !== '' ? current : undefined;
}

export class Archiver {
  private readonly queue: PQueue;

  public constructor(
    private readonly config: Config,
    private readonly options: ArchiverOptions,
  ) {
    this.queue = new PQueue({ concurrency: config.threadCount.network });
  }

  public async run(): Promise<void> {
    const { outputDir } = this.options;
    const api = new LaunchServerApi(this.config);
    const gameApi = new GameApi(this.config);

    const localization = await api.localizationGetCurrentVersion();
    const localizationSaved = await saveSnapshot({
      outputDir,
      category: 'api/launchServer/v2/localization/getCurrentVersion',
      req: localization.req,
      rsp: localization.rsp,
    });
    logger.info(`api/launchServer/v2/localization/getCurrentVersion: wrote=${String(localizationSaved.wrote)}`);
    await this.archiveLocalization(localization.rsp);

    const checkUpdate = await api.launchCheckUpdate();
    const checkUpdateSaved = await saveSnapshot({
      outputDir,
      category: 'api/launchServer/v2/launch/checkUpdate',
      req: checkUpdate.req,
      rsp: checkUpdate.rsp,
    });
    logger.info(`api/launchServer/v2/launch/checkUpdate: wrote=${String(checkUpdateSaved.wrote)}`);

    const template = await api.templateGetCurrentVersionV2();
    const templateSaved = await saveSnapshot({
      outputDir,
      category: 'api/launchServer/v2/template/getCurrentVersionV2',
      req: template.req,
      rsp: template.rsp,
      ignoreKeys: ['serverCurrentTimeMs'],
    });
    logger.info(`api/launchServer/v2/template/getCurrentVersionV2: wrote=${String(templateSaved.wrote)}`);

    const gameData = await api.launchGetGameDataV7();
    const gameDataSaved = await saveSnapshot({
      outputDir,
      category: 'api/launchServer/v2/launch/getGameDataV7',
      req: gameData.req,
      rsp: gameData.rsp,
      rollbackField: 'launchGameParams',
    });
    logger.info(`api/launchServer/v2/launch/getGameDataV7: wrote=${String(gameDataSaved.wrote)}`);

    const diffGameDatas = await this.archiveDiffGameData(api, gameData.rsp.version?.current);

    const changelog = await api.launchGetLaunchChangelog();
    const changelogSaved = await saveSnapshot({
      outputDir,
      category: 'api/launchServer/v2/launch/getLaunchChangelog',
      req: changelog.req,
      rsp: changelog.rsp,
    });
    logger.info(`api/launchServer/v2/launch/getLaunchChangelog: wrote=${String(changelogSaved.wrote)}`);

    const mainPackage = await api.launchGetMainPackageManifestV7();
    const mainPackageSaved = await saveSnapshot({
      outputDir,
      category: 'api/launchServer/v2/launch/getMainPackageManifestV7',
      req: mainPackage.req,
      rsp: mainPackage.rsp,
    });
    logger.info(`api/launchServer/v2/launch/getMainPackageManifestV7: wrote=${String(mainPackageSaved.wrote)}`);

    await this.archiveClientUrl(gameApi);
    await this.archiveNotices(gameApi);
    await this.archiveHotUpdates(gameApi, gameData.rsp.version?.current);
    await this.archiveHotUpdatesAuth(gameApi, gameData.rsp.version?.current);

    await this.archiveManifests(gameData.rsp, mainPackage.rsp, diffGameDatas);

    // Queue heavy binaries (package zip chunks, hotfix zips) for the mirror
    // command. Discovery re-scans the stored manifests/decrypted files and
    // dedupes against the queue + mirrored records, so a failure here only
    // delays mirroring until the next run.
    try {
      const queued = await discoverAndEnqueueMirror(outputDir);
      logger.info(`mirror queue: added=${String(queued)}`);
    } catch (error) {
      logger.warn(`mirror discovery failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Probe every known old version (ak-endfield style): only versions that
  // still offer a diffManifest produce a new snapshot, so bases outside the
  // server's incremental window never accumulate duplicate snapshots.
  private async archiveDiffGameData(
    api: LaunchServerApi,
    currentVersion: string | undefined,
  ): Promise<launchServerSchemas.GameData[]> {
    const versions = await this.collectKnownBaseVersions(currentVersion);
    logger.info(`api/launchServer/v2/launch/getGameDataV7 diff probe: ${String(versions.length)} known base versions`);

    const results: launchServerSchemas.GameData[] = [];
    for (const baseVersion of versions) {
      try {
        const diffGameData = await api.launchGetGameDataV7(baseVersion);
        const diffManifest = diffGameData.rsp.diffManifest;
        if (diffManifest === undefined || diffManifest === null) {
          logger.info(`api/launchServer/v2/launch/getGameDataV7 diff baseVersion=${baseVersion}: no diffManifest`);
          continue;
        }
        const saved = await saveSnapshot({
          outputDir: this.options.outputDir,
          category: `api/launchServer/v2/launch/getGameDataV7/diff/${baseVersion}`,
          req: diffGameData.req,
          rsp: diffGameData.rsp,
          rollbackField: 'launchGameParams',
        });
        logger.info(
          `api/launchServer/v2/launch/getGameDataV7 diff baseVersion=${baseVersion}: wrote=${String(saved.wrote)} diff=${diffManifest.manifestFileUrl}`,
        );
        results.push(diffGameData.rsp);
      } catch (error) {
        logger.warn(
          `getGameDataV7 diff probe failed baseVersion=${baseVersion}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return results;
  }

  private async archiveClientUrl(api: GameApi): Promise<void> {
    try {
      const clientUrl = await api.queryClientUrl();
      // Data.area is the server's guess of the caller's region from the
      // source IP, so it flips between local runs and CI runners (e.g.
      // ASIA vs NA) and would churn a new snapshot on every flip. Drop it;
      // the per-area URL map below it is the stable, meaningful payload.
      if (clientUrl.rsp.Data !== undefined && clientUrl.rsp.Data !== null) {
        delete clientUrl.rsp.Data.area;
      }
      const saved = await saveSnapshot({
        outputDir: this.options.outputDir,
        category: CLIENT_URL_CATEGORY,
        req: clientUrl.req,
        rsp: clientUrl.rsp,
      });
      logger.info(`${CLIENT_URL_CATEGORY}: wrote=${String(saved.wrote)}`);
    } catch (error) {
      logger.warn(`query_client_url failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Archive the notice list per area. The endpoint is unauthenticated and
  // deterministic, so saveSnapshot dedupe works as-is. language/showPosition
  // are omitted by the API client (see NOTICE_PARAMS in api/game.ts).
  private async archiveNotices(api: GameApi): Promise<void> {
    const targets = await this.collectNoticeTargets();
    if (targets.length === 0) {
      logger.warn('notice skipped: no AnnouncementUrl found in query_client_url latest');
      return;
    }
    for (const target of targets) {
      try {
        const result = await api.notice(target.baseUrl);
        if (result.rsp.code !== 20000) {
          logger.warn(`notice area=${target.area}: unexpected code ${String(result.rsp.code)}`);
          continue;
        }
        const category = `api/game/notice/${target.area}`;
        const saved = await saveSnapshot({
          outputDir: this.options.outputDir,
          category,
          req: result.req,
          rsp: result.rsp,
        });
        const notices = result.rsp.ret?.data?.length ?? 0;
        logger.info(`${category}: wrote=${String(saved.wrote)} notices=${String(notices)}`);
      } catch (error) {
        logger.warn(`notice failed area=${target.area}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await this.archiveNoticeFiles();
  }

  // Archive static files linked from notices (PDFs and other standalone
  // files) into raw/, so the pages viewer can link to the archived copy
  // instead of the origin. HTML pages are skipped by isStaticFileUrl.
  // Snapshot histories already on disk are scanned too, so files linked only
  // from older notices are picked up on the next run.
  private async archiveNoticeFiles(): Promise<void> {
    const urls = new Set<string>();
    for (const area of NOTICE_AREAS) {
      const dir = path.join(this.options.outputDir, 'api/game/notice', area);
      const historyDir = path.join(dir, 'history');
      let historyFiles: string[] = [];
      try {
        historyFiles = (await readdir(historyDir)).filter((name) => name.endsWith('.json') && name !== 'index.json');
      } catch {
        historyFiles = [];
      }
      const files = [path.join(dir, 'latest.json'), ...historyFiles.map((name) => path.join(historyDir, name))];
      for (const file of files) {
        if (!(await Bun.file(file).exists())) continue;
        try {
          const snapshot = (await Bun.file(file).json()) as unknown;
          for (const url of collectNoticeFileUrls(snapshot)) urls.add(url);
        } catch (error) {
          logger.warn(`notice file scan failed: ${file}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    logger.info(`notice static files: ${String(urls.size)} unique links`);
    await Promise.all(
      [...urls].map(async (url) =>
        this.queue.add(async () => {
          try {
            const downloaded = await downloadRawFile(url, this.options.outputDir, {
              userAgent: this.config.network.userAgent.minimum,
              timeout: this.config.network.timeout,
              retryCount: this.config.network.retryCount,
            });
            logger.info(`notice file: ${downloaded.isWrote ? 'downloaded' : 'exists'} ${url}`);
          } catch (error) {
            logger.warn(`notice file failed: ${url}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }),
      ),
    );
  }

  private async collectNoticeTargets(): Promise<Array<{ area: string; baseUrl: string }>> {
    const latestPath = path.join(this.options.outputDir, CLIENT_URL_CATEGORY, 'latest.json');
    if (!(await Bun.file(latestPath).exists())) return [];
    let latest: unknown;
    try {
      latest = (await Bun.file(latestPath).json()) as unknown;
    } catch (error) {
      logger.warn(
        `failed to read query_client_url latest from ${latestPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
    const targets: Array<{ area: string; baseUrl: string }> = [];
    for (const area of NOTICE_AREAS) {
      const baseUrl = extractAnnouncementUrl(latest, area);
      if (baseUrl === undefined) {
        logger.warn(`query_client_url latest has no AnnouncementUrl for area=${area}`);
        continue;
      }
      targets.push({ area, baseUrl: baseUrl.replace(/\/+$/, '') });
    }
    return targets;
  }

  // Probe every known game version (from getGameDataV7 history + current) on both
  // hotupdate backends. Only responses that actually offer a patch are stored;
  // versions without a registered patch return Data:[] and are logged only, so
  // empty categories never accumulate.
  private async archiveHotUpdates(api: GameApi, currentVersion: string | undefined): Promise<void> {
    const targets = await this.collectHotUpdateTargets();
    if (targets.length === 0) {
      logger.warn('queryversionres skipped: no HotUpdateUrl found in query_client_url latest');
      return;
    }
    const versions = await this.collectKnownBaseVersions(currentVersion, true);
    logger.info(
      `api/game/hotupdate/queryversionres probe: ${String(versions.length)} known versions x ${String(targets.length)} regions x ${String(HOTUPDATE_PLATS.length)} plats`,
    );

    for (const target of targets) {
      for (const plat of HOTUPDATE_PLATS) {
        for (const ver of versions) {
          try {
            const result = await api.queryVersionRes({ baseUrl: target.baseUrl, region: target.region, plat, ver });
            const data = result.rsp.Data;
            if (result.rsp.ReqResult !== 'OK' || data === undefined || data === null || data.length === 0) {
              logger.info(
                `queryversionres region=${target.region} plat=${plat} ver=${ver}: no patch (ReqResult=${result.rsp.ReqResult ?? ''})`,
              );
              continue;
            }
            const category = `api/game/hotupdate/queryversionres/${target.region}/${plat}/${ver}`;
            const saved = await saveSnapshot({
              outputDir: this.options.outputDir,
              category,
              req: result.req,
              rsp: result.rsp,
            });
            logger.info(`${category}: wrote=${String(saved.wrote)}`);
          } catch (error) {
            logger.warn(
              `queryversionres failed region=${target.region} plat=${plat} ver=${ver}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
    }
  }

  // Authenticated hotupdate manifest: with valid login tokens queryversionres
  // returns the full manifest (all versions' zips) regardless of ver within a
  // known series, so probing the current version once per region/plat is
  // enough. Tokens come from config_auth.yaml (gitignored / CI secret) and are
  // renewed via fetchCurrentToken (sliding 30-day expiry). Any failure here
  // only skips this section; the rest of the archive must not be affected.
  private async archiveHotUpdatesAuth(api: GameApi, currentVersion: string | undefined): Promise<void> {
    if (currentVersion === undefined) {
      authSkipWarn('no current game version from getGameDataV7');
      return;
    }
    const auth = await loadAccountAuth();
    if (auth === null) {
      logger.info('queryversionres-auth skipped: config/config_auth.yaml not found');
      return;
    }
    const targets = await this.collectHotUpdateTargets();
    if (targets.length === 0) {
      authSkipWarn('no HotUpdateUrl found in query_client_url latest');
      return;
    }

    let channelToken: string;
    let heiToken: string;
    try {
      const tokens = await new AccountApi(this.config, auth).fetchCurrentToken();
      if (
        tokens.loginStatus !== 'LOGIN_SUCCESS' ||
        tokens.channelToken === undefined ||
        tokens.heiToken === undefined
      ) {
        authSkipWarn(`fetchCurrentToken did not return usable tokens (loginStatus=${tokens.loginStatus ?? ''})`);
        return;
      }
      channelToken = tokens.channelToken;
      heiToken = tokens.heiToken;
      logger.info(`queryversionres-auth: tokens renewed (expireTime=${String(tokens.expireTime ?? '')})`);
    } catch (error) {
      authSkipWarn(`fetchCurrentToken failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    const udid = auth.udid ?? this.config.launch.udid;
    // Tokens are bound to the issuing device/platform, so probing other
    // region/plat combinations only yields empty or failed responses (and
    // needless failed requests). Restrict to the configured pairs if given.
    const requested = auth.hotupdateTargets;
    const pairs = targets.flatMap((target) => {
      const plats =
        requested === undefined
          ? HOTUPDATE_PLATS
          : [...new Set(requested.filter((pair) => pair.region === target.region).map((pair) => pair.plat))];
      return plats.map((plat) => ({ target, plat }));
    });
    if (pairs.length === 0) {
      authSkipWarn('no hotupdate target matches config_auth hotupdateTargets');
      return;
    }
    logger.info(`queryversionres-auth probe: ${pairs.map((pair) => `${pair.target.region}/${pair.plat}`).join(', ')}`);
    // Known version series differ per plat (verified 2026-12-15): Win64 uses
    // 1.0.1.*, Android/IOS use 1.0.0.*. Try the versions known from
    // getGameDataV7 history newest-first until a manifest comes back; within
    // a known series any fourth segment hits (and unknown series always
    // miss), so one probe per distinct series prefix is enough.
    const knownVersions = await this.collectKnownBaseVersions(currentVersion, true);
    const verCandidates: string[] = [];
    const seenSeries = new Set<string>();
    for (const ver of knownVersions) {
      const series = ver.split('.').slice(0, 3).join('.');
      if (!seenSeries.has(series)) {
        seenSeries.add(series);
        verCandidates.push(ver);
      }
    }
    if (verCandidates.length === 0) verCandidates.push(currentVersion);
    logger.info(`queryversionres-auth ver candidates: ${verCandidates.join(', ')}`);
    for (const { target, plat } of pairs) {
      try {
        let result: Awaited<ReturnType<GameApi['queryVersionResAuth']>> | undefined;
        let hitVer: string | undefined;
        for (const ver of verCandidates) {
          const candidate = await api.queryVersionResAuth({
            baseUrl: target.baseUrl,
            region: target.region,
            plat,
            ver,
            udid,
            channelToken,
            heiToken,
          });
          const candidateData = candidate.rsp.Data;
          if (
            candidate.rsp.ReqResult === 'OK' &&
            candidateData !== undefined &&
            candidateData !== null &&
            candidateData.length > 0
          ) {
            result = candidate;
            hitVer = ver;
            break;
          }
        }
        if (result === undefined || hitVer === undefined) {
          logger.info(
            `queryversionres-auth region=${target.region} plat=${plat}: no manifest (tried ver=${verCandidates.join(',')})`,
          );
          continue;
        }
        const data = result.rsp.Data ?? [];
        // Ext carries the account's sdkUid ("userid:<sdkUid>"); never archive it.
        if (typeof result.rsp.Ext === 'string') {
          result.rsp.Ext = result.rsp.Ext.replace(/^userid:.*$/, `userid:${REDACTED}`);
        }
        const category = `api/game/hotupdate/queryversionres-auth/${target.region}/${plat}`;
        const saved = await saveSnapshot({
          outputDir: this.options.outputDir,
          category,
          req: result.req,
          rsp: result.rsp,
        });
        logger.info(`${category}: wrote=${String(saved.wrote)} manifestVer=${data[0]?.ver ?? ''} reqVer=${hitVer}`);
      } catch (error) {
        logger.warn(
          `queryversionres-auth failed region=${target.region} plat=${plat}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async collectHotUpdateTargets(): Promise<Array<{ region: string; baseUrl: string }>> {
    const latestPath = path.join(this.options.outputDir, CLIENT_URL_CATEGORY, 'latest.json');
    if (!(await Bun.file(latestPath).exists())) return [];
    let latest: unknown;
    try {
      latest = (await Bun.file(latestPath).json()) as unknown;
    } catch (error) {
      logger.warn(
        `failed to read query_client_url latest from ${latestPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
    const targets: Array<{ region: string; baseUrl: string }> = [];
    for (const target of HOTUPDATE_TARGETS) {
      const baseUrl = extractHotUpdateUrl(latest, target.area);
      if (baseUrl === undefined) {
        logger.warn(`query_client_url latest has no HotUpdateUrl for area=${target.area}`);
        continue;
      }
      targets.push({ region: target.region, baseUrl: baseUrl.replace(/\/+$/, '') });
    }
    return targets;
  }

  private async collectKnownBaseVersions(
    currentVersion: string | undefined,
    includeCurrent = false,
  ): Promise<string[]> {
    const dir = path.join(this.options.outputDir, 'api/launchServer/v2/launch/getGameDataV7');
    const files: string[] = [];
    const latestPath = path.join(dir, 'latest.json');
    if (await Bun.file(latestPath).exists()) files.push(latestPath);

    const historyDir = path.join(dir, 'history');
    if (await Bun.file(path.join(historyDir, 'index.json')).exists()) {
      for await (const name of new Bun.Glob('*.json').scan({ cwd: historyDir, onlyFiles: true })) {
        if (name !== 'index.json') files.push(path.join(historyDir, name));
      }
    }

    const versions = new Set<string>();
    for (const file of files) {
      try {
        const current = extractVersionCurrent((await Bun.file(file).json()) as unknown);
        if (current !== undefined) versions.add(current);
      } catch (error) {
        logger.warn(
          `failed to read known version from ${file}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (currentVersion !== undefined) {
      if (includeCurrent) versions.add(currentVersion);
      else versions.delete(currentVersion);
    }
    return [...versions].toSorted(compareVersionsDesc);
  }

  // localization/getCurrentVersion only returns a CDN URL to the translations
  // XML. The file body is the base64-encoded AES-192-CBC ciphertext itself
  // (no JSON encryptData envelope like the manifests), so decoding the whole
  // body and decrypting with the same key/IV yields the plaintext XML,
  // stored next to the encrypted download as <name>.dec.xml under raw/.
  private async archiveLocalization(rsp: launchServerSchemas.Localization): Promise<void> {
    const url = rsp.cdnUrl;
    if (url === undefined || url === '') {
      logger.warn('localization xml skipped: no cdnUrl in getCurrentVersion response');
      return;
    }
    try {
      const downloaded = await downloadRawFile(url, this.options.outputDir, {
        userAgent: this.config.network.userAgent.minimum,
        timeout: this.config.network.timeout,
        retryCount: this.config.network.retryCount,
      });
      if (!(await Bun.file(downloaded.localPath).exists())) {
        logger.warn(`localization xml not found: ${url}`);
        return;
      }
      const derivedPath = downloaded.localPath.endsWith('.xml')
        ? `${downloaded.localPath.slice(0, -'.xml'.length)}.dec.xml`
        : `${downloaded.localPath}.dec.xml`;
      if (await Bun.file(derivedPath).exists()) {
        logger.info(`localization dec exists: ${path.basename(derivedPath)}`);
        return;
      }
      const rawText = Buffer.from(await Bun.file(downloaded.localPath).arrayBuffer()).toString('utf8');
      const decrypted = decryptAes192Cbc(this.config, Buffer.from(rawText, 'base64'));
      await Bun.write(derivedPath, decrypted);
      logger.info(`localization decrypted: ${path.basename(derivedPath)}`);
    } catch (error) {
      logger.warn(`localization xml archive failed: ${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async archiveManifests(
    gameData: launchServerSchemas.GameData,
    mainPackage: launchServerSchemas.MainPackageManifest,
    diffGameDatas: readonly launchServerSchemas.GameData[] = [],
  ): Promise<void> {
    const byUrl = new Map<string, { ref: launchServerSchemas.ManifestRef; nodes: Set<string> }>();
    const add = (ref: launchServerSchemas.ManifestRef, nodes: readonly string[]): void => {
      const existing = byUrl.get(ref.manifestFileUrl);
      if (existing === undefined) {
        byUrl.set(ref.manifestFileUrl, { ref, nodes: new Set(nodes) });
      } else {
        for (const node of nodes) existing.nodes.add(node);
      }
    };
    add(gameData.fullPackageManifest, gameData.mainPackageCdnNodes);
    add(gameData.fileListManifest, gameData.mainPackageCdnNodes);
    if (gameData.diffManifest !== undefined && gameData.diffManifest !== null) {
      add(gameData.diffManifest, gameData.mainPackageCdnNodes);
    }
    add(mainPackage.mainPackageManifest, mainPackage.mainPackageCdnNodes);
    for (const diffGameData of diffGameDatas) {
      if (diffGameData.diffManifest !== undefined && diffGameData.diffManifest !== null) {
        add(diffGameData.diffManifest, diffGameData.mainPackageCdnNodes);
      }
    }

    const targets: ManifestTarget[] = [...byUrl.values()].map(({ ref, nodes }) => ({ ref, nodes: [...nodes] }));
    await Promise.all(
      targets.map(async (target) => {
        await this.queue.add(async () => this.archiveManifest(target));
      }),
    );
  }

  private async archiveManifest(target: ManifestTarget): Promise<void> {
    const { ref, nodes } = target;
    let rawPath: string | undefined;
    for (const node of nodes) {
      const url = `${node.replace(/\/+$/, '')}/${ref.manifestFileUrl.replace(/^\/+/, '')}`;
      const downloaded = await downloadRawFile(url, this.options.outputDir, {
        userAgent: this.config.network.userAgent.minimum,
        timeout: this.config.network.timeout,
        retryCount: this.config.network.retryCount,
      });
      if (await Bun.file(downloaded.localPath).exists()) {
        rawPath = downloaded.localPath;
        break;
      }
      logger.warn(`manifest not found on node: ${url}`);
    }
    if (rawPath === undefined) {
      logger.warn(`manifest skipped (no node succeeded): ${ref.manifestFileUrl}`);
      return;
    }

    const rawBytes = Buffer.from(await Bun.file(rawPath).arrayBuffer());
    const actualMd5 = md5Hex(rawBytes);
    if (actualMd5 !== ref.manifestFileMd5) {
      logger.warn(`manifest md5 mismatch: ${ref.manifestFileUrl} got=${actualMd5} expected=${ref.manifestFileMd5}`);
    }

    const derivedPath = rawPath.endsWith('.json')
      ? `${rawPath.slice(0, -'.json'.length)}.dec.json`
      : `${rawPath}.dec.json`;
    if (await Bun.file(derivedPath).exists()) {
      logger.info(`manifest dec exists: ${path.basename(derivedPath)}`);
      return;
    }

    try {
      const envelope: unknown = JSON.parse(rawBytes.toString('utf8'));
      const encryptData =
        typeof envelope === 'object' && envelope !== null && 'encryptData' in envelope
          ? (envelope as { encryptData: unknown }).encryptData
          : undefined;
      if (typeof encryptData !== 'string') {
        logger.warn(`manifest has no encryptData string: ${rawPath}`);
        return;
      }
      const decrypted = decryptAes192Cbc(this.config, Buffer.from(encryptData, 'base64'));
      const parsed: unknown = JSON.parse(decrypted.toString('utf8'));
      await Bun.write(derivedPath, JSON.stringify(parsed, null, 2));
      logger.info(`manifest decrypted: ${path.basename(derivedPath)}`);
    } catch (error) {
      logger.warn(`manifest dec failed: ${rawPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
