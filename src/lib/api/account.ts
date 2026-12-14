import { randomUUID } from 'node:crypto';
import ky, { type KyInstance } from 'ky';
import type { Config } from '../config.js';
import type { AccountAuth } from '../configAuth.js';
import { LysSession } from '../lys.js';
import { account as accountSchemas, envelope as envelopeSchemas } from './schemas/index.js';

// Game-client lys requests are unsigned (no Lys-Sign/Timestamp/Nonce) and
// carry sdk-* headers plus a per-login Lys-SessionId. Verified live.
const GAME_USER_AGENT = 'SilverPalace/UE5-CL-0 (http-legacy) Windows/10.0.22000.1.0.64bit';
const APP_ID = 'silver';
const PLATFORM = 'windows_oversea_release';
const SERVER_NODE = 'SG';

export class AccountApi {
  public readonly api: KyInstance;
  private readonly session: LysSession;
  private readonly sessionId: string;
  private readonly udid: string;

  public constructor(
    public readonly config: Config,
    private readonly auth: AccountAuth,
  ) {
    this.session = new LysSession(config, {
      serverPubKeyB64: config.cipher.lys.serverPubKeyAccount,
      service: 'app',
    });
    this.sessionId = randomUUID().toUpperCase();
    this.udid = auth.udid ?? config.launch.udid;
    this.api = ky.create({
      headers: { 'User-Agent': GAME_USER_AGENT },
      timeout: config.network.timeout,
      retry: { limit: config.network.retryCount },
    });
  }

  private async post(path: string, plain: Record<string, unknown>, channelNameHeader: string) {
    const ciphertextRaw = this.session.encrypt(Buffer.from(JSON.stringify(plain), 'utf8'));
    const headers: Record<string, string> = {
      'sdk-udid': this.udid,
      'sdk-appid': APP_ID,
      'sdk-channelname': channelNameHeader,
      'sdk-gameversion': 'UE5-CL-0',
      'sdk-platform': PLATFORM,
      'content-type': 'application/json',
      'Lys-TraceId': randomUUID().toUpperCase(),
      'Lys-DcAppId': 'silver_pcen_prod',
      'Lys-SessionId': this.sessionId,
      'Lys-PageSource': 'login',
      'Lys-Service': 'app',
      'Lys-Client-Pub': this.session.clientPubB64,
      'lys-request-base64encoded': 'true',
    };
    const url = `${this.config.api.base.accountLogin.replace(/\/+$/, '')}${path}`;
    const json: unknown = await this.api.post(url, { body: ciphertextRaw.toString('base64'), headers }).json();
    const envelope = envelopeSchemas.lysEnvelopeSchema.parse(json);
    if (envelope.code !== 0) {
      throw new Error(`API responded with non-zero code: ${path} -> ${envelope.code} (${envelope.message ?? ''})`);
    }
    if (envelope.data === undefined || envelope.data === null) {
      throw new Error(`API responded without data: ${path}`);
    }
    const plainRsp = this.session.decrypt(Buffer.from(envelope.data, 'base64'));
    const rspJson: unknown = JSON.parse(plainRsp.toString('utf8'));
    return accountSchemas.TokenResponseSchema.parse(rspJson);
  }

  // Cache-based re-authentication. Returns fresh channelToken/heiToken with
  // a slid-forward expireTime (now + 30 days); token strings may be unchanged.
  public fetchCurrentToken(): Promise<accountSchemas.TokenResponse> {
    return this.post(
      '/api/v3/fetchCurrentToken',
      {
        appId: APP_ID,
        channelName: 'email_onekey',
        channelToken: this.auth.channelToken,
        heiToken: this.auth.heiToken,
        udid: this.udid,
        channelAppId: '',
        platform: PLATFORM,
        serverNode: SERVER_NODE,
      },
      'email_onekey',
    );
  }

  // Email+password login. Implemented for future use; the archiver currently
  // only runs on cached tokens (config_auth.yaml) and never calls this.
  // The password travels inside the JSON string carried by extraParams, and
  // the outer channelName is "email" while the header stays "email_onekey".
  public safeLogin(email: string, password: string): Promise<accountSchemas.TokenResponse> {
    const inner = JSON.stringify({ account: email, password });
    return this.post(
      '/api/v3/safeLogin',
      {
        channelName: 'email',
        extraParams: inner,
        platform: PLATFORM,
        appId: APP_ID,
        serverNode: SERVER_NODE,
        udid: this.udid,
        deviceBrand: 'Windows',
        deviceModel: 'unknown',
      },
      'email_onekey',
    );
  }
}
