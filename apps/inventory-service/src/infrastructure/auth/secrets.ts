import argon2 from 'argon2';
import { randomBytes } from 'node:crypto';

export function generateClientId(): string {
  return 'inv_ci_' + randomBytes(12).toString('base64url');
}

export function generateClientSecret(): string {
  return 'inv_cs_' + randomBytes(32).toString('base64url');
}

const ARGON_OPTS = { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 } as const;

export function hashSecret(secret: string): Promise<string> {
  return argon2.hash(secret, ARGON_OPTS);
}

export async function verifySecret(hash: string, secret: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, secret);
  } catch {
    return false;
  }
}

let dummy: Promise<string> | null = null;
/** Hash giả để thời gian phản hồi như nhau khi client_id không tồn tại (chống dò client_id). */
export function dummyHash(): Promise<string> {
  dummy ??= hashSecret(randomBytes(32).toString('base64url'));
  return dummy;
}
