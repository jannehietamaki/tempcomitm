/**
 * TCP MITM proxy for Tempco/Purmo heating system traffic.
 *
 * - HTTP port: parses requests/responses, emits events, supports response mutation;
 *   answers the controller locally when the cloud is unreachable (see cloud.ts)
 * - HTTPS port: pure TCP passthrough (no TLS termination)
 */

import { createServer, Socket, Server } from 'node:net';
import { EventEmitter } from 'node:events';
import { HttpParser, ParsedRequest, ParsedResponse } from './http-parser.js';
import type { Config } from './config.js';
import { buildLocalResponse } from './cloud.js';

export interface Transaction {
  timestamp: string;
  clientAddress: string;
  request: ParsedRequest;
  response: ParsedResponse;
}

export type ResponseMutator = (path: string, body: string) => string | null;
export type RequestMutator = (path: string) => string | null;

export class TempcoProxy extends EventEmitter {
  private readonly config: Config;
  private httpServer: Server | null = null;
  private httpsServer: Server | null = null;
  private mutator: ResponseMutator | null = null;
  private requestMutator: RequestMutator | null = null;

  constructor(config: Config) {
    super();
    this.config = config;
  }

  /**
   * Register a callback that may mutate response bodies before they are
   * forwarded to the client.  The mutator receives the request path and
   * the original response body string.  Return a replacement string to
   * mutate, or null to leave the response untouched.
   */
  setResponseMutator(mutator: ResponseMutator): void {
    this.mutator = mutator;
  }

  setRequestMutator(mutator: RequestMutator): void {
    this.requestMutator = mutator;
  }

  /**
   * Start listening on both HTTP and HTTPS ports.
   */
  async start(): Promise<void> {
    await Promise.all([this.startHttp(), this.startHttps()]);
  }

  /**
   * Gracefully stop both servers.
   */
  async stop(): Promise<void> {
    const promises: Promise<void>[] = [];
    if (this.httpServer) {
      promises.push(
        new Promise<void>((resolve) => this.httpServer!.close(() => resolve())),
      );
    }
    if (this.httpsServer) {
      promises.push(
        new Promise<void>((resolve) => this.httpsServer!.close(() => resolve())),
      );
    }
    await Promise.all(promises);
    this.httpServer = null;
    this.httpsServer = null;
  }

  // ── HTTP proxy (parsed) ──────────────────────────────────────────────

  private startHttp(): Promise<void> {
    return new Promise((resolve, reject) => {
      let started = false;

      this.httpServer = createServer((clientSocket) => {
        this.handleHttpConnection(clientSocket);
      });

      this.httpServer.on('error', (err) => {
        if (!started) {
          reject(err);
        } else {
          this.emit('error', err);
        }
      });

      this.httpServer.listen(
        this.config.httpPort,
        this.config.listenHost,
        () => {
          started = true;
          console.log(
            `[proxy] HTTP listening on ${this.config.listenHost}:${this.config.httpPort} -> ${this.config.upstreamHost}:${this.config.upstreamHttpPort}`,
          );
          resolve();
        },
      );
    });
  }

  private handleHttpConnection(clientSocket: Socket): void {
    const clientAddr = `${clientSocket.remoteAddress}:${clientSocket.remotePort}`;
    console.log(`[proxy] connection from ${clientAddr}`);

    const { localFallback, upstreamConnectTimeoutMs, upstreamResponseTimeoutMs } = this.config;

    // Local mode: answer the controller ourselves instead of the cloud. Entered
    // when the cloud can't be reached or doesn't answer in time; while the
    // cloud is known to be down, new connections start in local mode.
    let local = localFallback && Date.now() < this.upstreamDownUntil;
    let upstreamSocket: Socket | null = null;
    let connectTimer: NodeJS.Timeout | null = null;
    let responseTimer: NodeJS.Timeout | null = null;

    const reqParser = new HttpParser();
    const respParser = new HttpParser();
    const pendingRequests: ParsedRequest[] = [];

    const clearTimers = () => {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      if (responseTimer) { clearTimeout(responseTimer); responseTimer = null; }
    };

    // Send a (possibly mutated) response to the controller and emit events.
    const deliver = (matchedReq: ParsedRequest | undefined, resp: ParsedResponse, source: string) => {
      const reqPath = matchedReq?.path ?? '';
      if (reqPath.includes('/machine/')) {
        console.log(`[proxy] <-- ${resp.status} (${source}) ${reqPath.substring(0, 80)}`);
        console.log(`[proxy] body: ${resp.body.substring(0, 500)}`);
      }
      const outbound = this.maybeApplyMutation(matchedReq, resp);
      try { clientSocket.write(outbound.raw); } catch { /* client may already be closed */ }
      this.emit('response', outbound, clientAddr);
      if (matchedReq) {
        const transaction: Transaction = {
          timestamp: new Date().toISOString(),
          clientAddress: clientAddr,
          request: matchedReq,
          response: outbound,
        };
        this.emit('transaction', transaction);
      }
    };

    const answerLocally = (req: ParsedRequest) => {
      deliver(req, buildLocalResponse(req.path), 'local');
    };

    const goLocal = (reason: string) => {
      if (local) return;
      if (!localFallback) {
        console.log(`[proxy] upstream problem (${clientAddr}): ${reason}`);
        cleanup();
        return;
      }
      local = true;
      clearTimers();
      this.markUpstreamDown(reason);
      if (upstreamSocket) {
        const s = upstreamSocket;
        upstreamSocket = null;
        s.removeAllListeners();
        s.on('error', () => { /* ignore late errors */ });
        s.destroy();
      }
      // Everything still waiting for the cloud gets a local answer, in order.
      while (pendingRequests.length > 0) answerLocally(pendingRequests.shift()!);
    };

    const armResponseTimer = () => {
      if (responseTimer || pendingRequests.length === 0) return;
      responseTimer = setTimeout(() => {
        responseTimer = null;
        goLocal(`no response in ${upstreamResponseTimeoutMs} ms`);
      }, upstreamResponseTimeoutMs);
    };

    const cleanup = () => {
      clearTimers();
      clientSocket.destroy();
      upstreamSocket?.destroy();
    };

    if (!local) {
      const sock = new Socket();
      upstreamSocket = sock;
      connectTimer = setTimeout(() => {
        connectTimer = null;
        goLocal(`connect timeout ${upstreamConnectTimeoutMs} ms`);
      }, upstreamConnectTimeoutMs);
      sock.connect(this.config.upstreamHttpPort, this.config.upstreamHost, () => {
        if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      });

      // Upstream -> Client
      sock.on('data', (chunk: Buffer) => {
        try {
          respParser.feedData(chunk);
          let resp: ParsedResponse | null;
          while ((resp = respParser.getResponse()) !== null) {
            if (responseTimer) { clearTimeout(responseTimer); responseTimer = null; }
            this.markUpstreamUp();
            deliver(pendingRequests.shift(), resp, 'cloud');
          }
          armResponseTimer();
        } catch (err) {
          // Fallback: if parsing fails entirely, forward raw data so
          // the connection is not broken.
          try { clientSocket.write(chunk); } catch { /* ignore */ }
          this.emit('error', new Error(`Response parse error: ${err}`));
        }
      });

      sock.on('error', (err) => {
        if (pendingRequests.length > 0 || connectTimer) {
          goLocal(err.message);
        } else {
          console.log(`[proxy] upstream error (${clientAddr}): ${err.message}`);
          if (localFallback) goLocal(err.message); else cleanup();
        }
      });

      sock.on('end', () => {
        if (local) return;
        if (pendingRequests.length > 0) { goLocal('upstream closed with requests pending'); return; }
        try { clientSocket.end(); } catch { /* ignore */ }
      });

      sock.on('close', () => {
        if (local) return;
        if (pendingRequests.length > 0) { goLocal('upstream closed with requests pending'); return; }
        clearTimers();
        clientSocket.destroy();
      });
    }

    // Client -> Upstream (parse first, mutate if needed, then forward)
    clientSocket.on('data', (chunk: Buffer) => {
      try {
        reqParser.feedData(chunk);
        let req: ParsedRequest | null;
        let parsedAny = false;
        while ((req = reqParser.getRequest()) !== null) {
          parsedAny = true;
          console.log(`[proxy] ${clientAddr} ${req.method} ${req.path.substring(0, 120)}${local ? ' [local]' : ''}`);

          this.emit('request', req, clientAddr);
          // Always emit deviceEdit from the ORIGINAL path (what the controller sent)
          // so we can detect when the controller actually accepts the new value
          this.maybeEmitDeviceEdit(req.path);
          this.maybeEmitZoneEditAll(req.path);
          this.maybeEmitStatsInsert(req.path);

          if (local || !upstreamSocket) {
            answerLocally(req);
            continue;
          }

          // Try to mutate the request path (e.g. inject pending values)
          const mutatedPath = this.requestMutator?.(req.path) ?? null;
          const out = mutatedPath !== null ? rebuildRequestRaw(req.raw, mutatedPath) : req.raw;
          if (mutatedPath !== null) console.log(`[proxy] mutated request for ${clientAddr}`);
          pendingRequests.push(req);
          try { upstreamSocket.write(out); } catch { /* closed; error handler goes local */ }
          armResponseTimer();
        }
        if (!parsedAny && reqParser.bufferedBytes === 0 && !local && upstreamSocket) {
          // No complete request parsed - forward raw chunk to keep connection alive
          try { upstreamSocket.write(chunk); } catch { /* closed */ }
        }
      } catch (err) {
        console.error(`[proxy] parse error from ${clientAddr}: ${err}`);
        this.emit('error', new Error(`Request parse error: ${err}`));
        // Fallback: forward raw data so connection isn't broken
        if (!local && upstreamSocket) {
          try { upstreamSocket.write(chunk); } catch { /* closed */ }
        }
      }
    });

    clientSocket.on('error', (err) => {
      console.log(`[proxy] client error (${clientAddr}): ${err.message}`);
      cleanup();
    });

    clientSocket.on('close', () => {
      clearTimers();
      upstreamSocket?.destroy();
    });

    clientSocket.on('end', () => {
      if (upstreamSocket) {
        try { upstreamSocket.end(); } catch { /* ignore */ }
      } else {
        try { clientSocket.end(); } catch { /* ignore */ }
      }
    });
  }

  // ── Cloud reachability ───────────────────────────────────────────────

  /** null = unknown yet, true = cloud answering, false = answering locally */
  private cloudOnline: boolean | null = null;
  private upstreamDownUntil = 0;

  private markUpstreamDown(reason: string): void {
    this.upstreamDownUntil = Date.now() + this.config.upstreamRetryMs;
    if (this.cloudOnline !== false) {
      this.cloudOnline = false;
      console.log(`[proxy] cloud unreachable (${reason}); answering the controller locally, retrying the cloud every ${Math.round(this.config.upstreamRetryMs / 1000)} s`);
      this.emit('cloud', false, reason);
    }
  }

  private markUpstreamUp(): void {
    this.upstreamDownUntil = 0;
    if (this.cloudOnline !== true) {
      this.cloudOnline = true;
      console.log('[proxy] cloud reachable');
      this.emit('cloud', true, '');
    }
  }

  isCloudOnline(): boolean | null {
    return this.cloudOnline;
  }

  /**
   * Apply the registered response mutator, if any.  Returns the
   * (possibly modified) ParsedResponse with an updated raw buffer.
   */
  private maybeApplyMutation(
    req: ParsedRequest | undefined,
    resp: ParsedResponse,
  ): ParsedResponse {
    if (!this.mutator || !req) return resp;

    try {
      const replacement = this.mutator(req.path, resp.body);
      if (replacement === null) return resp;

      const newBody = Buffer.from(replacement, 'latin1');
      const newRaw = rebuildResponseRaw(resp.raw, newBody);

      return {
        ...resp,
        body: replacement,
        raw: newRaw,
      };
    } catch (err) {
      this.emit('error', new Error(`Mutator error: ${err}`));
      return resp;
    }
  }

  /**
   * If the path contains /machine/device/edit/, extract the JSON
   * payload from the URL and emit a 'deviceEdit' event.
   */
  private maybeEmitDeviceEdit(path: string): void {
    const marker = '/machine/device/edit/';
    const idx = path.indexOf(marker);
    if (idx === -1) return;

    const raw = path.substring(idx + marker.length);
    try {
      const decoded = decodeURIComponent(raw);
      const payload = JSON.parse(decoded);
      this.emit('deviceEdit', { payload, timestamp: new Date().toISOString() });
    } catch {
      // not valid JSON -- ignore
    }
  }

  /**
   * If the path contains /machine/zone/edit_all/, extract the controller's
   * zone list and emit a 'zoneEditAll' event.
   *
   * The controller sends this whenever the zone list changes (rename, new
   * zone, re-pair), percent-encoded, as
   * `{"1": <token>, "data": [{"2": "1", "3": "Olkkari"}, …]}`.
   */
  private maybeEmitZoneEditAll(path: string): void {
    const marker = '/machine/zone/edit_all/';
    const idx = path.indexOf(marker);
    if (idx === -1) return;

    const raw = path.substring(idx + marker.length);
    try {
      const decoded = decodeURIComponent(raw);
      const payload = JSON.parse(decoded);
      const data = payload?.data;
      if (Array.isArray(data)) {
        this.emit('zoneEditAll', { data, timestamp: new Date().toISOString() });
      }
    } catch {
      // not valid JSON -- ignore
    }
  }

  /**
   * If the path contains /machine/stats/insert/, extract the per-device
   * statistics records and emit a 'statsInsert' event.
   *
   * Shape: `{"1": <token>, "3": [{"C001-000": "<80 hex chars>", …}]}`.
   * Bytes 0-1 look like a record type and the zone number, bytes 2-3 the
   * declared heater power in W (0x03E8 = 1000). The rest is not decoded yet
   * (all zero in summer); the records are stored so it can be.
   */
  private maybeEmitStatsInsert(path: string): void {
    const marker = '/machine/stats/insert/';
    const idx = path.indexOf(marker);
    if (idx === -1) return;

    const raw = path.substring(idx + marker.length);
    try {
      const payload = JSON.parse(decodeURIComponent(raw));
      const records: Record<string, string> = {};
      for (const entry of Array.isArray(payload?.['3']) ? payload['3'] : []) {
        if (!entry || typeof entry !== 'object') continue;
        for (const [deviceId, hex] of Object.entries(entry)) {
          if (typeof hex === 'string' && /^[0-9A-Fa-f]+$/.test(hex)) records[deviceId] = hex.toUpperCase();
        }
      }
      if (Object.keys(records).length > 0) {
        this.emit('statsInsert', { records, timestamp: new Date().toISOString() });
      }
    } catch {
      // not valid JSON -- ignore
    }
  }

  // ── HTTPS proxy (passthrough) ────────────────────────────────────────

  private startHttps(): Promise<void> {
    return new Promise((resolve, reject) => {
      let started = false;

      this.httpsServer = createServer((clientSocket) => {
        this.handleHttpsConnection(clientSocket);
      });

      this.httpsServer.on('error', (err) => {
        if (!started) {
          reject(err);
        } else {
          this.emit('error', err);
        }
      });

      this.httpsServer.listen(
        this.config.httpsPort,
        this.config.listenHost,
        () => {
          started = true;
          console.log(
            `[proxy] HTTPS listening on ${this.config.listenHost}:${this.config.httpsPort} -> ${this.config.upstreamHttpsHost}:${this.config.upstreamHttpsPort}`,
          );
          resolve();
        },
      );
    });
  }

  private handleHttpsConnection(clientSocket: Socket): void {
    const clientAddr = `${clientSocket.remoteAddress}:${clientSocket.remotePort}`;

    const upstreamSocket = new Socket();
    upstreamSocket.connect(
      this.config.upstreamHttpsPort,
      this.config.upstreamHttpsHost,
    );

    // Pure bidirectional pipe -- no parsing
    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);

    const cleanup = () => {
      clientSocket.unpipe(upstreamSocket);
      upstreamSocket.unpipe(clientSocket);
      clientSocket.destroy();
      upstreamSocket.destroy();
    };

    clientSocket.on('error', () => {
      cleanup();
    });

    upstreamSocket.on('error', () => {
      cleanup();
    });

    clientSocket.on('close', () => upstreamSocket.destroy());
    upstreamSocket.on('close', () => clientSocket.destroy());
  }
}

// ── Utility ──────────────────────────────────────────────────────────────

/**
 * Rebuild a raw HTTP response buffer with a new body, updating the
 * Content-Length header accordingly.
 */
function rebuildResponseRaw(originalRaw: Buffer, newBody: Buffer): Buffer {
  const boundaryIdx = originalRaw.indexOf('\r\n\r\n');
  if (boundaryIdx === -1) {
    // Malformed -- just return newBody with a minimal header
    return Buffer.concat([
      Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: ' + newBody.length + '\r\n\r\n', 'latin1'),
      newBody,
    ]);
  }

  const headerBlock = originalRaw.subarray(0, boundaryIdx).toString('latin1');
  const lines = headerBlock.split('\r\n');
  const startLine = lines[0];
  const newLines: string[] = [startLine];
  let replacedCL = false;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.toLowerCase().startsWith('content-length:')) {
      newLines.push(`Content-Length: ${newBody.length}`);
      replacedCL = true;
    } else {
      newLines.push(line);
    }
  }

  if (!replacedCL) {
    newLines.push(`Content-Length: ${newBody.length}`);
  }

  const newHeader = Buffer.from(newLines.join('\r\n') + '\r\n\r\n', 'latin1');
  return Buffer.concat([newHeader, newBody]);
}

/**
 * Rebuild a raw HTTP request buffer with a new path, replacing the
 * request line while preserving headers and body.
 */
function rebuildRequestRaw(originalRaw: Buffer, newPath: string): Buffer {
  const headerStr = originalRaw.toString('latin1');
  const firstLineEnd = headerStr.indexOf('\r\n');
  if (firstLineEnd === -1) return originalRaw;

  const firstLine = headerStr.substring(0, firstLineEnd);
  const parts = firstLine.split(' ', 3);
  if (parts.length < 3) return originalRaw;

  const newFirstLine = `${parts[0]} ${newPath} ${parts[2]}`;
  return Buffer.from(
    newFirstLine + headerStr.substring(firstLineEnd),
    'latin1',
  );
}
