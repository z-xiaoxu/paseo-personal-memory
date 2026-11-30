import net from "node:net";

const SENSITIVE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret)\s*[:=]\s*\S+/i,
  /\bauthorization\s*:\s*bearer\s+\S+/i,
  /\b(?:sk|pk)_(?:live|test)_[a-z0-9]{12,}\b/i,
  /\bsk-[a-zA-Z0-9]{20,}\b/,
  /\bgh[pousr]_[a-zA-Z0-9]{20,}\b/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\b(?:eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,})\b/,
  /\b(?:session|cookie)\s*[:=]\s*[^\s;]{12,}/i,
];

const PERSONAL_SENSITIVE_PATTERNS = [
  /\b\d{3}-\d{2}-\d{4}\b/,
  /\b(?:\d[ -]*?){13,19}\b/,
  /(?:^|\D)\d{17}[\dXx](?:$|\D)/,
  /\b(?:medical|diagnosis|patient)\b/i,
  /(?:病历|诊断|身份证|银行卡|信用卡)/u,
];

export function isSafeMemoryContent(value: string): boolean {
  return !SENSITIVE_PATTERNS.some((pattern) => pattern.test(value));
}

export function containsSensitivePersonalData(value: string): boolean {
  return PERSONAL_SENSITIVE_PATTERNS.some((pattern) => pattern.test(value));
}

export function validateMemoryFieldsSafety(input: {
  title?: string;
  content?: string;
  keywords?: readonly string[];
}): { ok: true } | { ok: false; field: "title" | "content" | "keywords" } {
  if (input.title !== undefined && !isSafeMemoryContent(input.title)) {
    return { ok: false, field: "title" };
  }
  if (input.content !== undefined && !isSafeMemoryContent(input.content)) {
    return { ok: false, field: "content" };
  }
  if (input.keywords !== undefined) {
    for (const kw of input.keywords) {
      if (!isSafeMemoryContent(kw)) {
        return { ok: false, field: "keywords" };
      }
    }
  }
  return { ok: true };
}

export function redactMemorySecrets(value: string): string {
  let redacted = value;
  for (const pattern of SENSITIVE_PATTERNS) {
    redacted = redacted.replace(
      new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`),
      "[REDACTED]",
    );
  }
  return redacted;
}

export interface ParsedLoopbackEndpoint {
  protocol: "http:" | "https:";
  hostname: string;
  connectAddress: string;
  family: 4 | 6;
  port: number;
  basePath: string;
  normalizedUrl: string;
}

function isStrictIpv4Loopback(host: string): boolean {
  if (net.isIP(host) !== 4) return false;
  const firstOctet = Number(host.split(".")[0]);
  return firstOctet === 127;
}

/**
 * Strictly parses and validates a local-loopback base URL:
 * - Only accepts IPv4 `127.0.0.0/8` (verified via `net.isIP`), IPv6 `::1`, or `localhost` (pinned to `127.0.0.1`).
 * - Rejects credentials, query strings, URL fragments, and any non-loopback domain such as `127.evil.com`.
 */
export function parseLocalLoopbackEndpoint(rawUrl: string): ParsedLoopbackEndpoint {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid extractor Base URL format.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Extractor Base URL must use http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Extractor Base URL must not embed credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Extractor Base URL must not contain query parameters or fragments.");
  }

  const rawHost = parsed.hostname.toLowerCase();
  const bareHost =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;

  let connectAddress: string;
  let family: 4 | 6;
  if (isStrictIpv4Loopback(bareHost)) {
    connectAddress = bareHost;
    family = 4;
  } else if (bareHost === "::1") {
    connectAddress = "::1";
    family = 6;
  } else if (bareHost === "localhost") {
    // Pin `localhost` directly to 127.0.0.1 so DNS rebinding or /etc/hosts tampering cannot route off-box.
    connectAddress = "127.0.0.1";
    family = 4;
  } else {
    throw new Error(
      "Local-only policy violation: extractor Base URL must be a strict local loopback address (127.0.0.1, localhost, or [::1]).",
    );
  }

  if (parsed.port !== "" && !/^\d+$/.test(parsed.port)) {
    throw new Error("Invalid port in extractor Base URL.");
  }
  const port = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid port in extractor Base URL.");
  }

  const basePath = parsed.pathname.replace(/\/+$/u, "");
  const normalizedUrl = `${parsed.protocol}//${parsed.host}${basePath}`;

  return {
    protocol: parsed.protocol,
    hostname: bareHost,
    connectAddress,
    family,
    port,
    basePath,
    normalizedUrl,
  };
}

export function isLocalLoopbackUrl(rawUrl: string): boolean {
  try {
    parseLocalLoopbackEndpoint(rawUrl);
    return true;
  } catch {
    return false;
  }
}

export function assertLocalLoopbackUrl(rawUrl: string): string {
  return parseLocalLoopbackEndpoint(rawUrl).normalizedUrl;
}
