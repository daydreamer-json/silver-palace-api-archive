import logger from './logger.js';

// Minimal GitHub Releases API client for the mirror destination repo.
// JSON calls go through fetch so pagination Link headers stay accessible;
// asset upload streams the file (see uploadAsset).

export interface ReleaseInfo {
  readonly id: number;
  readonly tag: string;
  readonly uploadUrl: string;
}

export interface ReleaseAssetInfo {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  readonly state: string;
  readonly browserDownloadUrl: string;
}

export interface ReleaseClient {
  ensureRepoHasCommit(): Promise<void>;
  listReleases(): Promise<ReleaseInfo[]>;
  createRelease(tag: string): Promise<ReleaseInfo>;
  listAssets(releaseId: number): Promise<ReleaseAssetInfo[]>;
  deleteAsset(assetId: number): Promise<void>;
  uploadAsset(release: ReleaseInfo, name: string, filePath: string): Promise<ReleaseAssetInfo>;
}

export class GitHubApiError extends Error {
  public constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

const TAG_PATTERN = /^rel(\d+)$/;

export function parseReleaseTag(tag: string): number | null {
  const match = TAG_PATTERN.exec(tag);
  return match === null ? null : Number.parseInt(match[1] ?? '', 10);
}

// Next release tag: rel00000 for the first release, then max+1 zero-padded
// to at least 5 digits (rel100000 keeps growing naturally).
export function nextReleaseTag(tags: readonly string[]): string {
  let max = -1;
  for (const tag of tags) {
    const parsed = parseReleaseTag(tag);
    if (parsed !== null && parsed > max) max = parsed;
  }
  return `rel${String(max + 1).padStart(5, '0')}`;
}

interface RawRelease {
  readonly id?: unknown;
  readonly tag_name?: unknown;
  readonly upload_url?: unknown;
}

interface RawAsset {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly size?: unknown;
  readonly state?: unknown;
  readonly browser_download_url?: unknown;
}

function toRelease(raw: RawRelease): ReleaseInfo {
  if (typeof raw.id !== 'number' || typeof raw.tag_name !== 'string' || typeof raw.upload_url !== 'string') {
    throw new Error(`unexpected release payload: ${JSON.stringify(raw)}`);
  }
  return { id: raw.id, tag: raw.tag_name, uploadUrl: raw.upload_url };
}

function toAsset(raw: RawAsset): ReleaseAssetInfo {
  if (
    typeof raw.id !== 'number' ||
    typeof raw.name !== 'string' ||
    typeof raw.size !== 'number' ||
    typeof raw.browser_download_url !== 'string'
  ) {
    throw new Error(`unexpected asset payload: ${JSON.stringify(raw)}`);
  }
  return {
    id: raw.id,
    name: raw.name,
    size: raw.size,
    state: typeof raw.state === 'string' ? raw.state : 'uploaded',
    browserDownloadUrl: raw.browser_download_url,
  };
}

function nextLinkUrl(linkHeader: string | null): string | null {
  if (linkHeader === null) return null;
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part.trim());
    if (match !== null) return match[1] ?? null;
  }
  return null;
}

export class GitHubReleasesClient implements ReleaseClient {
  private readonly baseUrl = 'https://api.github.com';
  private readonly headers: Record<string, string>;

  public constructor(
    private readonly owner: string,
    private readonly repo: string,
    token: string,
  ) {
    this.headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'silver-palace-api-archive',
    };
  }

  private repoPath(suffix: string): string {
    return `${this.baseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${suffix}`;
  }

  private async request(url: string, init?: RequestInit): Promise<Response> {
    const headers = { ...this.headers };
    if (init?.headers !== undefined) Object.assign(headers, init.headers);
    const response = await fetch(url, { ...init, headers });
    if (!response.ok) {
      let detail = '';
      try {
        const body = (await response.json()) as { message?: unknown };
        detail = typeof body.message === 'string' ? body.message : '';
      } catch {
        detail = '';
      }
      throw new GitHubApiError(
        response.status,
        `GitHub API ${init?.method ?? 'GET'} ${url} -> ${response.status} ${detail}`,
      );
    }
    return response;
  }

  private async getPaginated<T>(firstUrl: string, mapItem: (raw: never) => T): Promise<T[]> {
    const items: T[] = [];
    let url: string | null = firstUrl;
    while (url !== null) {
      const response = await this.request(url);
      const page = (await response.json()) as unknown[];
      for (const raw of page) items.push(mapItem(raw as never));
      url = nextLinkUrl(response.headers.get('link'));
    }
    return items;
  }

  // Creating a release auto-creates its tag, which needs an existing commit
  // in the target repo. Fail early with an actionable message otherwise.
  public async ensureRepoHasCommit(): Promise<void> {
    const repoResponse = await this.request(this.repoPath(''));
    const repo = (await repoResponse.json()) as { default_branch?: unknown };
    const branch = typeof repo.default_branch === 'string' && repo.default_branch !== '' ? repo.default_branch : 'main';
    try {
      await this.request(this.repoPath(`/git/ref/heads/${encodeURIComponent(branch)}`));
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) {
        throw new Error(
          `mirror repo ${this.owner}/${this.repo} has no commit on branch ${branch}; create an initial commit before mirroring`,
        );
      }
      throw error;
    }
  }

  public async listReleases(): Promise<ReleaseInfo[]> {
    return this.getPaginated<ReleaseInfo>(this.repoPath('/releases?per_page=100'), (raw) =>
      toRelease(raw as RawRelease),
    );
  }

  public async createRelease(tag: string): Promise<ReleaseInfo> {
    try {
      const response = await this.request(this.repoPath('/releases'), {
        method: 'POST',
        body: JSON.stringify({
          tag_name: tag,
          name: 'Untitled',
          body: 'nothing to explain',
          draft: false,
          prerelease: false,
        }),
      });
      return toRelease((await response.json()) as RawRelease);
    } catch (error) {
      // A concurrent/previous run may have created the same tag first.
      if (error instanceof GitHubApiError && error.status === 422) {
        logger.warn(`createRelease ${tag} returned 422; fetching existing release by tag`);
        const response = await this.request(this.repoPath(`/releases/tags/${encodeURIComponent(tag)}`));
        return toRelease((await response.json()) as RawRelease);
      }
      throw error;
    }
  }

  public async listAssets(releaseId: number): Promise<ReleaseAssetInfo[]> {
    return this.getPaginated<ReleaseAssetInfo>(this.repoPath(`/releases/${releaseId}/assets?per_page=100`), (raw) =>
      toAsset(raw as RawAsset),
    );
  }

  public async deleteAsset(assetId: number): Promise<void> {
    await this.request(this.repoPath(`/releases/assets/${assetId}`), { method: 'DELETE' });
  }

  public async uploadAsset(release: ReleaseInfo, name: string, filePath: string): Promise<ReleaseAssetInfo> {
    const base = release.uploadUrl.replace(/\{\?name,label\}$/, '');
    const separator = base.includes('?') ? '&' : '?';
    const url = `${base}${separator}name=${encodeURIComponent(name)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...this.headers, 'Content-Type': 'application/octet-stream' },
      body: Bun.file(filePath),
    });
    if (!response.ok) {
      let detail = '';
      try {
        const body = (await response.json()) as { message?: unknown };
        detail = typeof body.message === 'string' ? body.message : '';
      } catch {
        detail = '';
      }
      throw new GitHubApiError(response.status, `GitHub asset upload ${name} -> ${response.status} ${detail}`);
    }
    return toAsset((await response.json()) as RawAsset);
  }
}
