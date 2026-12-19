import { createHash, randomUUID } from 'node:crypto';
import { statfsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from './config.js';
import type { MirrorAuth } from './configAuth.js';
import {
  GitHubApiError,
  nextReleaseTag,
  parseReleaseTag,
  type ReleaseAssetInfo,
  type ReleaseClient,
  type ReleaseInfo,
} from './githubReleases.js';
import { GitHubReleasesClient } from './githubReleases.js';
import logger from './logger.js';
import {
  MIRRORED_FILE,
  QUEUE_FILE,
  assetNameForEntry,
  decompressZstdBytes,
  loadMirrorState,
  mergeMirrorStates,
  mirroredMirrorUrlTag,
  mirrorDir,
  parseMirroredJson,
  parseQueueJson,
  saveMirrorState,
  type MirrorQueueEntry,
  type MirrorState,
  type MirroredEntry,
} from './mirrorState.js';

export const MAX_ASSET_SIZE_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_ASSETS_PER_RELEASE = 1000;
export const VERIFIED_RELEASE_COUNT = 3;
const UPLOAD_ATTEMPTS = 3;
const PUSH_ATTEMPTS = 3;
const STATE_BRANCH = 'archive';

export interface DownloadedFile {
  readonly bytes: number;
  readonly md5: string;
}

export type DownloadFn = (entry: MirrorQueueEntry, destPath: string) => Promise<DownloadedFile>;

export interface MirrorUploaderOptions {
  readonly outputDir: string;
  readonly limit?: number | undefined;
  readonly maxMinutes?: number | undefined;
  readonly github?: ReleaseClient | undefined;
  readonly download?: DownloadFn | undefined;
  // Set false to only write state files locally (used by tests). Default:
  // commit + push the state files to the archive branch at the end of run().
  readonly pushState?: boolean | undefined;
}

export async function downloadAndVerifyFile(url: string, destPath: string, userAgent: string): Promise<DownloadedFile> {
  await mkdir(path.dirname(destPath), { recursive: true });
  const response = await fetch(url, { headers: { 'User-Agent': userAgent } });
  if (!response.ok || response.body === null) {
    throw new Error(`download ${url} -> ${response.status}`);
  }
  const hash = createHash('md5');
  let bytes = 0;
  const handle = await Bun.file(destPath).writer();
  try {
    const body = response.body as unknown as AsyncIterable<Uint8Array>;
    for await (const chunk of body) {
      const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      hash.update(buf);
      bytes += buf.length;
      handle.write(buf);
    }
  } finally {
    await handle.end();
  }
  return { bytes, md5: hash.digest('hex') };
}

function basenameOfUrl(url: string): string {
  try {
    return new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? url;
  } catch {
    return url.split('/').at(-1) ?? url;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function gitOutput(root: string, args: readonly string[]): Promise<string> {
  const proc = Bun.spawn(['git', '-C', root, ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed (exit ${exitCode}): ${stderr.trim()}`);
  }
  return stdout;
}

async function gitBytes(root: string, args: readonly string[]): Promise<Uint8Array> {
  const proc = Bun.spawn(['git', '-C', root, ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
  if (exitCode !== 0) throw new Error(`git ${args.join(' ')} failed (exit ${exitCode})`);
  return new Uint8Array(stdout);
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join('/');
}

async function loadUpstreamState(root: string, outputDir: string): Promise<MirrorState> {
  const relMirror = toPosixPath(path.relative(root, mirrorDir(outputDir)));
  const load = async (file: string, parse: (text: string) => MirrorQueueEntry[] | MirroredEntry[]) => {
    try {
      const bytes = await gitBytes(root, ['show', `origin/${STATE_BRANCH}:${relMirror}/${file}`]);
      return parse(await decompressZstdBytes(bytes));
    } catch {
      return [];
    }
  };
  const queue = (await load(QUEUE_FILE, parseQueueJson)) as MirrorQueueEntry[];
  const mirrored = (await load(MIRRORED_FILE, parseMirroredJson)) as MirroredEntry[];
  return { queue, mirrored };
}

// Commits the current on-disk mirror state onto the latest archive branch
// and pushes it. The archive workflow keeps committing while a mirror run
// is in flight, so a plain push would be rejected as non-fast-forward.
// Strategy per attempt: fetch, semantically merge the upstream state files
// with the local ones (completed uploads dropped, archive-side queue
// additions kept), reset HEAD to the upstream tip, write the merged state,
// commit, and push. Losing this push is harmless: GitHub Releases remains
// the source of truth and the next run reconciles from there. No-op when
// gitRoot is not a git work tree or HEAD is neither detached nor the
// archive branch (protects local main checkouts from accidental commits).
export async function pushMirrorState(
  gitRoot: string,
  outputDir: string,
  completedOrigs: ReadonlySet<string>,
): Promise<boolean> {
  let inside = false;
  try {
    inside = (await gitOutput(gitRoot, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true';
  } catch {
    inside = false;
  }
  if (!inside) {
    logger.info(`mirror state push skipped: ${gitRoot} is not a git work tree`);
    return false;
  }
  const headRef = (await gitOutput(gitRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  if (headRef !== 'HEAD' && headRef !== STATE_BRANCH) {
    logger.warn(
      `mirror state push skipped: HEAD is ${headRef} (expected detached or ${STATE_BRANCH}); state files were updated locally only`,
    );
    return false;
  }
  const relMirror = toPosixPath(path.relative(gitRoot, mirrorDir(outputDir)));
  const status = await gitOutput(gitRoot, ['status', '--porcelain']);
  for (const line of status.split('\n')) {
    if (line.trim() === '') continue;
    const file = line.slice(3).split(' -> ').at(-1) ?? '';
    if (file !== relMirror && !file.startsWith(`${relMirror}/`)) {
      throw new Error(`mirror state push aborted: unexpected dirty file outside ${relMirror}/: ${file}`);
    }
  }

  for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt++) {
    await gitOutput(gitRoot, ['fetch', 'origin', STATE_BRANCH]);
    const local = await loadMirrorState(outputDir);
    const upstream = await loadUpstreamState(gitRoot, outputDir);
    const merged = mergeMirrorStates(local, upstream, completedOrigs);
    const headSha = (await gitOutput(gitRoot, ['rev-parse', 'HEAD'])).trim();
    const upstreamSha = (await gitOutput(gitRoot, ['rev-parse', `origin/${STATE_BRANCH}`])).trim();
    if (headSha !== upstreamSha) {
      await gitOutput(gitRoot, ['reset', '--hard', `origin/${STATE_BRANCH}`]);
    }
    await saveMirrorState(outputDir, merged);
    await gitOutput(gitRoot, ['add', relMirror]);
    const staged = await gitOutput(gitRoot, ['diff', '--cached', '--name-only']);
    if (staged.trim() === '') return true;
    await gitOutput(gitRoot, ['-c', 'commit.gpgsign=false', 'commit', '-m', '[Auto] Mirror state']);
    try {
      await gitOutput(gitRoot, ['push', 'origin', `HEAD:${STATE_BRANCH}`]);
      logger.info(`mirror state pushed (attempt ${attempt})`);
      return true;
    } catch (error) {
      logger.warn(
        `mirror state push attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  logger.warn('mirror state push failed after retries; next run will reconcile from GitHub Releases');
  return false;
}

export class MirrorUploader {
  private queue: MirrorQueueEntry[] = [];
  private mirrored: MirroredEntry[] = [];
  private readonly snapshotOrigs = new Set<string>();
  private readonly client: ReleaseClient;
  private readonly downloadFn: DownloadFn;
  private tags: string[] = [];
  private activeRelease: ReleaseInfo | null = null;
  private releaseAssets = new Map<string, Map<string, ReleaseAssetInfo>>();
  private rolloverPromise: Promise<void> | null = null;
  private saveChain: Promise<void> = Promise.resolve();
  private tmpDir = '';

  public constructor(
    private readonly config: Config,
    auth: MirrorAuth,
    private readonly options: MirrorUploaderOptions,
  ) {
    this.client = options.github ?? new GitHubReleasesClient(auth.owner, auth.repo, auth.token);
    const userAgent = config.network.userAgent.minimum;
    this.downloadFn = options.download ?? ((entry, dest) => downloadAndVerifyFile(entry.orig, dest, userAgent));
  }

  public async run(): Promise<void> {
    const startedAt = Date.now();
    const maxMinutes = this.options.maxMinutes ?? 300;
    const deadline = startedAt + maxMinutes * 60_000;
    this.tmpDir = path.join(os.tmpdir(), `silver-palace-mirror-${process.pid}`);
    await mkdir(this.tmpDir, { recursive: true });
    try {
      const state = await loadMirrorState(this.options.outputDir);
      this.queue = [...state.queue];
      this.mirrored = [...state.mirrored];
      for (const entry of this.queue) this.snapshotOrigs.add(entry.orig);
      logger.info(`mirror run start: queue=${this.queue.length} mirrored=${this.mirrored.length}`);

      await this.client.ensureRepoHasCommit();
      await this.resolveActiveRelease();
      await this.cleanupCorruptAssets();
      await this.reconcileWithReleases();
      await this.persistState();

      await this.uploadPending(deadline);

      await this.persistState();
      if (this.options.pushState !== false) {
        try {
          const pushed = await pushMirrorState(
            path.dirname(path.resolve(this.options.outputDir)),
            this.options.outputDir,
            this.completedOrigs(),
          );
          if (pushed) {
            const reloaded = await loadMirrorState(this.options.outputDir);
            this.queue = [...reloaded.queue];
            this.mirrored = [...reloaded.mirrored];
          }
        } catch (error) {
          logger.warn(
            `mirror state push failed: ${error instanceof Error ? error.message : String(error)}; state files remain on disk`,
          );
        }
      }
      logger.info(
        `mirror run done: queue=${this.queue.length} mirrored=${this.mirrored.length} elapsedMin=${((Date.now() - startedAt) / 60_000).toFixed(1)}`,
      );
    } finally {
      await rm(this.tmpDir, { recursive: true, force: true });
    }
  }

  private completedOrigs(): Set<string> {
    const queued = new Set(this.queue.map((entry) => entry.orig));
    return new Set([...this.snapshotOrigs].filter((orig) => !queued.has(orig)));
  }

  private async persistState(): Promise<void> {
    const task = this.saveChain.then(() =>
      saveMirrorState(this.options.outputDir, { queue: [...this.queue], mirrored: [...this.mirrored] }),
    );
    this.saveChain = task.catch(() => undefined);
    await task;
  }

  private assetsFor(tag: string): Map<string, ReleaseAssetInfo> {
    let assets = this.releaseAssets.get(tag);
    if (assets === undefined) {
      assets = new Map<string, ReleaseAssetInfo>();
      this.releaseAssets.set(tag, assets);
    }
    return assets;
  }

  private findAsset(name: string): ReleaseAssetInfo | undefined {
    for (const assets of this.releaseAssets.values()) {
      const asset = assets.get(name);
      if (asset !== undefined) return asset;
    }
    return undefined;
  }

  private async resolveActiveRelease(): Promise<void> {
    const releases = await this.client.listReleases();
    this.tags = releases.map((release) => release.tag);
    const relReleases = releases
      .filter((release) => parseReleaseTag(release.tag) !== null)
      .sort((a, b) => (parseReleaseTag(b.tag) ?? -1) - (parseReleaseTag(a.tag) ?? -1));
    let active = relReleases[0];
    if (active === undefined) {
      const tag = nextReleaseTag(this.tags);
      logger.info(`mirror: no releases yet, creating ${tag}`);
      active = await this.client.createRelease(tag);
      this.tags.push(tag);
      relReleases.push(active);
    }
    this.activeRelease = active;
    for (const release of relReleases.slice(0, VERIFIED_RELEASE_COUNT)) {
      const assets = await this.client.listAssets(release.id);
      this.releaseAssets.set(release.tag, new Map(assets.map((asset) => [asset.name, asset])));
    }
    logger.info(
      `mirror: active release ${active.tag} (${this.assetsFor(active.tag).size}/${MAX_ASSETS_PER_RELEASE} assets); verifying ${this.releaseAssets.size} release(s)`,
    );
  }

  private async cleanupCorruptAssets(): Promise<void> {
    const expectedSizes = new Map<string, number>();
    for (const entry of this.queue) {
      if (entry.size > 0 && entry.md5 !== '') expectedSizes.set(assetNameForEntry(entry), entry.size);
    }
    const active = this.activeRelease;
    if (active === null) return;
    const activeAssets = this.assetsFor(active.tag);
    for (const asset of activeAssets.values()) {
      const expected = expectedSizes.get(asset.name);
      const corrupt = asset.state !== 'uploaded' || (expected !== undefined && asset.size !== expected);
      if (!corrupt) continue;
      logger.warn(
        `mirror: deleting corrupt asset ${asset.name} in ${active.tag} (state=${asset.state} size=${asset.size} expected=${expected ?? 'unknown'})`,
      );
      await this.client.deleteAsset(asset.id);
      activeAssets.delete(asset.name);
    }
  }

  private async reconcileWithReleases(): Promise<void> {
    const remaining: MirrorQueueEntry[] = [];
    for (const entry of this.queue) {
      const asset = entry.md5 === '' ? undefined : this.findAsset(assetNameForEntry(entry));
      if (asset !== undefined && asset.state === 'uploaded' && (entry.size === 0 || asset.size === entry.size)) {
        this.mirrored.push({ orig: entry.orig, mirror: asset.browserDownloadUrl });
        logger.info(`mirror: reconciled already-uploaded ${entry.orig} -> ${asset.browserDownloadUrl}`);
      } else {
        remaining.push(entry);
      }
    }
    this.queue = remaining;

    const queueOrigs = new Set(this.queue.map((entry) => entry.orig));
    const seen = new Set<string>();
    const kept: MirroredEntry[] = [];
    for (const record of this.mirrored) {
      if (seen.has(record.orig)) continue;
      seen.add(record.orig);
      if (queueOrigs.has(record.orig)) continue;
      const name = basenameOfUrl(record.mirror);
      const mirrorTag = mirroredMirrorUrlTag(record.mirror);
      const targetAssets =
        mirrorTag !== undefined
          ? this.releaseAssets.get(mirrorTag)
          : this.activeRelease !== null
            ? this.assetsFor(this.activeRelease.tag)
            : undefined;
      if (targetAssets === undefined || targetAssets.has(name)) {
        kept.push(record);
        continue;
      }
      const md5Match = /^([0-9a-f]{32})(\..+)?$/i.exec(name);
      if (md5Match === null) {
        logger.warn(
          `mirror: mirrored asset ${record.mirror} not found in its release and name has no md5; keeping record`,
        );
        kept.push(record);
        continue;
      }
      // shortcut: size unknown for re-queued entries (0 = skip prechecks).
      // Upgrade if size checks matter.
      this.queue.push({ orig: record.orig, size: 0, md5: (md5Match[1] ?? '').toLowerCase() });
      queueOrigs.add(record.orig);
      logger.warn(`mirror: re-queueing mirrored file missing from release: ${record.orig}`);
    }
    this.mirrored = kept;
  }

  private async ensureCapacity(): Promise<ReleaseInfo> {
    if (this.activeRelease === null) throw new Error('mirror: no active release');
    if (this.assetsFor(this.activeRelease.tag).size < MAX_ASSETS_PER_RELEASE) return this.activeRelease;
    if (this.rolloverPromise === null) {
      this.rolloverPromise = (async () => {
        const tag = nextReleaseTag(this.tags);
        logger.info(`mirror: release ${this.activeRelease?.tag} is full, creating ${tag}`);
        const created = await this.client.createRelease(tag);
        this.tags.push(tag);
        this.activeRelease = created;
        this.assetsFor(created.tag);
      })().finally(() => {
        this.rolloverPromise = null;
      });
    }
    await this.rolloverPromise;
    if (this.activeRelease === null) throw new Error('mirror: rollover did not produce a release');
    return this.activeRelease;
  }

  private async uploadWithRetry(name: string, filePath: string, fileSize: number): Promise<ReleaseAssetInfo> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
      const release = await this.ensureCapacity();
      try {
        const asset = await this.client.uploadAsset(release, name, filePath);
        this.assetsFor(release.tag).set(name, asset);
        return asset;
      } catch (error) {
        lastError = error;
        if (error instanceof GitHubApiError && error.status === 422) {
          const assets = await this.client.listAssets(release.id);
          const releaseAssets = this.assetsFor(release.tag);
          for (const asset of assets) releaseAssets.set(asset.name, asset);
          const existing = releaseAssets.get(name);
          if (existing !== undefined && existing.state === 'uploaded' && existing.size === fileSize) {
            return existing;
          }
          if (existing !== undefined) {
            logger.warn(`mirror: deleting conflicting asset ${name} before retry`);
            await this.client.deleteAsset(existing.id);
            releaseAssets.delete(name);
          }
          continue;
        }
        if (error instanceof GitHubApiError && error.status < 500 && error.status !== 429) throw error;
        if (attempt < UPLOAD_ATTEMPTS) await sleep(1000 * 2 ** (attempt - 1));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private markMirrored(orig: string, mirror: string): void {
    this.queue = this.queue.filter((entry) => entry.orig !== orig);
    if (!this.mirrored.some((record) => record.orig === orig)) {
      this.mirrored.push({ orig, mirror });
    }
  }

  private async processEntry(entry: MirrorQueueEntry): Promise<void> {
    const tmpPath = path.join(this.tmpDir, `${randomUUID()}.bin`);
    try {
      if (entry.size >= MAX_ASSET_SIZE_BYTES) {
        logger.error(
          `mirror: skipping ${entry.orig}: size ${entry.size} meets/exceeds the 2GiB asset limit; leaving in queue`,
        );
        return;
      }
      await this.ensureCapacity();
      if (entry.md5 !== '') {
        const known = this.findAsset(assetNameForEntry(entry));
        if (known !== undefined && known.state === 'uploaded' && (entry.size === 0 || known.size === entry.size)) {
          this.markMirrored(entry.orig, known.browserDownloadUrl);
          await this.persistState();
          return;
        }
      }
      if (entry.size > 0) {
        try {
          const stats = statfsSync(this.tmpDir);
          const free = stats.bavail * stats.bsize;
          if (free < entry.size) {
            logger.error(`mirror: skipping ${entry.orig}: not enough free disk (${free} < ${entry.size})`);
            return;
          }
        } catch {
          // statfs unavailable on this platform; the download will fail loudly if disk is full
        }
      }
      const downloaded = await this.downloadFn(entry, tmpPath);
      if (downloaded.bytes >= MAX_ASSET_SIZE_BYTES) {
        logger.error(`mirror: skipping ${entry.orig}: downloaded ${downloaded.bytes} bytes meets/exceeds 2GiB limit`);
        return;
      }
      if (entry.size > 0 && downloaded.bytes !== entry.size) {
        throw new Error(`size mismatch for ${entry.orig}: got ${downloaded.bytes} expected ${entry.size}`);
      }
      if (entry.md5 !== '' && downloaded.md5.toLowerCase() !== entry.md5.toLowerCase()) {
        logger.warn(
          `mirror: md5 mismatch for ${entry.orig}: got ${downloaded.md5} expected ${entry.md5}; uploading with measured md5`,
        );
      }
      const effectiveMd5 = downloaded.md5 !== '' ? downloaded.md5 : entry.md5;
      const name = assetNameForEntry({ orig: entry.orig, md5: effectiveMd5 });
      const existing = this.findAsset(name);
      let asset: ReleaseAssetInfo;
      if (existing !== undefined && existing.state === 'uploaded' && existing.size === downloaded.bytes) {
        asset = existing;
      } else {
        asset = await this.uploadWithRetry(name, tmpPath, downloaded.bytes);
      }
      this.markMirrored(entry.orig, asset.browserDownloadUrl);
      await this.persistState();
      logger.info(`mirror: uploaded ${entry.orig} -> ${asset.browserDownloadUrl} (${downloaded.bytes} bytes)`);
    } catch (error) {
      logger.warn(
        `mirror: upload failed for ${entry.orig}: ${error instanceof Error ? error.message : String(error)} (kept in queue)`,
      );
    } finally {
      await rm(tmpPath, { force: true });
    }
  }

  private async uploadPending(deadline: number): Promise<void> {
    const concurrency = this.config.threadCount.mirror;
    const limit = this.options.limit;
    const pending = [...this.queue];
    const inFlight = new Set<Promise<void>>();
    let started = 0;
    for (const entry of pending) {
      if (limit !== undefined && started >= limit) break;
      if (Date.now() >= deadline) {
        logger.info('mirror: time budget reached, not starting new uploads');
        break;
      }
      while (inFlight.size >= concurrency) {
        await Promise.race(inFlight);
      }
      if (Date.now() >= deadline) {
        logger.info('mirror: time budget reached, not starting new uploads');
        break;
      }
      started++;
      const task = this.processEntry(entry).finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);
    }
    await Promise.all(inFlight);
  }
}
