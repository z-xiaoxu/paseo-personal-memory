import { AsyncLocalStorage } from "node:async_hooks";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

const RECLAIM_MARKER_TTL_MS = 60_000;
const CORRUPT_LOCK_GRACE_MS = 5_000;

export function assertNotSymlink(targetPath: string): void {
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to operate on symbolic link: ${targetPath}`);
  }
}

export function assertPrivateModeOnExistingPath(targetPath: string): void {
  if (process.platform === "win32") return;
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to operate on symbolic link: ${targetPath}`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(
      `Refusing to access memory path with group/other permissions (${(stat.mode & 0o777).toString(8)}): ${targetPath}`,
    );
  }
}

/**
 * Resolves and canonicalizes `dirPath` without creating directories or modifying permissions on disk.
 * Verifies that an existing root directory has strict private permissions (`0700` mask: zero group/other bits).
 */
export function resolvePrivateRootDirReadOnly(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  assertNotSymlink(resolved);
  if (existsSync(resolved)) {
    assertPrivateModeOnExistingPath(resolved);
    const canonical = realpathSync(resolved);
    assertNotSymlink(canonical);
    assertPrivateModeOnExistingPath(canonical);
    return canonical;
  }
  // Canonicalize the deepest existing ancestor so macOS `/var` -> `/private/var` stays consistent.
  const trailingSegments: string[] = [];
  let cursor = resolved;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    trailingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const baseCanonical = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return path.join(baseCanonical, ...trailingSegments);
}

export function ensurePrivateRootDir(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  assertNotSymlink(resolved);
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(resolved, 0o700);
  }
  const canonical = realpathSync(resolved);
  assertNotSymlink(canonical);
  return canonical;
}

export function resolvePrivateRootDir(dirPath: string): string {
  return ensurePrivateRootDir(dirPath);
}

/**
 * Verifies against a pinned `canonicalRoot` (never re-resolving the root path dynamically)
 * that `candidatePath` and every existing directory segment between `canonicalRoot` and `candidatePath`
 * reside strictly inside `canonicalRoot` and contain zero symbolic links.
 */
export function assertWithinPinnedRoot(canonicalRoot: string, candidatePath: string): string {
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(canonicalRoot, resolvedCandidate);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path escapes pinned memory root: ${candidatePath}`);
  }

  assertNotSymlink(canonicalRoot);
  if (!rel) return canonicalRoot;

  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = canonicalRoot;
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new Error(`Invalid relative segment in memory path: ${candidatePath}`);
    }
    cursor = path.join(cursor, seg);
    assertNotSymlink(cursor);
    if (existsSync(cursor)) {
      const cursorReal = realpathSync(cursor);
      const realRel = path.relative(canonicalRoot, cursorReal);
      if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
        throw new Error(`Resolved target escapes pinned memory root: ${candidatePath}`);
      }
    }
  }
  return resolvedCandidate;
}

export function ensurePrivateSubdir(canonicalRoot: string, dirPath: string): void {
  const checked = assertWithinPinnedRoot(canonicalRoot, dirPath);
  mkdirSync(checked, { recursive: true, mode: 0o700 });
  assertNotSymlink(checked);
  if (process.platform !== "win32") {
    chmodSync(checked, 0o700);
  }
}

export function ensurePrivateFile(filePath: string): void {
  assertNotSymlink(filePath);
  if (process.platform !== "win32") {
    chmodSync(filePath, 0o600);
  }
}

export function readPrivateFileUtf8Sync(canonicalRoot: string, filePath: string): string {
  assertPrivateModeOnExistingPath(canonicalRoot);
  const checked = assertWithinPinnedRoot(canonicalRoot, filePath);
  assertPrivateModeOnExistingPath(checked);
  return readFileSync(checked, "utf8");
}

export function removePrivateFileSync(canonicalRoot: string, filePath: string): void {
  const checked = assertWithinPinnedRoot(canonicalRoot, filePath);
  if (!existsSync(checked)) return;
  rmSync(checked, { force: true });
}

export function listPrivateSubdirFilesSync(canonicalRoot: string, dirPath: string): string[] {
  const checked = assertWithinPinnedRoot(canonicalRoot, dirPath);
  if (!existsSync(checked)) return [];
  return readdirSync(checked).map((name) => path.join(checked, name));
}

export function writePrivateFileAtomicSync(
  filePath: string,
  content: string | Buffer,
  canonicalRoot: string,
): void {
  // Validate boundary BEFORE creating parent directories or touching permissions!
  ensurePrivateRootDir(canonicalRoot);
  const checkedFile = assertWithinPinnedRoot(canonicalRoot, filePath);
  const dir = path.dirname(checkedFile);
  ensurePrivateSubdir(canonicalRoot, dir);

  const tempPath = path.join(dir, `.${path.basename(checkedFile)}.${randomUUID()}.tmp`);
  assertWithinPinnedRoot(canonicalRoot, tempPath);
  try {
    writeFileSync(tempPath, content, { mode: 0o600, flag: "wx" });
    ensurePrivateFile(tempPath);
    // Atomic commit point: tempPath already has mode 0o600 on its inode, so no post-rename chmod can fail after commit!
    renameSync(tempPath, checkedFile);
  } catch (err) {
    try {
      if (existsSync(tempPath)) rmSync(tempPath, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
}

/**
 * Exclusive atomic file creation (`wx` flag): if another process already created the file concurrently,
 * throws `EEXIST` instead of overwriting it.
 */
export function writeExclusivePrivateFileSync(
  canonicalRoot: string,
  filePath: string,
  content: string | Buffer,
): boolean {
  const checkedFile = assertWithinPinnedRoot(canonicalRoot, filePath);
  ensurePrivateSubdir(canonicalRoot, path.dirname(checkedFile));
  try {
    const fd = openSync(checkedFile, "wx", 0o600);
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    ensurePrivateFile(checkedFile);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw err;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleepSpin(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

/**
 * Cross-process file lock on the pinned memory root to prevent concurrent plugin processes from
 * clobbering `catalog.json` or `summary.md`.
 * - Re-entrancy is tracked per async/sync call chain via `AsyncLocalStorage` (never a process-wide boolean),
 *   so two independent `MemoryStore` instances in the same process never overlap lock ownership!
 * - Concurrent async callers in the same process serialize per `canonicalRoot` via `processAsyncLockQueues`.
 */
const ownedLockRootsContext = new AsyncLocalStorage<ReadonlySet<string>>();
const processAsyncLockQueues = new Map<string, Promise<unknown>>();

function tryPublishAtomicLockFile(
  canonicalRoot: string,
  lockPath: string,
  payload: string,
  ownerToken: string,
): boolean {
  const tempLock = assertWithinPinnedRoot(
    canonicalRoot,
    path.join(canonicalRoot, `.store.lock.${ownerToken}.tmp`),
  );
  writeFileSync(tempLock, payload, { mode: 0o600, flag: "wx" });
  ensurePrivateFile(tempLock);
  try {
    linkSync(tempLock, lockPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return false;
    }
    if (code === "EPERM" || code === "EXDEV" || code === "ENOSYS") {
      return writeExclusivePrivateFileSync(canonicalRoot, lockPath, payload);
    }
    throw err;
  } finally {
    try {
      rmSync(tempLock, { force: true });
    } catch {
      // Ignore temp lock cleanup error.
    }
  }
}

function sweepOldReclaimMarkers(canonicalRoot: string, activeToken?: string): void {
  try {
    const now = Date.now();
    for (const entry of readdirSync(canonicalRoot)) {
      if (
        !entry.startsWith(".store.reclaimed.") &&
        !entry.startsWith(".store.reclaim-sub.")
      ) {
        continue;
      }
      if (
        activeToken &&
        (entry === `.store.reclaimed.${activeToken}` ||
          entry.startsWith(`.store.reclaimed.${activeToken}.`))
      ) {
        continue;
      }
      const fullPath = path.join(canonicalRoot, entry);
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink()) continue;
        let markerDead = false;
        try {
          const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as { pid?: number };
          if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
            markerDead = true;
          }
        } catch {
          markerDead = now - st.mtimeMs > CORRUPT_LOCK_GRACE_MS;
        }
        if (markerDead || now - st.mtimeMs > RECLAIM_MARKER_TTL_MS) {
          rmSync(fullPath, { force: true });
        }
      } catch {
        // Ignore concurrent cleanup.
      }
    }
  } catch {
    // Non-fatal marker sweep.
  }
}

function tryReclaimDeadLockOnce(canonicalRoot: string, lockPath: string): boolean {
  try {
    const statBefore = lstatSync(lockPath);
    const rawContent = readFileSync(lockPath, "utf8");
    let reclaimKeyToken: string | null = null;
    let expectTokenInFile: string | null = null;

    try {
      const raw = JSON.parse(rawContent) as {
        pid?: number;
        token?: string;
      };
      if (
        typeof raw.pid !== "number" ||
        typeof raw.token !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(raw.token)
      ) {
        if (Date.now() - statBefore.mtimeMs > CORRUPT_LOCK_GRACE_MS) {
          reclaimKeyToken = `corrupt-${statBefore.ino}`;
        } else {
          return false;
        }
      } else if (isProcessAlive(raw.pid)) {
        return false;
      } else {
        reclaimKeyToken = raw.token;
        expectTokenInFile = raw.token;
      }
    } catch {
      // Truncated/partial lock record from an interrupted exclusive-create fallback: reclaim once past grace window.
      if (Date.now() - statBefore.mtimeMs > CORRUPT_LOCK_GRACE_MS) {
        reclaimKeyToken = `corrupt-${statBefore.ino}`;
      } else {
        return false;
      }
    }

    // Monotonic arbitrary-depth reclaim tickets (`.store.reclaimed.<token>.<attempt>`):
    // Even if N consecutive reclaimers receive SIGKILL mid-reclaim, the (N+1)-th waiter immediately
    // observes that attempts 0..N all belong to dead PIDs and competes atomically for attempt N+1!
    const legacyBase = `.store.reclaimed.${reclaimKeyToken}`;
    const numberedPrefix = `${legacyBase}.`;
    let maxAttempt = -1;
    const deadTicketPaths: string[] = [];

    for (const entry of readdirSync(canonicalRoot)) {
      let attemptNum: number | null = null;
      if (entry === legacyBase) {
        attemptNum = 0;
      } else if (entry.startsWith(numberedPrefix)) {
        const suffix = entry.slice(numberedPrefix.length);
        if (/^\d+$/.test(suffix)) {
          attemptNum = Number(suffix);
        }
      }
      if (attemptNum === null || !Number.isSafeInteger(attemptNum)) continue;

      if (attemptNum > maxAttempt) {
        maxAttempt = attemptNum;
      }
      const ticketFull = path.join(canonicalRoot, entry);
      try {
        const parsed = JSON.parse(readFileSync(ticketFull, "utf8")) as { pid?: number };
        if (typeof parsed.pid === "number" && isProcessAlive(parsed.pid)) {
          // Another live process is actively reclaiming this exact dead lock token.
          return false;
        }
        deadTicketPaths.push(ticketFull);
      } catch {
        const ticketStat = lstatSync(ticketFull);
        if (Date.now() - ticketStat.mtimeMs <= CORRUPT_LOCK_GRACE_MS) {
          return false;
        }
        deadTicketPaths.push(ticketFull);
      }
    }

    const nextAttempt = maxAttempt + 1;
    const reclaimMarker = path.join(canonicalRoot, `${numberedPrefix}${nextAttempt}`);
    const reclaimToken = randomUUID();
    const reclaimPayload = JSON.stringify({
      pid: process.pid,
      reclaimToken,
      attempt: nextAttempt,
      ts: Date.now(),
    });

    if (tryPublishAtomicLockFile(canonicalRoot, reclaimMarker, reclaimPayload, reclaimToken)) {
      try {
        const statNow = lstatSync(lockPath);
        if (statNow.ino === statBefore.ino) {
          if (expectTokenInFile !== null) {
            const verifyRaw = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: string };
            if (verifyRaw.token === expectTokenInFile) {
              rmSync(lockPath, { force: true });
            }
          } else {
            rmSync(lockPath, { force: true });
          }
        }
      } catch {
        // Lock already disappeared before unlink.
      }
      for (const oldTicket of deadTicketPaths) {
        try {
          rmSync(oldTicket, { force: true });
        } catch {
          // Ignore dead ticket cleanup race.
        }
      }
      return true;
    }
  } catch {
    // Lock or marker changed concurrently.
  }
  return false;
}

function releaseOwnedLockFile(lockPath: string, ownerToken: string): void {
  try {
    if (existsSync(lockPath)) {
      const current = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: string };
      if (current.token === ownerToken) {
        rmSync(lockPath, { force: true });
      }
    }
  } catch {
    // Ignore cleanup race.
  }
}

export function withStoreLockSync<T>(
  canonicalRoot: string,
  fn: () => T,
  options?: { preAcquireCheck?: () => void },
): T {
  const inheritedRoots = ownedLockRootsContext.getStore();
  if (inheritedRoots?.has(canonicalRoot)) {
    options?.preAcquireCheck?.();
    ensurePrivateRootDir(canonicalRoot);
    return fn();
  }
  options?.preAcquireCheck?.();
  ensurePrivateRootDir(canonicalRoot);
  const lockPath = assertWithinPinnedRoot(canonicalRoot, path.join(canonicalRoot, ".store.lock"));
  const ownerToken = randomUUID();
  const deadline = Date.now() + 15_000;
  let acquired = false;

  while (Date.now() < deadline) {
    const payload = JSON.stringify({ pid: process.pid, token: ownerToken, ts: Date.now() });
    if (tryPublishAtomicLockFile(canonicalRoot, lockPath, payload, ownerToken)) {
      acquired = true;
      break;
    }
    if (tryReclaimDeadLockOnce(canonicalRoot, lockPath)) {
      continue;
    }
    sleepSpin(15);
    options?.preAcquireCheck?.();
  }

  if (!acquired) {
    throw new Error(`Timed out acquiring memory store lock at ${lockPath}`);
  }

  sweepOldReclaimMarkers(canonicalRoot, ownerToken);
  const nextRoots = new Set(inheritedRoots);
  nextRoots.add(canonicalRoot);
  try {
    return ownedLockRootsContext.run(nextRoots, fn);
  } finally {
    releaseOwnedLockFile(lockPath, ownerToken);
  }
}

function waitAsyncWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Operation aborted."));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Operation aborted."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function withStoreLockAsync<T>(
  canonicalRoot: string,
  fn: () => Promise<T> | T,
  options?: {
    signal?: AbortSignal;
    preAcquireCheck?: () => Promise<void> | void;
  },
): Promise<T> {
  if (options?.signal?.aborted) {
    throw new Error("Operation aborted.");
  }
  const inheritedRoots = ownedLockRootsContext.getStore();
  if (inheritedRoots?.has(canonicalRoot)) {
    if (options?.preAcquireCheck) {
      await options.preAcquireCheck();
    }
    ensurePrivateRootDir(canonicalRoot);
    return await fn();
  }

  const runExclusiveInProcess = async (): Promise<T> => {
    if (options?.signal?.aborted) {
      throw new Error("Operation aborted.");
    }
    if (options?.preAcquireCheck) {
      await options.preAcquireCheck();
      if (options?.signal?.aborted) {
        throw new Error("Operation aborted.");
      }
    }
    ensurePrivateRootDir(canonicalRoot);
    const lockPath = assertWithinPinnedRoot(canonicalRoot, path.join(canonicalRoot, ".store.lock"));
    const ownerToken = randomUUID();
    const deadline = Date.now() + 15_000;
    let acquired = false;

    while (Date.now() < deadline) {
      if (options?.signal?.aborted) {
        throw new Error("Operation aborted.");
      }
      const payload = JSON.stringify({ pid: process.pid, token: ownerToken, ts: Date.now() });
      if (tryPublishAtomicLockFile(canonicalRoot, lockPath, payload, ownerToken)) {
        acquired = true;
        break;
      }
      if (tryReclaimDeadLockOnce(canonicalRoot, lockPath)) {
        continue;
      }
      await waitAsyncWithAbort(15, options?.signal);
      if (options?.preAcquireCheck) {
        await options.preAcquireCheck();
      }
    }

    if (!acquired) {
      throw new Error(`Timed out acquiring memory store lock at ${lockPath}`);
    }

    if (options?.signal?.aborted) {
      releaseOwnedLockFile(lockPath, ownerToken);
      throw new Error("Operation aborted.");
    }

    sweepOldReclaimMarkers(canonicalRoot, ownerToken);
    const nextRoots = new Set(ownedLockRootsContext.getStore());
    nextRoots.add(canonicalRoot);
    try {
      return await ownedLockRootsContext.run(nextRoots, async () => await fn());
    } finally {
      releaseOwnedLockFile(lockPath, ownerToken);
    }
  };

  const prev = processAsyncLockQueues.get(canonicalRoot) ?? Promise.resolve();
  const next = prev.then(runExclusiveInProcess, runExclusiveInProcess);
  const tracked = next.then(
    () => undefined,
    () => undefined,
  );
  processAsyncLockQueues.set(canonicalRoot, tracked);
  tracked.finally(() => {
    if (processAsyncLockQueues.get(canonicalRoot) === tracked) {
      processAsyncLockQueues.delete(canonicalRoot);
    }
  });
  return next;
}

export function sanitizeFileSegment(value: string, fallback = "memory", maxLen = 64): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return normalized.slice(0, maxLen) || fallback;
}

/**
 * Case-insensitive collision-free ASCII filename stem (`^[a-z0-9_-]+$`):
 * - Pure lowercase ASCII IDs (`^[a-z0-9_-]{1,80}$`) map 1:1.
 * - Any ID containing uppercase letters, CJK/Unicode characters, dots, or > 80 chars uses an ASCII-only
 *   prefix plus a 12-char SHA-256 digest of the exact original ID so rotated `contentFile` names always
 *   satisfy `MemoryCatalogDetailSchema` and never collide on APFS/NTFS.
 */
export function memoryIdToFileStem(id: string): string {
  const trimmed = id.trim();
  if (/^[a-z0-9_-]{1,80}$/.test(trimmed)) {
    return trimmed;
  }
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 12);
  const asciiPrefix =
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "item";
  return `${asciiPrefix}--${hash}`;
}
