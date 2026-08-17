/**
 * Compiled-world object storage.
 *
 * Two implementations share one interface so local development needs no AWS:
 * `FilesystemObjectStore` for a developer machine and, later, an S3-backed store
 * for production. The interface is deliberately small — head/get/put/list/remove
 * — because that is all the warm coordinator and the runtime CDN path need.
 *
 * Publication is atomic by construction: bytes are written to a temporary
 * sibling, fsynced, then renamed over the final key. A reader therefore never
 * observes a partially written tile, and a crash mid-write leaves the previous
 * object (or nothing) rather than a truncated one.
 */
import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { Buffer } from "node:buffer";
import process from "node:process";

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Metadata travels beside the object so a restored registry can verify it. */
function metaKeyFor(key) {
  return `${key}.meta.json`;
}

export class ObjectStoreError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "ObjectStoreError";
    this.cause = cause;
  }
}

export class FilesystemObjectStore {
  /** @param {{ root: string }} options */
  constructor({ root }) {
    if (!root) throw new ObjectStoreError("FilesystemObjectStore requires a root.");
    this.root = resolve(root);
    this.puts = 0;
    this.gets = 0;
    this.heads = 0;
    this.putBytes = 0;
    this.getBytes = 0;
  }

  /**
   * Object keys are POSIX-style and relative. Anything that escapes the root is
   * rejected rather than normalised, so a malformed address can never write
   * outside the cache.
   */
  #pathFor(key) {
    if (typeof key !== "string" || key.length === 0) {
      throw new ObjectStoreError(`Invalid object key ${String(key)}.`);
    }
    if (key.startsWith("/") || key.includes("..") || key.includes("\0")) {
      throw new ObjectStoreError(`Refusing unsafe object key ${key}.`);
    }
    const full = resolve(this.root, key.split(posix.sep).join(sep));
    const rel = relative(this.root, full);
    if (rel.startsWith("..") || rel.startsWith(sep)) {
      throw new ObjectStoreError(`Refusing object key outside the store root: ${key}.`);
    }
    return full;
  }

  async head(key) {
    this.heads += 1;
    const path = this.#pathFor(key);
    try {
      const info = await stat(path);
      let meta = null;
      try {
        meta = JSON.parse(await readFile(this.#pathFor(metaKeyFor(key)), "utf8"));
      } catch {
        meta = null;
      }
      return {
        exists: true,
        bytes: info.size,
        modifiedAt: info.mtimeMs,
        digest: meta?.digest ?? null,
        worldRevision: meta?.worldRevision ?? null,
        metadata: meta
      };
    } catch (error) {
      if (error && error.code === "ENOENT") return { exists: false };
      throw new ObjectStoreError(`Unable to head ${key}.`, error);
    }
  }

  async get(key) {
    this.gets += 1;
    try {
      const bytes = await readFile(this.#pathFor(key));
      this.getBytes += bytes.byteLength;
      return bytes;
    } catch (error) {
      if (error && error.code === "ENOENT") return null;
      throw new ObjectStoreError(`Unable to read ${key}.`, error);
    }
  }

  /**
   * Atomically publish `bytes` at `key`, then read the object back and compare
   * its digest. Verification is not paranoia: it is what lets the caller mark a
   * tile READY only once the bytes are durably and correctly stored.
   *
   * @returns {Promise<{ digest: string, bytes: number, verified: true }>}
   */
  async put(key, bytes, { worldRevision = null, metadata = {} } = {}) {
    const path = this.#pathFor(key);
    const digest = sha256(bytes);
    await mkdir(dirname(path), { recursive: true });
    const staging = `${path}.staging-${process.pid}-${Date.now()}`;
    let handle;
    try {
      handle = await open(staging, "w");
      await handle.writeFile(bytes);
      // fsync before rename, so the rename cannot expose a key whose contents
      // are still only in the page cache.
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(staging, path);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await unlink(staging).catch(() => {});
      throw new ObjectStoreError(`Unable to publish ${key}.`, error);
    }

    const readBack = await this.get(key);
    if (!readBack || sha256(readBack) !== digest) {
      // Leave nothing half-published behind: an unverifiable object must not
      // remain where a later reconciliation could adopt it as authoritative.
      await this.remove(key).catch(() => {});
      throw new ObjectStoreError(`Published object ${key} failed read-back verification.`);
    }

    await writeFile(
      this.#pathFor(metaKeyFor(key)),
      `${JSON.stringify(
        { key, digest, bytes: bytes.byteLength, worldRevision, publishedAt: Date.now(), ...metadata },
        null,
        2
      )}\n`,
      "utf8"
    );

    this.puts += 1;
    this.putBytes += bytes.byteLength;
    return { digest, bytes: bytes.byteLength, verified: true };
  }

  async remove(key) {
    await rm(this.#pathFor(key), { force: true });
    await rm(this.#pathFor(metaKeyFor(key)), { force: true });
  }

  /** Recursive key listing, used by reconciliation to adopt existing objects. */
  async list(prefix = "") {
    const base = this.#pathFor(prefix || ".");
    const found = [];
    const walk = async (dir) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (error && error.code === "ENOENT") return;
        throw new ObjectStoreError(`Unable to list ${dir}.`, error);
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        if (entry.name.endsWith(".meta.json")) continue;
        if (entry.name.includes(".staging-")) continue;
        found.push(relative(this.root, full).split(sep).join(posix.sep));
      }
    };
    await walk(base);
    return found.sort();
  }

  get stats() {
    return {
      puts: this.puts,
      gets: this.gets,
      heads: this.heads,
      putBytes: this.putBytes,
      getBytes: this.getBytes
    };
  }
}

/** In-memory store for tests that should not touch a disk. */
export class MemoryObjectStore {
  constructor() {
    this.objects = new Map();
    this.puts = 0;
    this.gets = 0;
    this.heads = 0;
    /** Test hook: when set, `put` throws to simulate an upload failure. */
    this.failNextPut = null;
  }

  async head(key) {
    this.heads += 1;
    const entry = this.objects.get(key);
    if (!entry) return { exists: false };
    return {
      exists: true,
      bytes: entry.bytes.byteLength,
      digest: entry.digest,
      worldRevision: entry.worldRevision ?? null,
      metadata: entry.metadata ?? null
    };
  }

  async get(key) {
    this.gets += 1;
    return this.objects.get(key)?.bytes ?? null;
  }

  async put(key, bytes, { worldRevision = null, metadata = {} } = {}) {
    if (this.failNextPut) {
      const reason = this.failNextPut;
      this.failNextPut = null;
      throw new ObjectStoreError(`Simulated upload failure for ${key}: ${reason}`);
    }
    const digest = sha256(bytes);
    this.objects.set(key, { bytes: Buffer.from(bytes), digest, worldRevision, metadata });
    this.puts += 1;
    return { digest, bytes: bytes.byteLength, verified: true };
  }

  async remove(key) {
    this.objects.delete(key);
  }

  async list(prefix = "") {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  get stats() {
    return { puts: this.puts, gets: this.gets, heads: this.heads };
  }
}
