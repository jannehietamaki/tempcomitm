/**
 * Local stand-in for the e3.lvi.eu machine API, used when the cloud is
 * unreachable so the controller keeps getting answers (and commands can
 * still be injected into query/check responses).
 *
 * Every cloud response observed so far has the same shape:
 *
 *   {"code":"<c>","data":{"100":"<encoded server time>"}}
 *
 *   query/check                   -> code "2" (nothing to do; the proxy's
 *                                    mutator turns it into code "1" + command)
 *   sandbox/get_current_timestamp -> code "1"
 *   everything else (device/edit, stats/insert, zone/edit_all, ...) -> code "8"
 *
 * "100" is the server's Unix time in seconds, 10 digits, each digit shifted
 * by a fixed per-position offset (verified against 400+ logged responses).
 */

import type { ParsedResponse } from './http-parser.js';

const TS_OFFSETS = [57, 50, 53, 51, 51, 50, 50, 48, 51, 54];

/** Encode Unix seconds the way the cloud does in data["100"]. */
export function encodeCloudTimestamp(unixSeconds: number): string {
  const digits = String(Math.floor(unixSeconds)).padStart(TS_OFFSETS.length, '0');
  return Array.from(digits)
    .map((d, i) => String.fromCharCode(d.charCodeAt(0) + TS_OFFSETS[i % TS_OFFSETS.length]!))
    .join('');
}

/** Decode data["100"] back to Unix seconds (NaN if it doesn't fit the scheme). */
export function decodeCloudTimestamp(encoded: string): number {
  const digits = Array.from(encoded)
    .map((c, i) => String.fromCharCode(c.charCodeAt(0) - TS_OFFSETS[i % TS_OFFSETS.length]!))
    .join('');
  return /^\d+$/.test(digits) ? parseInt(digits, 10) : NaN;
}

/** The response code the cloud uses for a given request path. */
export function localResponseCode(path: string): string {
  if (path.includes('/machine/query/check/')) return '2';
  if (path.includes('/machine/sandbox/get_current_timestamp/')) return '1';
  return '8';
}

export function localResponseBody(path: string, now: Date = new Date()): string {
  return JSON.stringify({
    code: localResponseCode(path),
    data: { '100': encodeCloudTimestamp(now.getTime() / 1000) },
  });
}

/** A complete HTTP response mimicking the cloud's, for the given request path. */
export function buildLocalResponse(path: string, now: Date = new Date()): ParsedResponse {
  const body = localResponseBody(path, now);
  const headers: Record<string, string> = {
    'date': now.toUTCString(),
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body, 'latin1')),
    'connection': 'keep-alive',
    'cache-control': 'no-cache, no-store, max-age=0, must-revalidate',
    'pragma': 'no-cache',
    'expires': '0',
  };
  const head =
    'HTTP/1.1 200 OK\r\n' +
    Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') +
    '\r\n\r\n';
  return {
    version: 'HTTP/1.1',
    status: 200,
    reason: 'OK',
    headers,
    body,
    raw: Buffer.concat([Buffer.from(head, 'latin1'), Buffer.from(body, 'latin1')]),
  };
}
