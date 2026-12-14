import ky, { type KyInstance } from 'ky';
import type { ZodType } from 'zod';
import type { Config } from '../config.js';
import { game as gameSchemas } from './schemas/index.js';

export interface GameGetResult<T> {
  readonly req: Record<string, string>;
  readonly rsp: T;
}

export interface QueryVersionResParams {
  readonly baseUrl: string;
  readonly region: string;
  readonly plat: string;
  readonly ver: string;
}

export interface QueryVersionResAuthParams extends QueryVersionResParams {
  readonly udid: string;
  readonly channelToken: string;
  readonly heiToken: string;
}

export const REDACTED = '<REDACTED>';

// Plain GET game APIs (no lys encryption). `platform` is intentionally not sent:
// both endpoints ignore it (fuzz-verified).
const CLIENT_URL_PATH = '/1.0/Release/query_client_url';
const QUERY_VERSION_RES_PATH = '/1.0/Release/queryversionres';

const NOTICE_PATH = '/1.0/Release';

// Fuzz-verified (2026-12-15): areaType/channelFlag/platform are ignored by
// the server; userPlatform must match exactly to include platform-targeted
// notices. language and showPosition are intentionally omitted: without
// language every locale's content is returned, and without showPosition the
// full unfiltered notice set is returned.
const NOTICE_PARAMS: Record<string, string> = {
  areaType: '0',
  userPlatform: 'windows_oversea_release',
  channelFlag: 'official',
  platform: 'Win64',
};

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
    return { req: params, rsp: dataSchema.parse(json) };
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

  public notice(baseUrl: string): Promise<GameGetResult<gameSchemas.Notice>> {
    return this.get(baseUrl, NOTICE_PATH, { ...NOTICE_PARAMS }, gameSchemas.NoticeSchema);
  }

  // Authenticated variant: returns the full hotupdate manifest (all versions'
  // zips) instead of the unauthenticated Data:[]. The returned req has the
  // tokens and udid replaced with <REDACTED> so callers can archive it verbatim
  // (udid is not a credential and the server ignores its value, but it is a
  // persistent device identifier that should not land in the public archive).
  public async queryVersionResAuth(
    options: QueryVersionResAuthParams,
  ): Promise<GameGetResult<gameSchemas.QueryVersionRes>> {
    const params: Record<string, string> = {
      ver: options.ver,
      env: 'Release',
      plat: options.plat,
      region: options.region,
      udid: options.udid,
      app_id: 'silver',
      channel_name: 'email',
      channel_token: options.channelToken,
      hei_token: options.heiToken,
      auth_ver: 'V3',
    };
    const result = await this.get(options.baseUrl, QUERY_VERSION_RES_PATH, params, gameSchemas.QueryVersionResSchema);
    return {
      req: { ...params, udid: REDACTED, channel_token: REDACTED, hei_token: REDACTED },
      rsp: result.rsp,
    };
  }
}
