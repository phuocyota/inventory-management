import http from 'node:http';
import https from 'node:https';
import { assertLiteralHostAllowed, BlockedAddressError, guardedLookup } from './url-guard.js';

export interface SendResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  durationMs: number;
}

const MAX_RESPONSE_BYTES = 4096;

/**
 * POST một webhook: không follow redirect (3xx = thất bại), timeout tổng, chỉ đọc tối đa 4KB response rồi bỏ
 * (không lưu body). Lỗi mạng/SSRF trả về dạng kết quả, không ném.
 */
export function postWebhook(
  url: string,
  headers: Record<string, string>,
  body: string,
  opts: { timeoutMs: number; allowPrivateNetworks: boolean },
): Promise<SendResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: Omit<SendResult, 'durationMs'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, durationMs: Date.now() - started });
    };
    let u: URL;
    try {
      u = new URL(url);
      assertLiteralHostAllowed(u, opts.allowPrivateNetworks);
    } catch (e) {
      settled = true;
      resolve({ ok: false, status: null, error: (e as Error).message.slice(0, 1000), durationMs: 0 });
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        lookup: guardedLookup(opts.allowPrivateNetworks) as never,
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        let read = 0;
        res.on('data', (chunk: Buffer) => {
          read += chunk.length;
          if (read > MAX_RESPONSE_BYTES) res.destroy();
        });
        const finish = () =>
          done(status >= 200 && status < 300 ? { ok: true, status, error: null } : { ok: false, status, error: status >= 300 && status < 400 ? 'redirect không được theo (HTTP ' + status + ')' : 'HTTP ' + status });
        res.on('end', finish);
        res.on('close', finish);
        res.on('error', finish);
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error('timeout sau ' + opts.timeoutMs + 'ms'));
    }, opts.timeoutMs);
    req.on('error', (e) => {
      const msg = e instanceof BlockedAddressError ? e.message : (e as NodeJS.ErrnoException).code ? (e as NodeJS.ErrnoException).code + ': ' + e.message : e.message;
      done({ ok: false, status: null, error: msg.slice(0, 1000) });
    });
    req.end(body);
  });
}
