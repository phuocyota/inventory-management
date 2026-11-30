import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DomainError } from '@inventory-platform/core';

/** AES-256-GCM cho secret webhook (cần giải mã để ký nên không băm). Định dạng: iv(12) || tag(16) || ciphertext. */
export class SecretBox {
  private readonly key: Buffer;

  constructor(
    masterKeyBase64: string,
    readonly keyVersion: number,
  ) {
    this.key = Buffer.from(masterKeyBase64, 'base64');
    if (this.key.length !== 32) throw new Error('INVENTORY_MASTER_KEY phải là 32 byte');
  }

  encrypt(plaintext: string): Buffer {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]);
  }

  decrypt(blob: Buffer, keyVersion: number): string {
    if (keyVersion !== this.keyVersion) throw new Error('secret webhook mã hóa bằng key_version ' + keyVersion + ', master key hiện tại là ' + this.keyVersion);
    const d = createDecipheriv('aes-256-gcm', this.key, blob.subarray(0, 12));
    d.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([d.update(blob.subarray(28)), d.final()]).toString('utf8');
  }
}

/** Cấu hình thiếu master key ⇒ không quản lý được webhook (503), phần còn lại của API vẫn chạy. */
export function requireSecretBox(box: SecretBox | null): SecretBox {
  if (!box) throw new DomainError('SERVICE_UNAVAILABLE', 'Webhook chưa được cấu hình (thiếu INVENTORY_MASTER_KEY)');
  return box;
}

export function createSecretBox(config: { INVENTORY_MASTER_KEY?: string; INVENTORY_MASTER_KEY_VERSION: number }): SecretBox | null {
  return config.INVENTORY_MASTER_KEY ? new SecretBox(config.INVENTORY_MASTER_KEY, config.INVENTORY_MASTER_KEY_VERSION) : null;
}

export function generateWebhookSecret(): string {
  return 'whsec_' + randomBytes(32).toString('base64url');
}

export const SIGNATURE_VERSION = 'v1';

/** X-Inventory-Signature: v1=<hex(HMAC_SHA256(secret, timestamp + "." + body))> (API_CONTRACTS §Webhooks). */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  return SIGNATURE_VERSION + '=' + createHmac('sha256', secret).update(timestamp + '.' + body).digest('hex');
}

/** Phía nhận (dùng cho test; SDK P3-02 có webhooks.verify tương đương). */
export function verifyWebhookSignature(secret: string, timestamp: number, body: string, header: string, nowSeconds: number, toleranceSeconds = 300): boolean {
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(signWebhook(secret, timestamp, body));
  return header.split(',').some((part) => {
    const got = Buffer.from(part.trim());
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}
