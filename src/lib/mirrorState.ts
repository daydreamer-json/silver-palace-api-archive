import { createHash, randomBytes } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

// Mirror state lives in output/mirror/ on the archive branch:
// - queue.json.zst: files waiting to be uploaded to GitHub Releases.
// - mirrored.json.zst: files already uploaded, as { orig, mirror } records.
// Both are JSON compressed with Bun's standard zstd support
// (Bun.zstdCompress / Bun.zstdDecompress). The files are tiny (URL lists),
// so whole-file in-memory handling is fine here; heavy binaries never
// pass through this module.

export interface MirrorQueueEntry {
  readonly orig: string;
  readonly size: number;
  readonly md5: string;
}

export interface MirroredEntry {
  readonly orig: string;
  readonly mirror: string;
}

export interface MirrorState {
  readonly queue: MirrorQueueEntry[];
  readonly mirrored: MirroredEntry[];
}

const QueueEntrySchema = z.object({
  orig: z.string().min(1),
  size: z.number().int().min(0),
  md5: z.string(),
});
const MirroredEntrySchema = z.object({
  orig: z.string().min(1),
  mirror: z.string().min(1),
});

export const QUEUE_FILE = 'queue.json.zst';
export const MIRRORED_FILE = 'mirrored.json.zst';

export function mirrorDir(outputDir: string): string {
  return path.join(outputDir, 'mirror');
}

export async function compressZstdText(text: string): Promise<Uint8Array> {
  return Bun.zstdCompress(new TextEncoder().encode(text), { level: 12 });
}

export async function decompressZstdBytes(bytes: Uint8Array): Promise<string> {
  return new TextDecoder().decode(await Bun.zstdDecompress(bytes));
}

export function parseQueueJson(text: string): MirrorQueueEntry[] {
  return z.array(QueueEntrySchema).parse(JSON.parse(text) as unknown);
}

export function parseMirroredJson(text: string): MirroredEntry[] {
  return z.array(MirroredEntrySchema).parse(JSON.parse(text) as unknown);
}

async function loadEntryFile<T>(filePath: string, parse: (text: string) => T[]): Promise<T[]> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) return [];
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return parse(await decompressZstdBytes(bytes));
  } catch (error) {
    // Fail loudly instead of resetting: a corrupt state file must be
    // restored from the archive branch history, not silently emptied.
    throw new Error(
      `failed to load mirror state file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function loadMirrorState(outputDir: string): Promise<MirrorState> {
  const dir = mirrorDir(outputDir);
  const queue = await loadEntryFile(path.join(dir, QUEUE_FILE), parseQueueJson);
  const mirrored = await loadEntryFile(path.join(dir, MIRRORED_FILE), parseMirroredJson);
  return { queue: [...queue], mirrored: [...mirrored] };
}

async function writeAtomic(destPath: string, bytes: Uint8Array): Promise<void> {
  const tmpPath = `${destPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    await Bun.write(tmpPath, bytes);
    await rename(tmpPath, destPath);
  } catch (error) {
    await rm(tmpPath, { force: true });
    throw error;
  }
}

export async function saveMirrorState(outputDir: string, state: MirrorState): Promise<void> {
  const dir = mirrorDir(outputDir);
  await mkdir(dir, { recursive: true });
  const mirroredSorted = [...state.mirrored].sort((a, b) => (a.orig < b.orig ? -1 : a.orig > b.orig ? 1 : 0));
  await writeAtomic(path.join(dir, QUEUE_FILE), await compressZstdText(JSON.stringify(state.queue, null, 2)));
  await writeAtomic(path.join(dir, MIRRORED_FILE), await compressZstdText(JSON.stringify(mirroredSorted, null, 2)));
}

// GitHub asset name: "<full_md5>.<original extension>". The md5 comes from
// the CDN manifest, so names are unique per content by construction.
// Split chunks keep the whole ".zip.001" suffix as the extension.
export function assetNameForEntry(entry: { readonly orig: string; readonly md5: string }): string {
  let basename = entry.orig;
  try {
    const pathname = new URL(entry.orig).pathname;
    basename = pathname.split('/').filter(Boolean).at(-1) ?? basename;
  } catch {
    basename = entry.orig.split('/').at(-1) ?? entry.orig;
  }
  try {
    basename = decodeURIComponent(basename);
  } catch {
    // keep the raw basename when it is not valid percent-encoding
  }
  const zipChunk = /\.zip\.\d+$/i.exec(basename);
  let extension = '';
  if (zipChunk !== null) {
    extension = basename.slice(zipChunk.index).toLowerCase();
  } else {
    const dot = basename.lastIndexOf('.');
    if (dot > 0) extension = basename.slice(dot).toLowerCase();
  }
  return `${entry.md5.toLowerCase()}${extension}`;
}

// Semantic merge used before pushing mirror state: mirrored is a union by
// orig, completed queue entries are dropped, and queue entries added by
// the archive workflow in the meantime (present only upstream) survive.
export function mergeMirrorStates(
  local: MirrorState,
  upstream: MirrorState,
  completedOrigs: ReadonlySet<string>,
): MirrorState {
  const mirroredByOrig = new Map<string, MirroredEntry>();
  for (const entry of upstream.mirrored) mirroredByOrig.set(entry.orig, entry);
  for (const entry of local.mirrored) mirroredByOrig.set(entry.orig, entry);

  const queue: MirrorQueueEntry[] = [];
  const seen = new Set<string>();
  for (const entry of [...upstream.queue, ...local.queue]) {
    if (completedOrigs.has(entry.orig) || mirroredByOrig.has(entry.orig) || seen.has(entry.orig)) continue;
    seen.add(entry.orig);
    queue.push(entry);
  }
  return { queue, mirrored: [...mirroredByOrig.values()] };
}

// Extracts the release tag (e.g. "rel00042") from a mirror download URL
// of the form https://github.com/<owner>/<repo>/releases/download/<tag>/<name>.
export function mirroredMirrorUrlTag(mirror: string): string | undefined {
  return /\/releases\/download\/([^/]+)\//.exec(mirror)?.[1];
}

export function md5OfBytes(bytes: Uint8Array): string {
  return createHash('md5').update(bytes).digest('hex');
}

