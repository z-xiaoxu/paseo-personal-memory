import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  ensurePrivateRootDir,
  readPrivateFileUtf8Sync,
  removePrivateFileSync,
  resolvePrivateRootDirReadOnly,
  writePrivateFileAtomicSync,
} from "./private-files";

export const HOST_SYNC_ENVELOPE_FORMAT = "pmem-host-sync-v3";
export const HOST_SYNC_ENVELOPE_VERSION = 1;
const SYNC_KEY_FILENAME = "sync.key";
const SYNC_KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export type HostSyncDirection = "request" | "response";

export const EncryptedHostSyncEnvelopeSchema = z.object({
  format: z.literal(HOST_SYNC_ENVELOPE_FORMAT),
  version: z.literal(HOST_SYNC_ENVELOPE_VERSION),
  direction: z.enum(["request", "response"]),
  senderReplicaId: z.string().trim().min(1).max(128),
  sequence: z.number().int().positive(),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string().min(1),
});
export type EncryptedHostSyncEnvelope = z.infer<typeof EncryptedHostSyncEnvelopeSchema>;

function isValidPairingKeyBuffer(buf: Buffer): boolean {
  return buf.length === SYNC_KEY_BYTES;
}

export function generateHostSyncPairingKey(): string {
  return randomBytes(SYNC_KEY_BYTES).toString("base64url");
}

export function parseHostSyncPairingKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (!trimmed || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new Error("Invalid pairing key format (expected Base64URL-encoded 32-byte key).");
  }
  const decoded = Buffer.from(trimmed, "base64url");
  if (!isValidPairingKeyBuffer(decoded) || decoded.toString("base64url") !== trimmed) {
    throw new Error("Invalid pairing key length (expected 32 bytes).");
  }
  return decoded;
}

const PendingPairings = z.array(
  z.object({
    ticket: z.string().uuid(),
    peerUrl: z.string(),
    key: z.string(),
    createdAt: z.number(),
  }),
);

export class HostSyncKeyStore {
  private readonly rootDir: string;
  private readonly keyPath: string;

  constructor(homeDir: string) {
    this.rootDir = resolvePrivateRootDirReadOnly(homeDir);
    this.keyPath = path.join(this.rootDir, SYNC_KEY_FILENAME);
  }

  hasKey(): boolean {
    if (!existsSync(this.keyPath)) return false;
    try {
      const text = readPrivateFileUtf8Sync(this.rootDir, this.keyPath);
      parseHostSyncPairingKey(text);
      return true;
    } catch {
      return false;
    }
  }

  readKeyBuffer(): Buffer | null {
    if (!existsSync(this.keyPath)) return null;
    const text = readPrivateFileUtf8Sync(this.rootDir, this.keyPath);
    return parseHostSyncPairingKey(text);
  }

  writePairingKey(pairingKey: string): Buffer {
    const parsed = parseHostSyncPairingKey(pairingKey);
    const canonicalRoot = ensurePrivateRootDir(this.rootDir);
    const target = path.join(canonicalRoot, SYNC_KEY_FILENAME);
    writePrivateFileAtomicSync(target, `${parsed.toString("base64url")}\n`, canonicalRoot);
    return parsed;
  }

  // Only an opaque ticket goes into the host settings. An unsuccessful settings save
  // leaves the current sync.key intact. A restart can finish a committed pairing.
  private pendingPairings() {
    const file = this.keyPath + ".pending";
    return existsSync(file)
      ? PendingPairings.parse(JSON.parse(readPrivateFileUtf8Sync(this.rootDir, file)))
      : [];
  }

  stage(peerUrl: string, pairingKey: string): string {
    const ticket = randomUUID();
    const createdAt = Date.now();
    // Two open settings screens may verify different peers before either saves.
    const pending = this.pendingPairings().filter((item) => createdAt - item.createdAt < 300_000);
    pending.push({
      ticket,
      peerUrl,
      createdAt,
      key: parseHostSyncPairingKey(pairingKey).toString("base64url"),
    });
    writePrivateFileAtomicSync(this.keyPath + ".pending", JSON.stringify(pending), this.rootDir);
    return ticket;
  }

  activate(ticket: string, peerUrl: string): void {
    const pending = this.pendingPairings();
    const stage = pending.find((item) => item.ticket === ticket);
    if (!stage) return;
    if (stage.peerUrl !== peerUrl)
      throw new Error("Pairing address changed. Verify the invitation again.");
    this.writePairingKey(stage.key);
    const other = pending.filter((item) => item !== stage);
    const file = this.keyPath + ".pending";
    if (other.length) writePrivateFileAtomicSync(file, JSON.stringify(other), this.rootDir);
    else removePrivateFileSync(this.rootDir, file);
  }

  generateAndPersist(): string {
    const key = generateHostSyncPairingKey();
    this.writePairingKey(key);
    return key;
  }
}

function deriveDirectionalKey(sharedKey: Buffer, direction: HostSyncDirection): Buffer {
  const info =
    direction === "request"
      ? Buffer.from("pmem-host-sync-v3-request", "utf8")
      : Buffer.from("pmem-host-sync-v3-response", "utf8");
  const salt = Buffer.from("paseo-personal-memory-host-sync-v3", "utf8");
  return Buffer.from(hkdfSync("sha256", sharedKey, salt, info, 32));
}

function buildEnvelopeAad(meta: {
  direction: HostSyncDirection;
  senderReplicaId: string;
  sequence: number;
}): Buffer {
  return Buffer.from(
    JSON.stringify([
      HOST_SYNC_ENVELOPE_FORMAT,
      HOST_SYNC_ENVELOPE_VERSION,
      meta.direction,
      meta.senderReplicaId,
      meta.sequence,
    ]),
    "utf8",
  );
}

export function encryptHostSyncEnvelope(input: {
  sharedKey: Buffer;
  direction: HostSyncDirection;
  senderReplicaId: string;
  sequence: number;
  payload: unknown;
}): EncryptedHostSyncEnvelope {
  if (!isValidPairingKeyBuffer(input.sharedKey)) {
    throw new Error("Host sync shared key must be 32 bytes.");
  }
  const dirKey = deriveDirectionalKey(input.sharedKey, input.direction);
  const iv = randomBytes(IV_BYTES);
  const aad = buildEnvelopeAad({
    direction: input.direction,
    senderReplicaId: input.senderReplicaId,
    sequence: input.sequence,
  });
  const cipher = createCipheriv("aes-256-gcm", dirKey, iv, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(input.payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    format: HOST_SYNC_ENVELOPE_FORMAT,
    version: HOST_SYNC_ENVELOPE_VERSION,
    direction: input.direction,
    senderReplicaId: input.senderReplicaId,
    sequence: input.sequence,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export function decryptHostSyncEnvelope(input: {
  sharedKey: Buffer;
  expectedDirection: HostSyncDirection;
  expectedSequence?: number;
  rawEnvelope: unknown;
}): {
  senderReplicaId: string;
  sequence: number;
  payload: unknown;
} {
  if (!isValidPairingKeyBuffer(input.sharedKey)) {
    throw new Error("Host sync shared key must be 32 bytes.");
  }
  const env = EncryptedHostSyncEnvelopeSchema.parse(input.rawEnvelope);
  if (env.direction !== input.expectedDirection) {
    throw new Error(`Unexpected host sync envelope direction "${env.direction}".`);
  }
  if (input.expectedSequence !== undefined && env.sequence !== input.expectedSequence) {
    throw new Error(
      `Host sync sequence mismatch: expected ${input.expectedSequence}, got ${env.sequence}.`,
    );
  }

  const iv = Buffer.from(env.iv, "base64");
  const tag = Buffer.from(env.tag, "base64");
  const ciphertext = Buffer.from(env.ciphertext, "base64");
  if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES) {
    throw new Error("Corrupted host sync ciphertext envelope.");
  }

  const dirKey = deriveDirectionalKey(input.sharedKey, env.direction);
  const aad = buildEnvelopeAad({
    direction: env.direction,
    senderReplicaId: env.senderReplicaId,
    sequence: env.sequence,
  });

  const decipher = createDecipheriv("aes-256-gcm", dirKey, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return {
    senderReplicaId: env.senderReplicaId,
    sequence: env.sequence,
    payload: JSON.parse(plaintext) as unknown,
  };
}
