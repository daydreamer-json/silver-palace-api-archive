import { createHash, randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import ky, { HTTPError } from 'ky';
import { DateTime } from 'luxon';

export interface HistoryIndexEntry {
  readonly id: string;
  readonly updatedAt: string;
  readonly file: string;
  readonly hash: string;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

// Shallow omission of volatile top-level keys for diff/hash only.
// Saved payloads keep the original object untouched.
export function omitKeys(value: unknown, keys: readonly string[]): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || keys.length === 0) {
    return value;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([k]) => !keys.includes(k));
  if (entries.length === Object.keys(value as Record<string, unknown>).length) {
    return value;
  }
  return Object.fromEntries(entries);
}

function fieldOf(value: unknown, field: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return (value as Record<string, unknown>)[field];
}

// The server alternates some fields between null and a fixed value. When the
// value returns to the pre-null one with rsp otherwise unchanged, drop the
// transient null snapshot and restore the previous payload as latest.
// shortcut: only the immediate predecessor is inspected, upgrade when
// consecutive null snapshots with intervening changes need rolling back too.
async function rollbackOnReturn(options: {
  readonly dir: string;
  readonly latestPath: string;
  readonly indexPath: string;
  readonly currentRsp: unknown;
  readonly currentUpdatedAt: string;
  readonly rsp: unknown;
  readonly field: string;
  readonly ignoreKeys: readonly string[];
}): Promise<boolean> {
  if (fieldOf(options.currentRsp, options.field) !== null) return false;
  const candidateField = fieldOf(options.rsp, options.field);
  if (candidateField === null || candidateField === undefined) return false;

  const indexFile = Bun.file(options.indexPath);
  if (!(await indexFile.exists())) return false;
  const index = (await indexFile.json()) as HistoryIndexEntry[];
  const currentTime = Date.parse(options.currentUpdatedAt);
  if (Number.isNaN(currentTime)) return false;
  // Index order is unreliable (mixed timezones broke the lexical sort), so
  // entries are identified by parsed instant instead of array position.
  const latestEntry = index.find((entry) => Date.parse(entry.updatedAt) === currentTime);
  if (latestEntry === undefined) return false;
  let prevEntry: HistoryIndexEntry | undefined;
  for (const entry of index) {
    if (entry.id === latestEntry.id) continue;
    const time = Date.parse(entry.updatedAt);
    if (Number.isNaN(time) || time >= currentTime) continue;
    if (prevEntry === undefined || time > Date.parse(prevEntry.updatedAt)) prevEntry = entry;
  }
  if (prevEntry === undefined) return false;

  const prevFile = Bun.file(path.join(options.dir, prevEntry.file));
  if (!(await prevFile.exists())) return false;
  const prevText = await prevFile.text();
  let prevRsp: unknown;
  try {
    prevRsp = (JSON.parse(prevText) as { rsp: unknown }).rsp;
  } catch {
    return false;
  }
  if (!isDeepStrictEqual(fieldOf(prevRsp, options.field), candidateField)) return false;
  if (!isDeepStrictEqual(omitKeys(prevRsp, options.ignoreKeys), omitKeys(options.rsp, options.ignoreKeys))) {
    return false;
  }

  await rm(path.join(options.dir, latestEntry.file), { force: true });
  await Bun.write(
    options.indexPath,
    JSON.stringify(
      index.filter((entry) => entry.id !== latestEntry.id),
      null,
      2,
    ),
  );
  await Bun.write(options.latestPath, prevText);
  return true;
}

function historyId(): string {
  const timestamp = DateTime.utc().toFormat("yyyy-MM-dd'T'HH-mm-ss-SSS'Z'");
  return `${timestamp}-${randomBytes(4).toString('hex')}`;
}

// category is api/launchServer/<endpoint path without leading slash>
// (e.g. api/launchServer/v2/launch/getGameDataV7),
// so snapshots land at <outputDir>/<category>/{latest.json,history/}.
export async function saveSnapshot<T>(options: {
  readonly outputDir: string;
  readonly category: string;
  readonly req: unknown;
  readonly rsp: T;
  readonly ignoreKeys?: readonly string[] | undefined;
  readonly rollbackField?: string | undefined;
}): Promise<{ readonly wrote: boolean }> {
  const ignoreKeys = options.ignoreKeys ?? [];
  const dir = path.join(options.outputDir, options.category);
  const latestPath = path.join(dir, 'latest.json');
  const historyDir = path.join(dir, 'history');
  const indexPath = path.join(historyDir, 'index.json');

  const latestFile = Bun.file(latestPath);
  if (await latestFile.exists()) {
    const current = (await latestFile.json()) as { rsp: unknown; updatedAt?: unknown };
    if (isDeepStrictEqual(omitKeys(current.rsp, ignoreKeys), omitKeys(options.rsp, ignoreKeys))) {
      return { wrote: false };
    }
    if (
      options.rollbackField !== undefined &&
      typeof current.updatedAt === 'string' &&
      (await rollbackOnReturn({
        dir,
        latestPath,
        indexPath,
        currentRsp: current.rsp,
        currentUpdatedAt: current.updatedAt,
        rsp: options.rsp,
        field: options.rollbackField,
        ignoreKeys,
      }))
    ) {
      return { wrote: true };
    }
  }

  const updatedAt = DateTime.now().toISO() ?? new Date().toISOString();
  const payload = { req: options.req, rsp: options.rsp, updatedAt };
  const payloadStr = JSON.stringify(payload, null, 2);

  const id = historyId();
  const historyPath = path.join(historyDir, `${id}.json`);

  await Bun.write(historyPath, payloadStr);
  await Bun.write(latestPath, payloadStr);

  const indexFile = Bun.file(indexPath);
  const index: HistoryIndexEntry[] = (await indexFile.exists())
    ? ((await indexFile.json()) as HistoryIndexEntry[])
    : [];
  index.push({
    id,
    updatedAt,
    file: `history/${id}.json`,
    hash: sha256Hex(JSON.stringify(omitKeys(options.rsp, ignoreKeys))),
  });
  index.sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0));
  await Bun.write(indexPath, JSON.stringify(index, null, 2));

  return { wrote: true };
}

export async function downloadRawFile(
  url: string,
  outputDir: string,
  options: { readonly userAgent: string; readonly timeout: number; readonly retryCount: number },
): Promise<{ readonly isWrote: boolean; readonly localPath: string }> {
  const urlObj = new URL(url);
  urlObj.search = '';
  urlObj.hash = '';
  const localPath = path.join(outputDir, 'raw', urlObj.hostname, ...urlObj.pathname.split('/').filter(Boolean));
  if (await Bun.file(localPath).exists()) {
    return { isWrote: false, localPath };
  }
  try {
    const data = await ky
      .get(url, {
        headers: { 'User-Agent': options.userAgent },
        timeout: options.timeout,
        retry: { limit: options.retryCount },
      })
      .bytes();
    await Bun.write(localPath, data);
    return { isWrote: true, localPath };
  } catch (error) {
    if (error instanceof HTTPError && (error.response.status === 404 || error.response.status === 403)) {
      return { isWrote: false, localPath };
    }
    throw error;
  }
}

export function isStaticFileUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const match = /\.([a-zA-Z0-9]{1,10})$/.exec(url.pathname);
  if (match === null) return false;
  const ext = (match[1] ?? '').toLowerCase();
  return ext !== 'html' && ext !== 'htm';
}

export function extractHyperlinkUrls(content: string): string[] {
  const pattern = /<hyperlink\b[^>]*?(?:href|url)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  const urls: string[] = [];
  for (const match of content.matchAll(pattern)) {
    const url = match[1] ?? match[2] ?? match[3];
    if (url !== undefined && url !== '') urls.push(url);
  }
  return urls;
}

// Static standalone files linked from a notice snapshot
// (rsp.ret.data[].contentList[].noticeContent). Keep the URL criterion in
// sync with isStaticFileUrl in pages/src/data/endpoints.ts.
export function collectNoticeFileUrls(snapshot: unknown): string[] {
  const items = fieldOf(fieldOf(fieldOf(snapshot, 'rsp'), 'ret'), 'data');
  if (!Array.isArray(items)) return [];
  const urls: string[] = [];
  for (const item of items) {
    const contentList = fieldOf(item, 'contentList');
    if (!Array.isArray(contentList)) continue;
    for (const entry of contentList) {
      const content = fieldOf(entry, 'noticeContent');
      if (typeof content === 'string') {
        urls.push(...extractHyperlinkUrls(content).filter(isStaticFileUrl));
      }
    }
  }
  return urls;
}
