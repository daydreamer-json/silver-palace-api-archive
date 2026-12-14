import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import type { Config } from './config.js';

export const LYS_SERVICE = 'launch-server';

const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

function sha256(data: Buffer): Buffer {
  return createHash('sha256').update(data).digest();
}

export interface LysSessionOptions {
  readonly serverPubKeyB64?: string;
  readonly service?: string;
}

// One ephemeral EC P-256 session per run: ECDH shared X -> SHA256 -> AES-256-GCM key.
export class LysSession {
  public readonly clientPubB64: string;
  public readonly service: string;
  private readonly key: Buffer;
  private readonly signKey: Buffer;

  public constructor(config: Config, options: LysSessionOptions = {}) {
    const lys = config.cipher.lys;
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const serverPub = createPublicKey({
      key: Buffer.from(options.serverPubKeyB64 ?? lys.serverPubKeyLaunch, 'base64'),
      format: 'der',
      type: 'spki',
    });
    const shared = diffieHellman({ privateKey, publicKey: serverPub });
    this.key = sha256(shared);
    this.clientPubB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    this.signKey = Buffer.from(lys.signKeyHex, 'hex');
    this.service = options.service ?? LYS_SERVICE;
  }

  // Wire format: nonce(12B) || ciphertext || tag(16B)
  public encrypt(plain: Buffer): Buffer {
    const nonce = randomBytes(NONCE_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]);
  }

  public decrypt(raw: Buffer): Buffer {
    if (raw.length < NONCE_LENGTH + TAG_LENGTH) {
      throw new Error(`lys ciphertext too short: ${raw.length} bytes`);
    }
    const nonce = raw.subarray(0, NONCE_LENGTH);
    const tag = raw.subarray(raw.length - TAG_LENGTH);
    const ciphertext = raw.subarray(NONCE_LENGTH, raw.length - TAG_LENGTH);
    const decipher = createDecipheriv('aes-256-gcm', this.key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  public sign(timestamp: string, nonce: string, ciphertextRaw: Buffer): string {
    const bodyHash = createHash('sha256').update(ciphertextRaw).digest('hex');
    const message = `${this.service}\n${timestamp}\n${nonce}\n${bodyHash}`;
    return createHmac('sha256', this.signKey).update(message, 'utf8').digest('hex');
  }

  public newNonce(): string {
    return randomUUID();
  }
}

// AES-192-CBC (PKCS#7 auto-unpadded by node:crypto) for manifest encryptData payloads.
export function decryptAes192Cbc(config: Config, raw: Buffer): Buffer {
  const { aes192KeyHex, aes192IvHex } = config.cipher.lys;
  const decipher = createDecipheriv('aes-192-cbc', Buffer.from(aes192KeyHex, 'hex'), Buffer.from(aes192IvHex, 'hex'));
  return Buffer.concat([decipher.update(raw), decipher.final()]);
}
