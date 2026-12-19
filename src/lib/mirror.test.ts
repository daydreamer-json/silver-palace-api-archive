import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config.js';
import type { MirrorAuth } from './configAuth.js';
import {
  nextReleaseTag,
  parseReleaseTag,
  type ReleaseAssetInfo,
  type ReleaseClient,
  type ReleaseInfo,
} from './githubReleases.js';
import { MirrorUploader, downloadAndVerifyFile, pushMirrorState, type DownloadFn } from './mirror.js';
import { enqueueMirrorCandidates, collectMirrorCandidates } from './mirrorDiscovery.js';
import {
  assetNameForEntry,
  decompressZstdBytes,
  loadMirrorState,
  md5OfBytes,
  mergeMirrorStates,
  mirroredMirrorUrlTag,
  parseMirroredJson,
  parseQueueJson,
  saveMirrorState,
  type MirrorQueueEntry,
} from './mirrorState.js';

const tmpDirs: string[] = [];

async function makeTmpDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const fakeAuth: MirrorAuth = { owner: 'tester', repo: 'mirror-repo', token: 'test-token' };

class FakeGitHub implements ReleaseClient {
  public releases: Array<{ info: ReleaseInfo; assets: ReleaseAssetInfo[] }> = [];
  public uploads: string[] = [];
  public deletes = 0;
  private nextReleaseId = 1;
  private nextAssetId = 1;

  public seedRelease(tag: string, assetCount: number): void {
    const info: ReleaseInfo = {
      id: this.nextReleaseId++,
      tag,
      uploadUrl: `https://uploads.example.test/repos/tester/mirror-repo/releases/${this.nextReleaseId}/assets{?name,label}`,
    };
    const assets: ReleaseAssetInfo[] = [];
    for (let i = 0; i < assetCount; i++) {
      assets.push({
        id: this.nextAssetId++,
        name: `seed-${i}.bin`,
        size: 10,
        state: 'uploaded',
        browserDownloadUrl: `https://example.com/${tag}/seed-${i}.bin`,
      });
    }
    this.releases.push({ info, assets });
  }

  public ensureRepoHasCommit(): Promise<void> {
    return Promise.resolve();
  }

  public listReleases(): Promise<ReleaseInfo[]> {
    return Promise.resolve(this.releases.map((release) => release.info));
  }

  public createRelease(tag: string): Promise<ReleaseInfo> {
    const info: ReleaseInfo = {
      id: this.nextReleaseId++,
      tag,
      uploadUrl: `https://uploads.example.test/assets{?name,label}`,
    };
    this.releases.push({ info, assets: [] });
    return Promise.resolve(info);
  }

  public listAssets(releaseId: number): Promise<ReleaseAssetInfo[]> {
    const release = this.releases.find((candidate) => candidate.info.id === releaseId);
    return Promise.resolve(release === undefined ? [] : [...release.assets]);
  }

  public deleteAsset(assetId: number): Promise<void> {
    this.deletes++;
    for (const release of this.releases) {
      release.assets = release.assets.filter((asset) => asset.id !== assetId);
    }
    return Promise.resolve();
  }

  public async uploadAsset(release: ReleaseInfo, name: string, filePath: string): Promise<ReleaseAssetInfo> {
    const target = this.releases.find((candidate) => candidate.info.id === release.id);
    if (target === undefined) throw new Error(`unknown release ${release.id}`);
    this.uploads.push(name);
    const asset: ReleaseAssetInfo = {
      id: this.nextAssetId++,
      name,
      size: Bun.file(filePath).size,
      state: 'uploaded',
      browserDownloadUrl: `https://github.com/tester/mirror-repo/releases/download/${release.tag}/${name}`,
    };
    target.assets.push(asset);
    return asset;
  }
}

function fakeDownload(contents: ReadonlyMap<string, Uint8Array>, calls?: string[]): DownloadFn {
  return async (entry, destPath) => {
    calls?.push(entry.orig);
    const data = contents.get(entry.orig);
    if (data === undefined) throw new Error(`no fake content for ${entry.orig}`);
    await Bun.write(destPath, data);
    return { bytes: data.length, md5: md5OfBytes(data) };
  };
}

async function makeUploader(outputDir: string, github: FakeGitHub, download: DownloadFn): Promise<MirrorUploader> {
  const config = await loadConfig(path.join(outputDir, 'test-config.yaml'));
  return new MirrorUploader(config, fakeAuth, { outputDir, github, download, pushState: false });
}

describe('mirrorState', () => {
  test('zstd roundtrip: save and load queue + mirrored', async () => {
    const outputDir = await makeTmpDir('mirror-state-');
    const queue: MirrorQueueEntry[] = [
      { orig: 'https://cdn.example.com/a/full.zip.001', size: 1073741824, md5: 'a'.repeat(32) },
    ];
    const mirrored = [
      { orig: 'https://cdn.example.com/b.zip', mirror: 'https://github.com/x/y/releases/download/rel00000/b.zip' },
    ];
    await saveMirrorState(outputDir, { queue, mirrored });
    const loaded = await loadMirrorState(outputDir);
    expect(loaded.queue).toEqual(queue);
    expect(loaded.mirrored).toEqual(mirrored);
    // files are zstd-compressed, not plain JSON
    const raw = await Bun.file(path.join(outputDir, 'mirror', 'queue.json.zst')).arrayBuffer();
    expect(new Uint8Array(raw)[0]).toBe(0x28);
    expect(new Uint8Array(raw)[1]).toBe(0xb5);
  });

  test('missing state files load as empty', async () => {
    const outputDir = await makeTmpDir('mirror-state-empty-');
    expect(await loadMirrorState(outputDir)).toEqual({ queue: [], mirrored: [] });
  });

  test('corrupt state file throws instead of resetting', async () => {
    const outputDir = await makeTmpDir('mirror-state-corrupt-');
    await mkdir(path.join(outputDir, 'mirror'), { recursive: true });
    await Bun.write(path.join(outputDir, 'mirror', 'queue.json.zst'), 'not zstd data');
    expect(loadMirrorState(outputDir)).rejects.toThrow('failed to load mirror state file');
  });

  test('asset name is md5 plus original extension', () => {
    expect(
      assetNameForEntry({
        orig: 'https://cdn.example.com/cli/app/x/f7f4912935787493600c5b041da4675e/base/full_package_1.0.1.0.zip.001',
        md5: 'F7F4912935787493600C5B041DA4675E',
      }),
    ).toBe('f7f4912935787493600c5b041da4675e.zip.001');
    expect(
      assetNameForEntry({
        orig: 'https://cdn.example.com/res/Normal-1.0.0.0-UrgentPatch-001.zip',
        md5: 'c'.repeat(32),
      }),
    ).toBe(`${'c'.repeat(32)}.zip`);
    expect(assetNameForEntry({ orig: 'https://cdn.example.com/path/noext', md5: 'd'.repeat(32) })).toBe('d'.repeat(32));
  });

  test('mergeMirrorStates unions mirrored, drops completed, keeps upstream queue additions', () => {
    const local = {
      queue: [{ orig: 'b', size: 2, md5: 'b'.repeat(32) }],
      mirrored: [{ orig: 'a', mirror: 'https://example.com/rel00000/a' }],
    };
    const upstream = {
      queue: [
        { orig: 'a', size: 1, md5: 'a'.repeat(32) },
        { orig: 'b', size: 2, md5: 'b'.repeat(32) },
        { orig: 'c', size: 3, md5: 'c'.repeat(32) },
      ],
      mirrored: [],
    };
    const merged = mergeMirrorStates(local, upstream, new Set(['a']));
    expect(merged.queue.map((entry) => entry.orig)).toEqual(['b', 'c']);
    expect(merged.mirrored).toEqual([{ orig: 'a', mirror: 'https://example.com/rel00000/a' }]);
  });

  test('mirroredMirrorUrlTag extracts the release tag from a mirror URL', () => {
    expect(mirroredMirrorUrlTag('https://github.com/o/r/releases/download/rel00042/x.zip')).toBe('rel00042');
    expect(mirroredMirrorUrlTag('https://example.com/whatever/x.zip')).toBeUndefined();
  });
});

describe('release tag numbering', () => {
  test('parseReleaseTag accepts only rel<digits>', () => {
    expect(parseReleaseTag('rel00000')).toBe(0);
    expect(parseReleaseTag('rel12345')).toBe(12345);
    expect(parseReleaseTag('v1.0.0')).toBeNull();
    expect(parseReleaseTag('rel')).toBeNull();
  });

  test('nextReleaseTag starts at rel00000 and increments past the max', () => {
    expect(nextReleaseTag([])).toBe('rel00000');
    expect(nextReleaseTag(['rel00000'])).toBe('rel00001');
    expect(nextReleaseTag(['rel00009', 'other-tag', 'rel00003'])).toBe('rel00010');
    expect(nextReleaseTag(['rel99999'])).toBe('rel100000');
  });
});

describe('mirror discovery', () => {
  test('collects package chunks, template zip, and hotfix zips from api histories, enqueues idempotently', async () => {
    const outputDir = await makeTmpDir('mirror-discovery-');
    const manifestDir = path.join(
      outputDir,
      'raw',
      'cdn.example.com',
      'glb_release',
      'Win64',
      'Release',
      '1.0.1.0',
      'build1',
      'files',
    );
    await mkdir(manifestDir, { recursive: true });
    await Bun.write(
      path.join(manifestDir, 'zip_manifest_60_encrypt.dec.json'),
      JSON.stringify({
        version: '1.0.1.0',
        full_package: {
          chunk_count: 2,
          chunks: [
            {
              offset: 0,
              size: 1073741824,
              full_md5: '1'.repeat(32),
              file_name: 'full_package_1.0.1.0.zip.001',
              index: 1,
              url: 'cli/app/aaa/111/base/full_package_1.0.1.0.zip.001',
            },
            {
              offset: 1073741824,
              size: 123,
              full_md5: '2'.repeat(32),
              file_name: 'full_package_1.0.1.0.zip.002',
              index: 2,
              url: 'cli/app/aaa/222/base/full_package_1.0.1.0.zip.002',
            },
          ],
        },
      }),
    );
    await Bun.write(
      path.join(manifestDir, 'zip_manifest_61_encrypt.dec.json'),
      JSON.stringify({
        version: '1.0.1.0',
        files: [
          {
            file_path: 'Engine/af.pak',
            size: 538998,
            full_md5: '3'.repeat(32),
            url: 'cli/app/bbb/333/base/Engine/af.pak',
          },
        ],
      }),
    );
    await Bun.write(
      path.join(manifestDir, 'zip_manifest_62_encrypt.dec.json'),
      JSON.stringify({
        from_version: '1.0.0.0',
        to_version: '1.0.1.0',
        delta_zip: {
          chunk_count: 1,
          chunks: [
            {
              offset: 0,
              size: 1073741824,
              full_md5: '4'.repeat(32),
              file_name: 'delta.zip.001',
              index: 1,
              url: 'cli/app/ccc/444/delta/delta.zip.001',
            },
          ],
        },
      }),
    );
    const writeSnapshot = async (rel: string, value: unknown): Promise<void> => {
      const filePath = path.join(outputDir, rel);
      await mkdir(path.dirname(filePath), { recursive: true });
      await Bun.write(filePath, JSON.stringify(value));
    };
    await writeSnapshot('api/launchServer/v2/launch/getGameDataV7/history/2026-01-01T00-00-00-000Z-aaaa.json', {
      rsp: {
        mainPackageCdnNodes: ['https://cdn.example.com/'],
        fullPackageManifest: {
          manifestFileUrl: 'glb_release/Win64/Release/1.0.1.0/build1/files/zip_manifest_60_encrypt.json',
          manifestFileMd5: '0'.repeat(32),
        },
        fileListManifest: {
          manifestFileUrl: 'glb_release/Win64/Release/1.0.1.0/build1/files/zip_manifest_61_encrypt.json',
          manifestFileMd5: '0'.repeat(32),
        },
        diffManifest: null,
      },
    });
    await writeSnapshot(
      'api/launchServer/v2/launch/getGameDataV7/diff/1.0.0.0/history/2026-01-01T00-00-00-000Z-bbbb.json',
      {
        rsp: {
          mainPackageCdnNodes: ['https://cdn.example.com/'],
          fullPackageManifest: {
            manifestFileUrl: 'glb_release/Win64/Release/1.0.1.0/build1/files/zip_manifest_60_encrypt.json',
            manifestFileMd5: '0'.repeat(32),
          },
          diffManifest: {
            manifestFileUrl: 'glb_release/Win64/Release/1.0.1.0/build1/files/zip_manifest_62_encrypt.json',
            manifestFileMd5: '0'.repeat(32),
          },
        },
      },
    );
    await writeSnapshot('api/launchServer/v2/template/getCurrentVersionV2/history/2026-01-01T00-00-00-000Z-cccc.json', {
      rsp: {
        cdnPath: 'https://sdk-static.example.com/launch/template-v2-zip/template_v2_15.zip',
        zipMd5: '7'.repeat(32),
      },
    });
    await writeSnapshot(
      'api/game/hotupdate/queryversionres/glb_release/Win64/1.0.0.0/history/2026-01-01T00-00-00-000Z-dddd.json',
      {
        rsp: {
          Data: [
            {
              addr: 'https://cdn2.example.com/',
              zipinfo: [
                {
                  zip_name: 'Normal-1.0.0.0-UrgentPatch-001.zip',
                  path: 'cli/res/ddd/Normal-1.0.0.0-UrgentPatch-001.zip',
                  size: 255287,
                  full_md5: '5'.repeat(32),
                },
              ],
              fileinfo: [{ filename: 'pakchunk1.pak', path: '', size: 111, full_md5: '6'.repeat(32) }],
            },
          ],
        },
      },
    );
    await writeSnapshot(
      'api/game/hotupdate/queryversionres-auth/glb_release/Win64/history/2026-01-01T00-00-00-000Z-eeee.json',
      {
        rsp: {
          Data: [
            {
              addr: 'https://cdn2.example.com/',
              zipinfo: [
                {
                  zip_name: 'Normal-1.0.1.11-UrgentPatch-002.zip',
                  path: 'cli/res/eee/Normal-1.0.1.11-UrgentPatch-002.zip',
                  size: 999,
                  full_md5: '8'.repeat(32),
                },
              ],
            },
          ],
        },
      },
    );

    const candidates = await collectMirrorCandidates(outputDir);
    expect(candidates.map((entry) => entry.orig).toSorted()).toEqual(
      [
        'https://cdn.example.com/cli/app/aaa/111/base/full_package_1.0.1.0.zip.001',
        'https://cdn.example.com/cli/app/aaa/222/base/full_package_1.0.1.0.zip.002',
        'https://cdn.example.com/cli/app/ccc/444/delta/delta.zip.001',
        'https://sdk-static.example.com/launch/template-v2-zip/template_v2_15.zip',
        'https://cdn2.example.com/cli/res/ddd/Normal-1.0.0.0-UrgentPatch-001.zip',
        'https://cdn2.example.com/cli/res/eee/Normal-1.0.1.11-UrgentPatch-002.zip',
      ].toSorted(),
    );
    expect(candidates.find((entry) => entry.orig.includes('template_v2_15'))).toEqual({
      orig: 'https://sdk-static.example.com/launch/template-v2-zip/template_v2_15.zip',
      size: 0,
      md5: '7'.repeat(32),
    });

    expect(await enqueueMirrorCandidates(outputDir, candidates)).toBe(6);
    expect(await enqueueMirrorCandidates(outputDir, candidates)).toBe(0);
    const state = await loadMirrorState(outputDir);
    expect(state.queue).toHaveLength(6);
  });
});

describe('MirrorUploader', () => {
  test('uploads queue entries, creates rel00000, and is a no-op on rerun', async () => {
    const outputDir = await makeTmpDir('mirror-upload-');
    const dataA = new TextEncoder().encode('hello chunk A');
    const dataB = new TextEncoder().encode('hello zip B');
    const entryA: MirrorQueueEntry = {
      orig: 'https://cdn.example.com/base/full_package_1.0.1.0.zip.001',
      size: dataA.length,
      md5: md5OfBytes(dataA),
    };
    const entryB: MirrorQueueEntry = {
      orig: 'https://cdn2.example.com/res/Normal-1.0.0.0-UrgentPatch-001.zip',
      size: dataB.length,
      md5: md5OfBytes(dataB),
    };
    await saveMirrorState(outputDir, { queue: [entryA, entryB], mirrored: [] });
    const github = new FakeGitHub();
    const download = fakeDownload(
      new Map([
        [entryA.orig, dataA],
        [entryB.orig, dataB],
      ]),
    );

    const uploader = await makeUploader(outputDir, github, download);
    await uploader.run();

    expect(github.releases.map((release) => release.info.tag)).toEqual(['rel00000']);
    expect(github.uploads.toSorted()).toEqual([`${entryA.md5}.zip.001`, `${entryB.md5}.zip`].toSorted());
    let state = await loadMirrorState(outputDir);
    expect(state.queue).toEqual([]);
    expect(state.mirrored.map((record) => record.orig).toSorted()).toEqual([entryA.orig, entryB.orig].toSorted());
    expect(state.mirrored[0]?.mirror).toContain('/releases/download/rel00000/');

    // rerun: everything reconciles from the release listing, no uploads
    const rerun = await makeUploader(outputDir, github, download);
    await rerun.run();
    expect(github.uploads).toHaveLength(2);
    state = await loadMirrorState(outputDir);
    expect(state.queue).toEqual([]);
    expect(state.mirrored).toHaveLength(2);
  });

  test('corrupt-size asset in the active release is deleted and re-uploaded', async () => {
    const outputDir = await makeTmpDir('mirror-corrupt-');
    const data = new TextEncoder().encode('chunk content');
    const entry: MirrorQueueEntry = {
      orig: 'https://cdn.example.com/base/full_package_1.0.1.0.zip.001',
      size: data.length,
      md5: md5OfBytes(data),
    };
    await saveMirrorState(outputDir, { queue: [entry], mirrored: [] });
    const github = new FakeGitHub();
    const download = fakeDownload(new Map([[entry.orig, data]]));
    await (await makeUploader(outputDir, github, download)).run();
    expect(github.uploads).toHaveLength(1);

    // simulate a partial upload left behind by a killed run: wrong size,
    // and the local state lost the mirrored record (queue has the entry)
    const release = github.releases[0];
    if (release === undefined) throw new Error('expected a release');
    const asset = release.assets[0];
    if (asset === undefined) throw new Error('expected an asset');
    Object.assign(asset, { size: data.length + 999 });
    await saveMirrorState(outputDir, { queue: [entry], mirrored: [] });

    await (await makeUploader(outputDir, github, download)).run();
    expect(github.deletes).toBeGreaterThan(0);
    expect(github.uploads).toHaveLength(2);
    expect(release.assets).toHaveLength(1);
    expect(release.assets[0]?.size).toBe(data.length);
    const state = await loadMirrorState(outputDir);
    expect(state.queue).toEqual([]);
    expect(state.mirrored).toHaveLength(1);
  });

  test('entries at or over 2GiB are skipped and stay in the queue without downloading', async () => {
    const outputDir = await makeTmpDir('mirror-big-');
    const huge: MirrorQueueEntry = {
      orig: 'https://cdn.example.com/huge.zip.001',
      size: 2 * 1024 * 1024 * 1024,
      md5: 'e'.repeat(32),
    };
    await saveMirrorState(outputDir, { queue: [huge], mirrored: [] });
    const github = new FakeGitHub();
    const calls: string[] = [];
    const download = fakeDownload(new Map(), calls);
    await (await makeUploader(outputDir, github, download)).run();
    expect(calls).toEqual([]);
    expect(github.uploads).toEqual([]);
    const state = await loadMirrorState(outputDir);
    expect(state.queue).toEqual([huge]);
  });

  test('md5 mismatch uploads with the measured md5 instead of failing', async () => {
    const outputDir = await makeTmpDir('mirror-md5-');
    const data = new TextEncoder().encode('actual content');
    const entry: MirrorQueueEntry = {
      orig: 'https://cdn.example.com/base/full.zip.001',
      size: data.length,
      md5: 'f'.repeat(32),
    };
    await saveMirrorState(outputDir, { queue: [entry], mirrored: [] });
    const github = new FakeGitHub();
    const download = fakeDownload(new Map([[entry.orig, data]]));
    await (await makeUploader(outputDir, github, download)).run();
    expect(github.uploads).toEqual([`${md5OfBytes(data)}.zip.001`]);
    const state = await loadMirrorState(outputDir);
    expect(state.queue).toEqual([]);
    expect(state.mirrored).toHaveLength(1);
    expect(state.mirrored[0]?.mirror).toContain(`/${md5OfBytes(data)}.zip.001`);
  });

  test('rolls over to the next release when the active one has 1000 assets', async () => {
    const outputDir = await makeTmpDir('mirror-rollover-');
    const data = new TextEncoder().encode('rollover chunk');
    const entry: MirrorQueueEntry = {
      orig: 'https://cdn.example.com/base/full_package_1.0.2.0.zip.001',
      size: data.length,
      md5: md5OfBytes(data),
    };
    await saveMirrorState(outputDir, { queue: [entry], mirrored: [] });
    const github = new FakeGitHub();
    github.seedRelease('rel00000', 1000);
    const download = fakeDownload(new Map([[entry.orig, data]]));
    await (await makeUploader(outputDir, github, download)).run();
    expect(github.releases.map((release) => release.info.tag)).toEqual(['rel00000', 'rel00001']);
    const second = github.releases[1];
    if (second === undefined) throw new Error('expected second release');
    expect(second.assets.map((asset) => asset.name)).toEqual([`${entry.md5}.zip.001`]);
    const state = await loadMirrorState(outputDir);
    expect(state.mirrored[0]?.mirror).toContain('/download/rel00001/');
  });

  test('mirrored record whose asset was deleted from the active release is re-queued and re-uploaded', async () => {
    const outputDir = await makeTmpDir('mirror-requeue-');
    const data = new TextEncoder().encode('requeue me');
    const entry: MirrorQueueEntry = {
      orig: 'https://cdn.example.com/base/full.zip.001',
      size: data.length,
      md5: md5OfBytes(data),
    };
    await saveMirrorState(outputDir, { queue: [entry], mirrored: [] });
    const github = new FakeGitHub();
    const download = fakeDownload(new Map([[entry.orig, data]]));
    await (await makeUploader(outputDir, github, download)).run();
    expect(github.uploads).toHaveLength(1);

    // manually delete the asset on GitHub; local mirrored record remains
    const release = github.releases[0];
    if (release === undefined) throw new Error('expected a release');
    release.assets = [];

    await (await makeUploader(outputDir, github, download)).run();
    expect(github.uploads).toHaveLength(2);
    const state = await loadMirrorState(outputDir);
    expect(state.queue).toEqual([]);
    expect(state.mirrored).toHaveLength(1);
  });

  test('queue entry already in a past release reconciles without re-upload', async () => {
    const outputDir = await makeTmpDir('mirror-past-release-');
    const data = new TextEncoder().encode('uploaded in the past release');
    const entry: MirrorQueueEntry = {
      orig: 'https://cdn.example.com/base/full.zip.001',
      size: data.length,
      md5: md5OfBytes(data),
    };
    await saveMirrorState(outputDir, { queue: [entry], mirrored: [] });
    const github = new FakeGitHub();
    github.seedRelease('rel00000', 1);
    const past = github.releases[0];
    if (past === undefined) throw new Error('expected past release');
    past.assets.push({
      id: 424242,
      name: `${entry.md5}.zip.001`,
      size: data.length,
      state: 'uploaded',
      browserDownloadUrl: `https://github.com/tester/mirror-repo/releases/download/rel00000/${entry.md5}.zip.001`,
    });
    github.seedRelease('rel00001', 2);
    const calls: string[] = [];
    const download = fakeDownload(new Map([[entry.orig, data]]), calls);
    await (await makeUploader(outputDir, github, download)).run();
    expect(calls).toEqual([]);
    expect(github.uploads).toEqual([]);
    const state = await loadMirrorState(outputDir);
    expect(state.queue).toEqual([]);
    expect(state.mirrored).toEqual([
      {
        orig: entry.orig,
        mirror: `https://github.com/tester/mirror-repo/releases/download/rel00000/${entry.md5}.zip.001`,
      },
    ]);
  });

  test('mirrored asset deleted from a past release is re-queued and uploaded to the active release', async () => {
    const outputDir = await makeTmpDir('mirror-past-requeue-');
    const data = new TextEncoder().encode('restore me to active');
    const entry: MirrorQueueEntry = {
      orig: 'https://cdn.example.com/base/full.zip.001',
      size: data.length,
      md5: md5OfBytes(data),
    };
    await saveMirrorState(outputDir, { queue: [entry], mirrored: [] });
    const github = new FakeGitHub();
    const download = fakeDownload(new Map([[entry.orig, data]]));
    await (await makeUploader(outputDir, github, download)).run();
    expect(github.uploads).toHaveLength(1);

    const past = github.releases[0];
    if (past === undefined) throw new Error('expected past release');
    past.assets = [];
    github.seedRelease('rel00001', 2);

    await (await makeUploader(outputDir, github, download)).run();
    expect(github.uploads).toHaveLength(2);
    const state = await loadMirrorState(outputDir);
    expect(state.queue).toEqual([]);
    expect(state.mirrored).toHaveLength(1);
    expect(state.mirrored[0]?.mirror).toContain('/download/rel00001/');
  });
});

describe('downloadAndVerifyFile', () => {
  test('streams a real HTTP response to disk with correct md5', async () => {
    const outputDir = await makeTmpDir('mirror-download-');
    const payload = new TextEncoder().encode('streamed payload '.repeat(1000));
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response(payload),
    });
    try {
      const dest = path.join(outputDir, 'out.bin');
      const result = await downloadAndVerifyFile(`http://127.0.0.1:${server.port}/file.bin`, dest, 'test-agent');
      expect(result.bytes).toBe(payload.length);
      expect(result.md5).toBe(md5OfBytes(payload));
      expect(new Uint8Array(await Bun.file(dest).arrayBuffer())).toEqual(payload);
    } finally {
      server.stop(true);
    }
  });
});

async function gitRun(root: string, args: readonly string[]): Promise<string> {
  const proc = Bun.spawn(['git', '-C', root, ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${stderr.trim()}`);
  return stdout;
}

describe('pushMirrorState with concurrent archive commits', () => {
  test('merges upstream queue additions and pushes onto the advanced tip', async () => {
    const base = await makeTmpDir('mirror-git-');
    const remote = path.join(base, 'remote.git');
    const work = path.join(base, 'work');
    await mkdir(work, { recursive: true });
    await Bun.spawn(['git', 'init', '--bare', remote]).exited;
    await gitRun(work, ['init', '-b', 'archive']);
    await gitRun(work, ['config', 'user.name', 'tester']);
    await gitRun(work, ['config', 'user.email', 'tester@example.com']);
    await gitRun(work, ['config', 'commit.gpgsign', 'false']);
    await gitRun(work, ['remote', 'add', 'origin', remote]);

    const outputDir = path.join(work, 'output');
    const entryA: MirrorQueueEntry = { orig: 'https://cdn.example.com/a.zip.001', size: 1, md5: 'a'.repeat(32) };
    const entryB: MirrorQueueEntry = { orig: 'https://cdn.example.com/b.zip.002', size: 2, md5: 'b'.repeat(32) };
    const entryU: MirrorQueueEntry = { orig: 'https://cdn.example.com/u.zip.003', size: 3, md5: 'u'.repeat(32) };
    await saveMirrorState(outputDir, { queue: [entryA, entryB], mirrored: [] });
    await gitRun(work, ['add', '.']);
    await gitRun(work, ['commit', '-m', 'initial state']);
    await gitRun(work, ['push', 'origin', 'archive']);

    // upstream (archive workflow) advances: adds entryU to the queue
    await saveMirrorState(outputDir, { queue: [entryA, entryB, entryU], mirrored: [] });
    await gitRun(work, ['add', '.']);
    await gitRun(work, ['commit', '-m', 'archive adds queue entry']);
    await gitRun(work, ['push', 'origin', 'archive']);

    // our mirror run started from the older tip and completed entryA;
    // simulate that stale checkout by resetting HEAD back one commit
    await gitRun(work, ['reset', '--hard', 'HEAD~1']);
    await saveMirrorState(outputDir, {
      queue: [entryB],
      mirrored: [
        { orig: entryA.orig, mirror: 'https://github.com/tester/mirror-repo/releases/download/rel00000/a.zip.001' },
      ],
    });

    const pushed = await pushMirrorState(work, outputDir, new Set([entryA.orig]));
    expect(pushed).toBe(true);

    // remote tip now has merged state: U preserved, A completed, B pending
    const remoteQueueBytes = await gitBytesInRepo(remote, 'output/mirror/queue.json.zst');
    expect(parseQueueJson(await decompressZstdBytes(remoteQueueBytes)).map((entry) => entry.orig)).toEqual([
      entryB.orig,
      entryU.orig,
    ]);
    const remoteMirroredBytes = await gitBytesInRepo(remote, 'output/mirror/mirrored.json.zst');
    expect(parseMirroredJson(await decompressZstdBytes(remoteMirroredBytes)).map((entry) => entry.orig)).toEqual([
      entryA.orig,
    ]);
  });
});

async function gitBytesInRepo(repo: string, file: string): Promise<Uint8Array> {
  const proc = Bun.spawn(['git', '-C', repo, 'show', `archive:${file}`], { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
  if (exitCode !== 0) throw new Error(`git show archive:${file} failed`);
  return new Uint8Array(stdout);
}
