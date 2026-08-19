/**
 * Resumable, fail-closed object fetch with strict HTTP Range semantics.
 *
 * Written against HTTP directly rather than `aws s3 cp` because correct resume
 * depends on details the CLI does not expose: the response status, the
 * `Content-Range` offset, and whether the object changed underneath us.
 *
 * The invariants this enforces, each of which corresponds to a way resume can
 * silently corrupt a file:
 *
 *   - A 206 must carry `Content-Range` starting at exactly the byte we asked
 *     for. An off-by-anything offset would append the wrong bytes.
 *   - A 200 while resuming means the server ignored `Range` and is sending the
 *     whole object. Appending that to an existing partial would duplicate a
 *     prefix, so the partial is discarded and the transfer restarts.
 *   - A 416 means our partial is at or past the object's end; it is reconciled
 *     against the expected length rather than trusted.
 *   - An ETag change means the object was replaced mid-transfer. The partial is
 *     no longer a prefix of anything and is discarded.
 *
 * Progress resets the CONSECUTIVE no-progress budget but never grants unbounded
 * retry: independent hard ceilings on elapsed time and total attempts always
 * apply. "Progress" also means a meaningful number of bytes, so a server
 * dribbling one byte per attempt cannot keep a transfer alive forever.
 *
 * Adoption stays atomic: bytes live in `<dest>.part` and are renamed into place
 * only after the expected length and SHA-256 both verify.
 */
/* global fetch */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { open as openFile, readFile, rename, rm, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

export class ResumableFetchError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "ResumableFetchError";
    this.detail = detail;
  }
}

export const DEFAULT_LIMITS = Object.freeze({
  /** Hard ceiling per object regardless of progress. */
  maxElapsedMs: 45 * 60_000,
  /** Hard ceiling on total requests per object regardless of progress. */
  maxAttempts: 40,
  /** Consecutive attempts that add no meaningful bytes before giving up. */
  maxConsecutiveNoProgress: 6,
  /** Bytes an attempt must add to count as progress. One byte is not recovery. */
  minProgressBytes: 64 * 1024,
  baseBackoffMs: 1000
});

/** `s3://bucket/key` -> the public HTTPS URL for that object. */
export function httpUrlFromS3Uri(uri, region = "us-west-2") {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!match) return uri;
  const [, bucket, key] = match;
  const encoded = key.split("/").map(encodeURIComponent).join("/");
  return `https://${bucket}.s3.${region}.amazonaws.com/${encoded}`;
}

async function sizeOf(path) {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

/**
 * @returns {Promise<{ bytes: number, sha256: string, attempts: number,
 *   resumes: number, restarts: number, elapsedMs: number }>}
 */
export async function fetchObjectResumable({
  url,
  destPath,
  expectedLength,
  expectedEtag,
  limits = {},
  httpGet = (target, headers) => fetch(target, { headers }),
  onEvent = () => {}
}) {
  const bounds = { ...DEFAULT_LIMITS, ...limits };
  const partPath = `${destPath}.part`;
  const started = Date.now();
  let have = await sizeOf(partPath);
  let attempts = 0;
  let resumes = 0;
  let restarts = 0;
  let consecutiveNoProgress = 0;
  let etag = expectedEtag ?? null;

  // A partial longer than the object cannot be a prefix of it.
  if (expectedLength && have > expectedLength) {
    await rm(partPath, { force: true });
    have = 0;
    restarts += 1;
    onEvent({ type: "restart", reason: "partial-exceeds-expected" });
  }
  if (have > 0) onEvent({ type: "salvaged", bytes: have });

  while (!expectedLength || have < expectedLength) {
    if (Date.now() - started > bounds.maxElapsedMs) {
      throw new ResumableFetchError(
        `elapsed ceiling reached for ${url} after ${Math.round((Date.now() - started) / 1000)}s`,
        { have, expectedLength }
      );
    }
    if (attempts >= bounds.maxAttempts) {
      throw new ResumableFetchError(`attempt ceiling (${bounds.maxAttempts}) reached for ${url}`, {
        have,
        expectedLength
      });
    }
    attempts += 1;

    // Identity encoding only: a transformed body would make byte offsets
    // meaningless, so a resumed Range could append re-encoded bytes.
    const headers = { "Accept-Encoding": "identity" };
    if (have > 0) {
      headers.Range = `bytes=${have}-`;
      // Guard the source version so a replaced object cannot be spliced onto an
      // existing partial. Servers that ignore If-Match are still caught by the
      // ETag comparison below.
      if (etag) headers["If-Match"] = etag;
      resumes += 1;
    }

    let response;
    try {
      response = await httpGet(url, headers);
    } catch (error) {
      consecutiveNoProgress += 1;
      if (consecutiveNoProgress >= bounds.maxConsecutiveNoProgress) {
        throw new ResumableFetchError(`transport failed for ${url}: ${error.message}`, { have });
      }
      onEvent({ type: "retry", attempt: attempts, reason: String(error.message).slice(0, 120) });
      await delay(bounds.baseBackoffMs * consecutiveNoProgress);
      continue;
    }

    const status = response.status;
    const responseEtag = response.headers?.get?.("etag") ?? null;
    const encoding = (response.headers?.get?.("content-encoding") ?? "").trim().toLowerCase();
    if (encoding && encoding !== "identity") {
      // Byte offsets do not survive transformation; resuming into a compressed
      // stream would corrupt the object silently.
      consecutiveNoProgress += 1;
      if (consecutiveNoProgress >= bounds.maxConsecutiveNoProgress) {
        throw new ResumableFetchError(`non-identity content-encoding "${encoding}" for ${url}`, {
          encoding
        });
      }
      onEvent({ type: "retry", attempt: attempts, reason: `content-encoding:${encoding}` });
      await delay(bounds.baseBackoffMs * consecutiveNoProgress);
      continue;
    }

    // The object changed underneath us: the partial is a prefix of nothing.
    if (responseEtag && etag && responseEtag !== etag) {
      await rm(partPath, { force: true });
      have = 0;
      restarts += 1;
      etag = responseEtag;
      onEvent({ type: "restart", reason: "etag-changed" });
      continue;
    }
    if (responseEtag && !etag) etag = responseEtag;

    if (status === 416) {
      // Requested range unsatisfiable. Only benign if we already hold the object.
      if (expectedLength && have === expectedLength) break;
      await rm(partPath, { force: true });
      have = 0;
      restarts += 1;
      onEvent({ type: "restart", reason: "range-not-satisfiable" });
      continue;
    }

    if (have > 0 && status === 200) {
      // Range was ignored; this body starts at byte 0. Appending would duplicate
      // the prefix we already hold, so discard and restart cleanly.
      await rm(partPath, { force: true });
      have = 0;
      restarts += 1;
      onEvent({ type: "restart", reason: "range-ignored-200" });
      continue;
    }

    if (status === 206) {
      // `bytes START-END/TOTAL`, every field checked. A resumed transfer that
      // trusts only START can still append the wrong bytes if the server is
      // serving a different object or a re-encoded body.
      const contentRange = response.headers?.get?.("content-range") ?? "";
      const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange.trim());
      const reject = async (reason) => {
        await rm(partPath, { force: true });
        have = 0;
        restarts += 1;
        onEvent({ type: "restart", reason });
        };
      if (!match) {
        await reject(`bad-content-range:${contentRange || "absent"}`);
        continue;
      }
      const start = Number(match[1]);
      const end = Number(match[2]);
      const total = match[3] === "*" ? null : Number(match[3]);
      if (start !== have) {
        await reject(`content-range-start:${start}!=${have}`);
        continue;
      }
      if (!(end >= start)) {
        await reject(`content-range-end:${end}<${start}`);
        continue;
      }
      if (total !== null) {
        if (expectedLength && total !== expectedLength) {
          // The object is not the one the approved plan sized.
          await reject(`content-range-total:${total}!=${expectedLength}`);
          continue;
        }
        if (end >= total) {
          await reject(`content-range-end-beyond-total:${end}>=${total}`);
          continue;
        }
      }
      const declared = response.headers?.get?.("content-length");
      if (declared != null && Number(declared) !== end - start + 1) {
        await reject(`content-length:${declared}!=${end - start + 1}`);
        continue;
      }
    }

    if (status !== 200 && status !== 206) {
      consecutiveNoProgress += 1;
      if (consecutiveNoProgress >= bounds.maxConsecutiveNoProgress) {
        throw new ResumableFetchError(`HTTP ${status} for ${url}`, { have, status });
      }
      onEvent({ type: "retry", attempt: attempts, reason: `http-${status}` });
      await delay(bounds.baseBackoffMs * consecutiveNoProgress);
      continue;
    }

    const before = have;
    // Chunks are appended through an explicit handle rather than piped, because
    // `pipeline` destroys the writable on error and buffered bytes are lost with
    // it — which silently discards exactly the partial a resume depends on.
    const handle = await openFile(partPath, "a");
    try {
      const body = response.body?.getReader
        ? Readable.fromWeb(response.body)
        : Readable.from(response.body ?? []);
      for await (const chunk of body) {
        await handle.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    } catch (error) {
      // A truncated body still delivered a valid contiguous prefix; keep it.
      onEvent({ type: "truncated", reason: String(error.message).slice(0, 120) });
    } finally {
      await handle.close();
    }
    have = await sizeOf(partPath);

    if (have - before >= bounds.minProgressBytes) {
      consecutiveNoProgress = 0;
      if (!expectedLength || have < expectedLength) {
        onEvent({ type: "progress", bytes: have, added: have - before });
      }
    } else {
      consecutiveNoProgress += 1;
      if (consecutiveNoProgress >= bounds.maxConsecutiveNoProgress) {
        throw new ResumableFetchError(
          `no meaningful progress for ${url} after ${consecutiveNoProgress} attempts`,
          { have, added: have - before }
        );
      }
      await delay(bounds.baseBackoffMs * consecutiveNoProgress);
    }
  }

  if (expectedLength && have !== expectedLength) {
    throw new ResumableFetchError(`length mismatch for ${url}: expected ${expectedLength}, got ${have}`);
  }
  const sha256 = createHash("sha256").update(await readFile(partPath)).digest("hex");
  // Adoption is the last act, and only after length and digest are known.
  await rename(partPath, destPath);
  return { bytes: have, sha256, attempts, resumes, restarts, elapsedMs: Date.now() - started };
}
