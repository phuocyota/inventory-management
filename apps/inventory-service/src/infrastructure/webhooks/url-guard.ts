import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { DomainError } from '@inventory-platform/core';

export interface UrlPolicy {
  allowHttp: boolean;
  allowPrivateNetworks: boolean;
}

/** Dải không định tuyến công khai: loopback, private, CGNAT, link-local (metadata 169.254.169.254), multicast, dự phòng. */
const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** IP thuộc dải bị chặn (IPv4-mapped IPv6 xét theo IPv4). */
export function isBlockedAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return blocked.check(mapped[1]!, 'ipv4');
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    // dạng ::ffff:7f00:1 (hex) của IPv4-mapped
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
    if (hex) {
      const a = parseInt(hex[1]!, 16);
      const b = parseInt(hex[2]!, 16);
      return blocked.check([a >> 8, a & 255, b >> 8, b & 255].join('.'), 'ipv4');
    }
    return blocked.check(address, 'ipv6');
  }
  return true;
}

function hostOf(u: URL): string {
  return u.hostname.startsWith('[') ? u.hostname.slice(1, -1) : u.hostname;
}

/**
 * Kiểm tĩnh khi tạo/sửa subscription (lớp đầu; kiểm thật sự ở guardedLookup lúc gửi vì DNS có thể đổi):
 * https (trừ WEBHOOK_ALLOW_HTTP), không userinfo, không IP literal/localhost nội bộ (trừ WEBHOOK_ALLOW_PRIVATE_NETWORKS).
 */
export function assertAllowedWebhookUrl(raw: string, policy: UrlPolicy): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new DomainError('WEBHOOK_URL_NOT_ALLOWED', 'URL webhook không hợp lệ');
  }
  if (u.protocol !== 'https:' && !(policy.allowHttp && u.protocol === 'http:')) {
    throw new DomainError('WEBHOOK_URL_NOT_ALLOWED', 'URL webhook phải dùng https', { reason: 'SCHEME' });
  }
  if (u.username || u.password) throw new DomainError('WEBHOOK_URL_NOT_ALLOWED', 'URL webhook không được chứa thông tin đăng nhập', { reason: 'CREDENTIALS' });
  if (u.hash) throw new DomainError('WEBHOOK_URL_NOT_ALLOWED', 'URL webhook không được có fragment', { reason: 'FRAGMENT' });
  if (!policy.allowPrivateNetworks) {
    const host = hostOf(u).toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || (isIP(host) && isBlockedAddress(host))) {
      throw new DomainError('WEBHOOK_URL_NOT_ALLOWED', 'URL webhook trỏ tới mạng nội bộ', { reason: 'PRIVATE_NETWORK' });
    }
  }
  return u;
}

export class BlockedAddressError extends Error {
  constructor(readonly host: string, readonly address: string) {
    super('SSRF guard: ' + host + ' phân giải tới địa chỉ nội bộ ' + address);
    this.name = 'BlockedAddressError';
  }
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * lookup cho http(s).request: kiểm MỌI địa chỉ DNS trả về, kết nối đúng địa chỉ đã kiểm (chống DNS rebinding
 * giữa lúc kiểm và lúc kết nối).
 */
export function guardedLookup(allowPrivateNetworks: boolean) {
  return (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      const list = addresses as LookupAddress[];
      if (!list.length) return callback(Object.assign(new Error('ENOTFOUND ' + hostname), { code: 'ENOTFOUND' }), []);
      if (!allowPrivateNetworks) {
        const bad = list.find((a) => isBlockedAddress(a.address));
        if (bad) return callback(new BlockedAddressError(hostname, bad.address), []);
      }
      if (options.all) return callback(null, list);
      callback(null, list[0]!.address, list[0]!.family);
    });
  };
}

/** IP literal không đi qua lookup ⇒ phải kiểm riêng trước khi gửi. */
export function assertLiteralHostAllowed(u: URL, allowPrivateNetworks: boolean): void {
  const host = hostOf(u);
  if (!allowPrivateNetworks && isIP(host) && isBlockedAddress(host)) throw new BlockedAddressError(host, host);
}
