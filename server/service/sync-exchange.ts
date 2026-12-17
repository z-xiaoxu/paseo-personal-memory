import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import {
  EncryptedHostSyncEnvelopeSchema,
  type EncryptedHostSyncEnvelope,
} from "../core/sync-crypto";

export const HOST_SYNC_EXCHANGE_PATH = "/pmem-sync/exchange";
export const MAX_HOST_SYNC_BODY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_HOST_SYNC_TIMEOUT_MS = 15_000;

function stripIpv6Brackets(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isPrivateOrLoopbackIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 127) return true; // Loopback 127.0.0.0/8
  if (a === 10) return true; // RFC 1918 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC 1918 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local 169.254.0.0/16
  return false;
}

function classifySuggestedIpv4Priority(ip: string): number {
  const [a, b] = ip.split(".").map((n) => Number(n));
  if (a === 100 && b !== undefined && b >= 64 && b <= 127) return 0; // Tailscale / CGNAT
  if (a === 10) return 1; // RFC 1918 10/8
  if (a === 192 && b === 168) return 2; // RFC 1918 192.168/16
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return 3; // RFC 1918 172.16/12
  return 4;
}

/**
 * Detects non-loopback private LAN / Tailscale IPv4 addresses bound to local interfaces
 * so users can pick a reachable listen address in one click instead of editing `127.0.0.1` manually.
 */
export function detectSuggestedListenHosts(): Array<{ host: string; label: string }> {
  const found: Array<{ host: string; label: string; priority: number }> = [];
  const seen = new Set<string>();
  let ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  try {
    ifaces = os.networkInterfaces();
  } catch {
    return [];
  }
  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.internal) continue;
      if (info.family !== "IPv4") continue;
      const ip = info.address.trim();
      if (!ip || seen.has(ip)) continue;
      if (!isPrivateOrLoopbackIpv4(ip)) continue;
      if (ip.startsWith("127.") || ip.startsWith("169.254.")) continue;
      seen.add(ip);
      found.push({
        host: ip,
        label: `${ip} (${ifaceName})`,
        priority: classifySuggestedIpv4Priority(ip),
      });
    }
  }
  found.sort((a, b) => a.priority - b.priority || a.host.localeCompare(b.host));
  return found.slice(0, 4).map(({ host, label }) => ({ host, label }));
}

function isPrivateOrLoopbackIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // Unique local fc00::/7
  if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
    return true; // Link-local fe80::/10
  }
  return false;
}

/**
 * Validates the HTTP listen bind address.
 * Explicitly blocks wildcard bindings (`0.0.0.0`, `::`) and public IPs to enforce local/LAN/VPN boundaries.
 */
export function validateHostSyncListenHost(rawHost: string): string {
  const host = stripIpv6Brackets(rawHost);
  if (!host) {
    throw new Error("Listen host cannot be empty.");
  }
  const lower = host.toLowerCase();
  if (lower === "0.0.0.0" || lower === "::" || lower === "0:0:0:0:0:0:0:0" || lower === "*") {
    throw new Error(
      `Wildcard listen host "${host}" is forbidden. Bind to 127.0.0.1 (with SSH tunnel) or a specific LAN/Tailscale IP.`,
    );
  }
  if (lower === "localhost") {
    return "127.0.0.1";
  }
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    if (!isPrivateOrLoopbackIpv4(host)) {
      throw new Error(
        `Public IPv4 listen host "${host}" is not allowed. Use 127.0.0.1 or a private LAN/Tailscale address.`,
      );
    }
    return host;
  }
  if (ipVersion === 6) {
    if (!isPrivateOrLoopbackIpv6(host)) {
      throw new Error(
        `Public IPv6 listen host "${host}" is not allowed. Use ::1 or a private ULA/link-local address.`,
      );
    }
    return host;
  }
  throw new Error(
    `Invalid listen host "${host}". Provide a loopback or private LAN/Tailscale IP address (e.g. 127.0.0.1).`,
  );
}

/**
 * Normalizes and validates a peer sync endpoint URL.
 * Accepts `http://` or `https://` without embedded credentials, query strings, or hash fragments.
 */
export function parseHostSyncPeerUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Peer sync URL is empty.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid peer sync URL "${trimmed}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported peer sync protocol "${parsed.protocol}". Use http:// or https://.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Peer sync URL must not contain embedded credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Peer sync URL must not contain query parameters or hash fragments.");
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    parsed.pathname = HOST_SYNC_EXCHANGE_PATH;
  } else if (parsed.pathname.endsWith("/")) {
    parsed.pathname = `${parsed.pathname.slice(0, -1)}${HOST_SYNC_EXCHANGE_PATH}`;
  } else if (!parsed.pathname.endsWith(HOST_SYNC_EXCHANGE_PATH)) {
    parsed.pathname = `${parsed.pathname}${HOST_SYNC_EXCHANGE_PATH}`;
  }
  return parsed;
}

export class HostSyncHttpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "HostSyncHttpError";
    this.statusCode = statusCode;
  }
}

export type HostSyncExchangeHandler = (
  envelope: EncryptedHostSyncEnvelope,
) => Promise<EncryptedHostSyncEnvelope>;

function readJsonBodyWithLimit(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.destroy();
        fail(new HostSyncHttpError(413, "Host sync payload exceeds maximum allowed size."));
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (err) => fail(err));
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(JSON.parse(text) as unknown);
      } catch {
        reject(new HostSyncHttpError(400, "Invalid JSON payload."));
      }
    });
  });
}

export class HostSyncHttpServer {
  private server: http.Server | null = null;
  private boundAddress: string | null = null;
  private boundHost: string | null = null;
  private boundPort: number | null = null;
  private inFlight = false;
  private readonly onExchange: HostSyncExchangeHandler;

  constructor(onExchange: HostSyncExchangeHandler) {
    this.onExchange = onExchange;
  }

  isListening(): boolean {
    return this.server !== null && this.server.listening;
  }

  getAddress(): string | null {
    return this.boundAddress;
  }

  getBinding(): { host: string; port: number } | null {
    if (!this.boundHost || this.boundPort === null) return null;
    return { host: this.boundHost, port: this.boundPort };
  }

  async start(rawHost: string, port: number): Promise<string> {
    const host = validateHostSyncListenHost(rawHost);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid listen port: ${port}`);
    }

    if (this.server?.listening && this.boundHost === host && this.boundPort === port && port !== 0) {
      return this.boundAddress!;
    }

    await this.stop();

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.requestTimeout = DEFAULT_HOST_SYNC_TIMEOUT_MS;
    server.headersTimeout = 5_000;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });

    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    const formattedHost = host.includes(":") ? `[${host}]` : host;
    this.server = server;
    this.boundHost = host;
    this.boundPort = actualPort;
    this.boundAddress = `http://${formattedHost}:${actualPort}${HOST_SYNC_EXCHANGE_PATH}`;
    return this.boundAddress;
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundAddress = null;
    this.boundHost = null;
    this.boundPort = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const sendJson = (statusCode: number, body: unknown) => {
      if (res.writableEnded) return;
      const payload = JSON.stringify(body);
      res.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
        "Cache-Control": "no-store",
      });
      res.end(payload);
    };

    const reqUrl = (req.url ?? "").split("?")[0];
    if (req.method !== "POST" || reqUrl !== HOST_SYNC_EXCHANGE_PATH) {
      sendJson(404, { error: "Not found." });
      return;
    }

    if (this.inFlight) {
      sendJson(429, { error: "Another sync exchange is already in progress." });
      return;
    }

    this.inFlight = true;
    try {
      const rawBody = await readJsonBodyWithLimit(req, MAX_HOST_SYNC_BODY_BYTES);
      const parsed = EncryptedHostSyncEnvelopeSchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(400, { error: "Invalid encrypted host sync envelope." });
        return;
      }
      const responseEnvelope = await this.onExchange(parsed.data);
      sendJson(200, responseEnvelope);
    } catch (err) {
      if (err instanceof HostSyncHttpError) {
        sendJson(err.statusCode, { error: err.message });
      } else {
        const msg = err instanceof Error ? err.message : "Host sync exchange failed.";
        const status = /replay|authentication|unable to authenticate|key|mismatch|self-sync/i.test(msg)
          ? 401
          : 500;
        sendJson(status, { error: msg });
      }
    } finally {
      this.inFlight = false;
    }
  }
}

export async function sendHostSyncExchange(input: {
  peerUrl: string;
  envelope: EncryptedHostSyncEnvelope;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<EncryptedHostSyncEnvelope> {
  const url = parseHostSyncPeerUrl(input.peerUrl);
  const body = JSON.stringify(input.envelope);
  const bodyBytes = Buffer.byteLength(body, "utf8");
  if (bodyBytes > MAX_HOST_SYNC_BODY_BYTES) {
    throw new Error("Outbound host sync snapshot exceeds maximum allowed size.");
  }

  const transport = url.protocol === "https:" ? https : http;
  const timeoutMs = input.timeoutMs ?? DEFAULT_HOST_SYNC_TIMEOUT_MS;

  return new Promise<EncryptedHostSyncEnvelope>((resolve, reject) => {
    let settled = false;
    const done = (err: Error | null, value?: EncryptedHostSyncEnvelope) => {
      if (settled) return;
      settled = true;
      input.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(value!);
    };

    const req = transport.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": bodyBytes,
          Accept: "application/json",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_HOST_SYNC_BODY_BYTES) {
            req.destroy();
            done(new Error("Peer host sync response exceeded maximum allowed size."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => done(err));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            let reason = `HTTP ${status}`;
            try {
              const errJson = JSON.parse(text) as { error?: string };
              if (errJson.error) reason = `${reason}: ${errJson.error}`;
            } catch {
              // ignore non-JSON body
            }
            done(new HostSyncHttpError(status, `Peer rejected sync exchange (${reason}).`));
            return;
          }
          try {
            const parsed = EncryptedHostSyncEnvelopeSchema.parse(JSON.parse(text) as unknown);
            done(null, parsed);
          } catch (err) {
            done(
              new Error(
                `Invalid peer sync response envelope: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
          }
        });
      },
    );

    const onAbort = () => {
      req.destroy(new Error("Host sync exchange aborted."));
    };
    if (input.signal) {
      if (input.signal.aborted) {
        req.destroy();
        done(new Error("Host sync exchange aborted."));
        return;
      }
      input.signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("timeout", () => {
      req.destroy(new Error(`Peer host sync timed out after ${timeoutMs}ms.`));
    });
    req.on("error", (err) => done(err));
    req.end(body);
  });
}
