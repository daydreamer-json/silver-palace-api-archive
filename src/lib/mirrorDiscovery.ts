import path from 'node:path';
import logger from './logger.js';
import type { MirrorQueueEntry } from './mirrorState.js';
import { loadMirrorState, saveMirrorState } from './mirrorState.js';

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function chunkEntries(value: unknown): Array<{ url: string; size: number; md5: string }> {
  const record = asRecord(value);
  const chunks = record?.['chunks'];
  if (!Array.isArray(chunks)) return [];
  const entries: Array<{ url: string; size: number; md5: string }> = [];
  for (const chunk of chunks) {
    const c = asRecord(chunk);
    const url = c?.['url'];
    const size = c?.['size'];
    const md5 = c?.['full_md5'];
    if (typeof url === 'string' && url !== '' && typeof size === 'number' && typeof md5 === 'string' && md5 !== '') {
      entries.push({ url, size, md5 });
    }
  }
  return entries;
}

async function scanHistoryFiles(outputDir: string, patterns: readonly string[]): Promise<string[]> {
  const relPaths: string[] = [];
  for (const pattern of patterns) {
    for await (const rel of new Bun.Glob(pattern).scan({ cwd: outputDir, onlyFiles: true })) {
      if (path.posix.basename(rel) === 'index.json') continue;
      relPaths.push(rel);
    }
  }
  relPaths.sort();
  return relPaths;
}

async function loadSnapshot(outputDir: string, rel: string): Promise<Record<string, unknown> | null> {
  try {
    return asRecord((await Bun.file(path.join(outputDir, rel)).json()) as unknown);
  } catch (error) {
    logger.warn(`mirror discovery: failed to parse ${rel}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

interface ManifestRefInfo {
  readonly manifestFileUrl: string;
  readonly nodes: Set<string>;
}

async function resolveManifestDecPath(
  outputDir: string,
  info: ManifestRefInfo,
): Promise<{ readonly decPath: string; readonly host: string } | null> {
  for (const node of info.nodes) {
    let url: URL;
    try {
      url = new URL(`${node.replace(/\/+$/, '')}/${info.manifestFileUrl.replace(/^\/+/, '')}`);
    } catch {
      continue;
    }
    const rawPath = path.join(outputDir, 'raw', url.hostname, ...url.pathname.split('/').filter(Boolean));
    const decPath = rawPath.endsWith('.json') ? `${rawPath.slice(0, -'.json'.length)}.dec.json` : `${rawPath}.dec.json`;
    if (await Bun.file(decPath).exists()) {
      return { decPath, host: url.hostname };
    }
  }
  return null;
}

async function collectFromGameData(outputDir: string, into: Map<string, MirrorQueueEntry>): Promise<void> {
  const refs = new Map<string, ManifestRefInfo>();
  const histories = await scanHistoryFiles(outputDir, [
    'api/launchServer/v2/launch/getGameDataV7/history/*.json',
    'api/launchServer/v2/launch/getGameDataV7/diff/**/history/*.json',
  ]);
  for (const rel of histories) {
    const root = await loadSnapshot(outputDir, rel);
    const rsp = asRecord(root?.['rsp']);
    if (rsp === null) continue;
    const nodesRaw = rsp['mainPackageCdnNodes'];
    const nodes = Array.isArray(nodesRaw) ? nodesRaw.filter((node): node is string => typeof node === 'string') : [];
    for (const field of ['fullPackageManifest', 'diffManifest'] as const) {
      const ref = asRecord(rsp[field]);
      const manifestFileUrl = ref?.['manifestFileUrl'];
      if (typeof manifestFileUrl !== 'string' || manifestFileUrl === '') continue;
      let info = refs.get(manifestFileUrl);
      if (info === undefined) {
        info = { manifestFileUrl, nodes: new Set<string>() };
        refs.set(manifestFileUrl, info);
      }
      for (const node of nodes) info.nodes.add(node);
    }
  }

  for (const info of refs.values()) {
    const resolved = await resolveManifestDecPath(outputDir, info);
    if (resolved === null) {
      logger.warn(`mirror discovery: manifest dec file not found for ${info.manifestFileUrl}`);
      continue;
    }
    let manifest: Record<string, unknown> | null;
    try {
      manifest = asRecord((await Bun.file(resolved.decPath).json()) as unknown);
    } catch (error) {
      logger.warn(
        `mirror discovery: failed to parse ${resolved.decPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    if (manifest === null) continue;
    for (const section of ['full_package', 'delta_zip'] as const) {
      for (const chunk of chunkEntries(manifest[section])) {
        const orig = /^https?:\/\//.test(chunk.url)
          ? chunk.url
          : `https://${resolved.host}/${chunk.url.replace(/^\/+/, '')}`;
        if (!into.has(orig)) into.set(orig, { orig, size: chunk.size, md5: chunk.md5 });
      }
    }
  }
}

async function collectFromTemplate(outputDir: string, into: Map<string, MirrorQueueEntry>): Promise<void> {
  const histories = await scanHistoryFiles(outputDir, [
    'api/launchServer/v2/template/getCurrentVersionV2/history/*.json',
  ]);
  for (const rel of histories) {
    const root = await loadSnapshot(outputDir, rel);
    const rsp = asRecord(root?.['rsp']);
    const cdnPath = rsp?.['cdnPath'];
    if (typeof cdnPath !== 'string' || cdnPath === '') continue;
    const zipMd5 = rsp?.['zipMd5'];
    const md5 = typeof zipMd5 === 'string' ? zipMd5 : '';
    if (!into.has(cdnPath)) into.set(cdnPath, { orig: cdnPath, size: 0, md5 });
  }
}

async function collectFromHotfixes(outputDir: string, into: Map<string, MirrorQueueEntry>): Promise<void> {
  const histories = await scanHistoryFiles(outputDir, [
    'api/game/hotupdate/queryversionres/**/history/*.json',
    'api/game/hotupdate/queryversionres-auth/**/history/*.json',
  ]);
  for (const rel of histories) {
    const root = await loadSnapshot(outputDir, rel);
    const rsp = asRecord(root?.['rsp']);
    const data = rsp?.['Data'];
    if (!Array.isArray(data)) continue;
    for (const item of data) {
      const entry = asRecord(item);
      if (entry === null) continue;
      const zipinfo = entry['zipinfo'];
      if (!Array.isArray(zipinfo) || zipinfo.length === 0) continue;
      let addr = typeof entry['addr'] === 'string' ? entry['addr'] : undefined;
      if (addr === undefined && Array.isArray(entry['addrs'])) {
        const first = entry['addrs'][0];
        addr = typeof first === 'string' ? first : undefined;
      }
      if (addr === undefined || addr === '') continue;
      const base = addr.endsWith('/') ? addr : `${addr}/`;
      for (const zip of zipinfo) {
        const z = asRecord(zip);
        const zipPath = z?.['path'];
        const size = z?.['size'];
        const md5 = z?.['full_md5'];
        if (
          typeof zipPath !== 'string' ||
          zipPath === '' ||
          typeof size !== 'number' ||
          typeof md5 !== 'string' ||
          md5 === ''
        ) {
          continue;
        }
        const orig = /^https?:\/\//.test(zipPath) ? zipPath : `${base}${zipPath.replace(/^\/+/, '')}`;
        if (!into.has(orig)) into.set(orig, { orig, size, md5 });
      }
    }
  }
}

export async function collectMirrorCandidates(outputDir: string): Promise<MirrorQueueEntry[]> {
  const byOrig = new Map<string, MirrorQueueEntry>();
  await collectFromGameData(outputDir, byOrig);
  await collectFromTemplate(outputDir, byOrig);
  await collectFromHotfixes(outputDir, byOrig);
  return [...byOrig.values()];
}

export async function enqueueMirrorCandidates(
  outputDir: string,
  candidates: readonly MirrorQueueEntry[],
): Promise<number> {
  const state = await loadMirrorState(outputDir);
  const known = new Set<string>([
    ...state.queue.map((entry) => entry.orig),
    ...state.mirrored.map((entry) => entry.orig),
  ]);
  const added: MirrorQueueEntry[] = [];
  for (const candidate of candidates) {
    if (known.has(candidate.orig)) continue;
    known.add(candidate.orig);
    added.push(candidate);
  }
  if (added.length > 0) {
    await saveMirrorState(outputDir, { queue: [...state.queue, ...added], mirrored: state.mirrored });
  }
  return added.length;
}

export async function discoverAndEnqueueMirror(outputDir: string): Promise<number> {
  const candidates = await collectMirrorCandidates(outputDir);
  const added = await enqueueMirrorCandidates(outputDir, candidates);
  logger.info(`mirror discovery: candidates=${candidates.length} queued=${added}`);
  return added;
}
