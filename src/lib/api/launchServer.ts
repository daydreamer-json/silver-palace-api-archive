import { createHash } from 'node:crypto';
import ky, { type KyInstance } from 'ky';
import type { ZodType } from 'zod';
import type { Config } from '../config.js';
import { REDACTED } from './game.js';
import { LYS_SERVICE, LysSession } from '../lys.js';
import { envelope as envelopeSchemas, launchServer as launchServerSchemas } from './schemas/index.js';

export interface PostResult<T> {
  readonly req: Record<string, string>;
  readonly rsp: T;
}

const APP_ID = 'silver';
const CHANNEL_NAME = 'he';
const LAUNCH_PLATFORM = 'official';
const PLATFORM = 'pc';

export class LaunchServerApi {
  public readonly api: KyInstance;
  private readonly session: LysSession;
  private readonly launchId: string;

  public constructor(public readonly config: Config) {
    this.session = new LysSession(config);
    this.launchId =
      config.launch.launchId !== ''
        ? config.launch.launchId
        : createHash('md5').update(config.launch.udid, 'utf8').digest('hex');
    this.api = ky.create({
      headers: { 'User-Agent': config.network.userAgent.minimum },
      timeout: config.network.timeout,
      retry: { limit: config.network.retryCount },
    });
  }

  private baseReq(): Record<string, string> {
    return {
      appId: APP_ID,
      channelName: CHANNEL_NAME,
      clientIp: this.config.launch.clientIp,
      launchPlatform: LAUNCH_PLATFORM,
      platform: PLATFORM,
    };
  }

  private udidReq(): Record<string, string> {
    return {
      appId: APP_ID,
      clientIp: this.config.launch.clientIp,
      launchPlatform: LAUNCH_PLATFORM,
      udid: this.config.launch.udid,
    };
  }

  private async post<T>(
    endpointPath: string,
    req: Record<string, string>,
    dataSchema: ZodType<T>,
    extraHeaders?: Record<string, string>,
  ): Promise<PostResult<T>> {
    const { launch } = this.config;
    const plain = Buffer.from(JSON.stringify(req), 'utf8');
    const ciphertextRaw = this.session.encrypt(plain);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = this.session.newNonce();
    const headers: Record<string, string> = {
      'sdk-udid': launch.udid,
      'sdk-launch-id': this.launchId,
      'sdk-launch-lang': launch.lang,
      'x-launch-version': launch.version,
      'x-game-version': '',
      'lys-client-pub': this.session.clientPubB64,
      'lys-sign': this.session.sign(timestamp, nonce, ciphertextRaw),
      'lys-timestamp': timestamp,
      'lys-nonce': nonce,
      'lys-service': LYS_SERVICE,
      'lys-request-base64encoded': 'true',
      'content-type': 'application/json',
      ...extraHeaders,
    };
    const url = `${this.config.api.base.launchServer}${endpointPath}`;
    const json: unknown = await this.api.post(url, { body: ciphertextRaw.toString('base64'), headers }).json();
    const envelope = envelopeSchemas.lysEnvelopeSchema.parse(json);
    if (envelope.code !== 0) {
      throw new Error(
        `API responded with non-zero code: ${endpointPath} -> ${envelope.code} (${envelope.message ?? ''})`,
      );
    }
    if (envelope.data === undefined || envelope.data === null) {
      throw new Error(`API responded without data: ${endpointPath}`);
    }
    const plainRsp = this.session.decrypt(Buffer.from(envelope.data, 'base64'));
    const rspJson: unknown = JSON.parse(plainRsp.toString('utf8'));
    // udid is a persistent device identifier; never archive its real value.
    const archivedReq = 'udid' in req ? { ...req, udid: REDACTED } : req;
    return { req: archivedReq, rsp: dataSchema.parse(rspJson) };
  }

  public localizationGetCurrentVersion(): Promise<PostResult<launchServerSchemas.Localization>> {
    return this.post('/api/v2/localization/getCurrentVersion', this.baseReq(), launchServerSchemas.LocalizationSchema);
  }

  public launchCheckUpdate(): Promise<PostResult<launchServerSchemas.CheckUpdate>> {
    return this.post('/api/v2/launch/checkUpdate', this.baseReq(), launchServerSchemas.CheckUpdateSchema);
  }

  public templateGetCurrentVersionV2(): Promise<PostResult<launchServerSchemas.Template>> {
    return this.post('/api/v2/template/getCurrentVersionV2', this.udidReq(), launchServerSchemas.TemplateSchema);
  }

  public launchGetGameDataV7(baseVersion = ''): Promise<PostResult<launchServerSchemas.GameData>> {
    return this.post(
      '/api/v2/launch/getGameDataV7',
      {
        appId: APP_ID,
        baseVersion,
        clientIp: this.config.launch.clientIp,
        env: '',
        launchPlatform: LAUNCH_PLATFORM,
        region: '',
      },
      launchServerSchemas.GameDataSchema,
      { 'x-game-region': '', 'x-game-env': '' },
    );
  }

  public launchGetLaunchChangelog(): Promise<PostResult<launchServerSchemas.LaunchChangelog>> {
    return this.post('/api/v2/launch/getLaunchChangelog', this.udidReq(), launchServerSchemas.LaunchChangelogSchema);
  }

  public launchGetMainPackageManifestV7(): Promise<PostResult<launchServerSchemas.MainPackageManifest>> {
    return this.post(
      '/api/v2/launch/getMainPackageManifestV7',
      this.udidReq(),
      launchServerSchemas.MainPackageManifestSchema,
    );
  }
}
