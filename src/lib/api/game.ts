import ky, { type KyInstance } from 'ky';
import type { ZodType } from 'zod';
import type { Config } from '../config.js';
import { game as gameSchemas } from './schemas/index.js';

export interface GameGetResult<T> {
  readonly req: { readonly url: string; readonly params: Record<string, string> };
  readonly rsp: T;
}

export interface QueryVersionResParams {
  readonly baseUrl: string;
  readonly region: string;
  readonly plat: string;
  readonly ver: string;
}

// Plain GET game APIs (no lys encryption). `platform` is intentionally not sent:
// both endpoints ignore it (fuzz-verified).
const CLIENT_URL_PATH = '/1.0/Release/query_client_url';
const QUERY_VERSION_RES_PATH = '/1.0/Release/queryversionres';

// branch/ver must match the game version in principle; fixed at 1.0 for now.
const CLIENT_URL_PARAMS: Record<string, string> = {
  branch: '1.0',
  tag: 'Release',
  plat: 'Win64',
  env: 'Release',
  ver: '1.0.0.0',
  region: 'glb_release',
};

export class GameApi {
  public readonly api: KyInstance;

  public constructor(public readonly config: Config) {
    this.api = ky.create({
      headers: { 'User-Agent': config.network.userAgent.minimum },
      timeout: config.network.timeout,
      retry: { limit: config.network.retryCount },
    });
  }

  private async get<T>(
    baseUrl: string,
    endpointPath: string,
    params: Record<string, string>,
    dataSchema: ZodType<T>,
  ): Promise<GameGetResult<T>> {
    const url = `${baseUrl.replace(/\/+$/, '')}${endpointPath}?${new URLSearchParams(params).toString()}`;
    const json: unknown = await this.api.get(url).json();
    return { req: { url, params }, rsp: dataSchema.parse(json) };
  }

  public queryClientUrl(): Promise<GameGetResult<gameSchemas.QueryClientUrl>> {
    return this.get(
      this.config.api.base.globalUrlSvr,
      CLIENT_URL_PATH,
      { ...CLIENT_URL_PARAMS },
      gameSchemas.QueryClientUrlSchema,
    );
  }

  public queryVersionRes(options: QueryVersionResParams): Promise<GameGetResult<gameSchemas.QueryVersionRes>> {
    return this.get(
      options.baseUrl,
      QUERY_VERSION_RES_PATH,
      { ver: options.ver, env: 'Release', plat: options.plat, region: options.region },
      gameSchemas.QueryVersionResSchema,
    );
  }
}
