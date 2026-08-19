import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// @ts-expect-error server-side world module intentionally has no declaration bundle
import { fetchObjectResumable, httpUrlFromS3Uri, ResumableFetchError } from "../../scripts/world/resumable-fetch.mjs";

/**
 * Deterministic fake origin. Each scenario controls exactly how many bytes a
 * response delivers and what headers it carries, so resume behaviour is tested
 * without a network.
 */
const OBJECT = Buffer.from(
  Array.from({ length: 400 * 1024 }, (_, i) => (i * 31 + 7) % 256)
);
const ETAG = '"abc123"';
const DIGEST = createHash("sha256").update(OBJECT).digest("hex");

interface Plan {
  status?: number;
  deliver?: number;
  contentRange?: string;
  contentLength?: string;
  contentEncoding?: string;
  etag?: string;
  throwTransport?: boolean;
  truncateStream?: boolean;
}

function origin(plans: Plan[]) {
  const calls: { range: string | undefined }[] = [];
  const headers: Record<string, string>[] = [];
  let index = 0;
  const httpGet = async (_url: string, reqHeaders: Record<string, string>) => {
    const plan = plans[Math.min(index, plans.length - 1)];
    index += 1;
    calls.push({ range: reqHeaders?.Range });
    headers.push({ ...(reqHeaders ?? {}) });
    if (plan.throwTransport) throw new Error("socket hang up");

    const start = reqHeaders?.Range ? Number(/bytes=(\d+)-/.exec(reqHeaders.Range)?.[1] ?? 0) : 0;
    const status = plan.status ?? (reqHeaders?.Range ? 206 : 200);
    // A 200 always means "from byte 0", whatever was requested.
    const from = status === 200 ? 0 : start;
    const want = plan.deliver ?? OBJECT.length - from;
    const body = OBJECT.subarray(from, from + want);
    const map = new Map<string, string>([["etag", plan.etag ?? ETAG]]);
    if (plan.contentEncoding) map.set("content-encoding", plan.contentEncoding);
    if (plan.contentLength) map.set("content-length", plan.contentLength);
    if (status === 206) {
      map.set("content-range", plan.contentRange ?? `bytes ${from}-${from + body.length - 1}/${OBJECT.length}`);
    }
    return {
      status,
      headers: { get: (k: string) => map.get(k.toLowerCase()) ?? null },
      body: plan.truncateStream
        ? (async function* () {
            yield body;
            throw new Error("stream truncated");
          })()
        : [body]
    };
  };
  return { httpGet, calls, headers };
}

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "jl-fetch-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const dest = () => join(dir, "object.bin");
const run = (httpGet: unknown, limits = {}) =>
  fetchObjectResumable({
    url: "https://example.test/object.bin",
    destPath: dest(),
    expectedLength: OBJECT.length,
    expectedEtag: ETAG,
    httpGet,
    limits: { baseBackoffMs: 1, minProgressBytes: 1024, ...limits }
  });

describe("resumable fetch", () => {
  it("maps an s3 uri to its public https url", () => {
    expect(httpUrlFromS3Uri("s3://bucket/release/a b/part.parquet")).toBe(
      "https://bucket.s3.us-west-2.amazonaws.com/release/a%20b/part.parquet"
    );
  });

  it("fetches a whole object and adopts it atomically", async () => {
    const { httpGet } = origin([{}]);
    const result = await run(httpGet);
    expect(result.bytes).toBe(OBJECT.length);
    expect(result.sha256).toBe(DIGEST);
    expect(Buffer.compare(await readFile(dest()), OBJECT)).toBe(0);
    // No .part left behind.
    await expect(stat(`${dest()}.part`)).rejects.toThrow();
  });

  it("resumes after a truncation, keeping the partial", async () => {
    const half = Math.floor(OBJECT.length / 2);
    const { httpGet, calls } = origin([{ deliver: half, truncateStream: true }, {}]);
    const result = await run(httpGet);
    expect(result.bytes).toBe(OBJECT.length);
    expect(result.sha256).toBe(DIGEST);
    expect(result.resumes).toBe(1);
    expect(calls[1].range).toBe(`bytes=${half}-`);
  });

  it("survives repeated truncation without restarting from zero", async () => {
    const step = Math.floor(OBJECT.length / 4);
    const { httpGet, calls } = origin([
      { deliver: step, truncateStream: true },
      { deliver: step, truncateStream: true },
      { deliver: step, truncateStream: true },
      {}
    ]);
    const result = await run(httpGet);
    expect(result.bytes).toBe(OBJECT.length);
    expect(result.sha256).toBe(DIGEST);
    expect(result.restarts).toBe(0);
    // Each request resumed from strictly further along.
    const offsets = calls.slice(1).map((c) => Number(/bytes=(\d+)-/.exec(c.range ?? "")?.[1]));
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    expect(new Set(offsets).size).toBe(offsets.length);
  });

  it("discards the partial when a resume is answered with 200", async () => {
    const half = Math.floor(OBJECT.length / 2);
    const { httpGet } = origin([
      { deliver: half, truncateStream: true },
      { status: 200 },
      {}
    ]);
    const result = await run(httpGet);
    // Appending a from-zero body would have duplicated the prefix.
    expect(result.bytes).toBe(OBJECT.length);
    expect(result.sha256).toBe(DIGEST);
    expect(result.restarts).toBeGreaterThanOrEqual(1);
  });

  it("discards the partial when Content-Range does not start at the requested byte", async () => {
    const half = Math.floor(OBJECT.length / 2);
    const { httpGet } = origin([
      { deliver: half, truncateStream: true },
      { status: 206, contentRange: `bytes 0-99/${OBJECT.length}` },
      {}
    ]);
    const result = await run(httpGet);
    expect(result.sha256).toBe(DIGEST);
    expect(result.restarts).toBeGreaterThanOrEqual(1);
  });

  it("discards the partial when the ETag changes mid-transfer", async () => {
    const half = Math.floor(OBJECT.length / 2);
    const { httpGet } = origin([
      { deliver: half, truncateStream: true },
      { etag: '"different"' },
      {}
    ]);
    const result = await run(httpGet);
    expect(result.sha256).toBe(DIGEST);
    expect(result.restarts).toBeGreaterThanOrEqual(1);
  });

  it("reconciles 416 against the expected length rather than trusting it", async () => {
    const half = Math.floor(OBJECT.length / 2);
    const { httpGet } = origin([
      { deliver: half, truncateStream: true },
      { status: 416 },
      {}
    ]);
    const result = await run(httpGet);
    expect(result.bytes).toBe(OBJECT.length);
    expect(result.sha256).toBe(DIGEST);
  });

  it("gives up after consecutive no-progress failures", async () => {
    const { httpGet } = origin([{ throwTransport: true }]);
    await expect(run(httpGet, { maxConsecutiveNoProgress: 3 })).rejects.toBeInstanceOf(
      ResumableFetchError
    );
  });

  it("does not treat a trickle of bytes as recovery", async () => {
    // Each attempt delivers less than minProgressBytes, so the budget must not reset.
    const { httpGet } = origin([{ deliver: 8, truncateStream: true }]);
    await expect(
      run(httpGet, { maxConsecutiveNoProgress: 4, minProgressBytes: 64 * 1024 })
    ).rejects.toThrow(/no meaningful progress/);
  });

  it("enforces a hard attempt ceiling even while progressing", async () => {
    const { httpGet } = origin([{ deliver: 2048, truncateStream: true }]);
    await expect(
      run(httpGet, { maxAttempts: 5, minProgressBytes: 1024 })
    ).rejects.toThrow(/attempt ceiling/);
  });

  it("enforces a hard elapsed ceiling even while progressing", async () => {
    const { httpGet } = origin([{ deliver: 2048, truncateStream: true }]);
    await expect(
      run(httpGet, { maxElapsedMs: 25, minProgressBytes: 1024, baseBackoffMs: 10, maxAttempts: 100000 })
    ).rejects.toThrow(/elapsed ceiling/);
  });

  it("rejects a Content-Range whose TOTAL disagrees with the approved plan", async () => {
    const half = Math.floor(OBJECT.length / 2);
    const { httpGet } = origin([
      { deliver: half, truncateStream: true },
      { status: 206, contentRange: `bytes ${half}-${half + 99}/999999` },
      {}
    ]);
    const result = await run(httpGet);
    expect(result.restarts).toBeGreaterThanOrEqual(1);
    expect(result.sha256).toBe(DIGEST);
  });

  it("rejects a Content-Range whose END precedes START", async () => {
    const half = Math.floor(OBJECT.length / 2);
    const { httpGet } = origin([
      { deliver: half, truncateStream: true },
      { status: 206, contentRange: `bytes ${half}-${half - 1}/${OBJECT.length}` },
      {}
    ]);
    const result = await run(httpGet);
    expect(result.restarts).toBeGreaterThanOrEqual(1);
    expect(result.sha256).toBe(DIGEST);
  });

  it("rejects a declared Content-Length inconsistent with the range", async () => {
    const half = Math.floor(OBJECT.length / 2);
    const { httpGet } = origin([
      { deliver: half, truncateStream: true },
      { status: 206, contentLength: "12345" },
      {}
    ]);
    const result = await run(httpGet);
    expect(result.restarts).toBeGreaterThanOrEqual(1);
    expect(result.sha256).toBe(DIGEST);
  });

  it("refuses a non-identity content-encoding", async () => {
    const { httpGet } = origin([{ contentEncoding: "gzip" }]);
    await expect(run(httpGet, { maxConsecutiveNoProgress: 2 })).rejects.toThrow(
      /non-identity content-encoding/
    );
  });

  it("requests identity encoding and guards the source version on resume", async () => {
    const half = Math.floor(OBJECT.length / 2);
    const { httpGet, headers } = origin([{ deliver: half, truncateStream: true }, {}]);
    await run(httpGet);
    expect(headers[0]["Accept-Encoding"]).toBe("identity");
    expect(headers[1]["If-Match"]).toBe(ETAG);
  });

  it("adopts nothing when a transfer stalls short of the expected length", async () => {
    // Delivers a prefix, then stalls permanently.
    const { httpGet } = origin([
      { deliver: 4096, truncateStream: true },
      { deliver: 8 }
    ]);
    await expect(
      run(httpGet, { maxConsecutiveNoProgress: 3, minProgressBytes: 1024 })
    ).rejects.toThrow(/no meaningful progress/);
    // The object is never adopted, though the partial is retained for a later resume.
    await expect(stat(dest())).rejects.toThrow();
    expect((await stat(`${dest()}.part`)).size).toBeGreaterThanOrEqual(4096);
  });

  it("never adopts a corrupted partial left on disk", async () => {
    await writeFile(`${dest()}.part`, Buffer.alloc(OBJECT.length + 16, 9));
    const { httpGet } = origin([{}]);
    const result = await run(httpGet);
    // Oversized partial is discarded, not appended to.
    expect(result.restarts).toBeGreaterThanOrEqual(1);
    expect(result.sha256).toBe(DIGEST);
  });
});
