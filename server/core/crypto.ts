import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  ensurePrivateFile,
  ensurePrivateRootDir,
  readPrivateFileUtf8Sync,
  resolvePrivateRootDirReadOnly,
  writeExclusivePrivateFileSync,
} from "./private-files";

export const ENCRYPTED_PREFIX = "PASEO_MEMORY_ENCRYPTED_V1\n";

interface EncryptedPayload {
  iv: string;
  tag: string;
  data: string;
}

export class MemoryContentCipher {
  private readonly canonicalRoot: string;
  private readonly keyPath: string;
  private key: Buffer | null = null;

  constructor(memoryRoot: string) {
    this.canonicalRoot = resolvePrivateRootDirReadOnly(memoryRoot);
    this.keyPath = path.join(this.canonicalRoot, "content.key");
  }

  encode(value: string, encrypted: boolean): string {
    if (!encrypted) {
      return value;
    }
    const key = this.getOrCreateKeyForEncode();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    const payload: EncryptedPayload = {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
    return `${ENCRYPTED_PREFIX}${JSON.stringify(payload)}`;
  }

  decode(value: string, expectedEncrypted?: boolean): string {
    if (expectedEncrypted === false) {
      return value;
    }
    if (!value.startsWith(ENCRYPTED_PREFIX)) {
      if (expectedEncrypted === true) {
        throw new Error("Expected encrypted memory payload, but ciphertext header is missing.");
      }
      return value;
    }
    const key = this.readExistingKeyForDecode();
    const payload = JSON.parse(value.slice(ENCRYPTED_PREFIX.length)) as EncryptedPayload;
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(payload.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(payload.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
  }

  isEncrypted(value: string): boolean {
    return value.startsWith(ENCRYPTED_PREFIX);
  }

  private readExistingKeyForDecode(): Buffer {
    if (this.key) {
      return this.key;
    }
    if (!existsSync(this.keyPath)) {
      throw new Error(
        `Encrypted memory cannot be read because key file is missing: ${this.keyPath}`,
      );
    }
    const raw = readPrivateFileUtf8Sync(this.canonicalRoot, this.keyPath).trim();
    const parsed = Buffer.from(raw, "base64");
    if (parsed.length !== 32) {
      throw new Error(
        `Encrypted memory key file is corrupted (expected 32 bytes): ${this.keyPath}`,
      );
    }
    this.key = parsed;
    return this.key;
  }

  private getOrCreateKeyForEncode(): Buffer {
    if (this.key) {
      return this.key;
    }
    ensurePrivateRootDir(this.canonicalRoot);
    if (existsSync(this.keyPath)) {
      ensurePrivateFile(this.keyPath);
      return this.readExistingKeyForDecode();
    }
    const candidate = randomBytes(32);
    // Atomic `wx` creation: if a sibling process created `content.key` concurrently, read theirs instead of overwriting!
    const created = writeExclusivePrivateFileSync(
      this.canonicalRoot,
      this.keyPath,
      `${candidate.toString("base64")}\n`,
    );
    if (!created) {
      return this.readExistingKeyForDecode();
    }
    this.key = candidate;
    return this.key;
  }
}
