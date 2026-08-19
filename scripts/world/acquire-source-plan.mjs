#!/usr/bin/env node
/**
 * world:acquire-source-plan — downloads exactly an approved plan, nothing more.
 *
 * Performs NO source discovery of its own. The plan names the object keys; this
 * fetches those keys, verifies each against the Content-Length recorded at plan
 * time, computes SHA-256, and appends verified entries to the worker-cache
 * manifest. An object whose size disagrees with the plan is removed rather than
 * cached, because a partial or substituted object must never become a source of
 * truth.
 *
 *   npm run world:acquire-source-plan -- --plan=tmp/world-plans/2d-a.json
 *   npm run world:acquire-source-plan -- --plan=... --dry-run
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers";
import { basename, join, resolve } from "node:path";
import process from "node:process";
import console from "node:console";

function option(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

const BUCKET = "overturemaps-us-west-2";

function run(args) {
  return new Promise((res, rej) => {
    const child = spawn("aws", args, { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stdout.resume();
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => (code === 0 ? res() : rej(new Error(err.trim().slice(0, 300)))));
  });
}

/**
 * Resumable, fail-closed fetch.
 *
 * Bytes land in `<dest>.part` and are only adopted into the cache after the
 * exact expected length is present and the SHA-256 is computed. A half-written
 * 600 MB object must never count as cached — but equally, losing 580 MB to a
 * dropped connection near the end is wasteful, so an interrupted `.part` is
 * resumed with an HTTP Range request rather than restarted.
 */
async function downloadResumable(uri, dest, expectedLength, onProgress) {
  const partPath = `${dest}.part`;
  const key = uri.replace(`s3://${BUCKET}/`, "");
  let have = 0;
  try { have = (await stat(partPath)).size; } catch { have = 0; }
  // A partial larger than expected cannot be a prefix of the object.
  if (expectedLength && have > expectedLength) { await rm(partPath, { force: true }); have = 0; }

  let resumes = 0;
  let attempts = 0;
  while (!expectedLength || have < expectedLength) {
    attempts += 1;
    const chunkPath = `${partPath}.chunk`;
    await rm(chunkPath, { force: true });
    const args = ["s3api", "get-object", "--bucket", BUCKET, "--key", key,
      "--no-sign-request", "--region", "us-west-2"];
    if (have > 0) { args.push("--range", `bytes=${have}-`); resumes += 1; }
    args.push(chunkPath);
    try {
      await run(args);
    } catch (error) {
      if (attempts >= 6) throw error;
      onProgress?.(`retry ${attempts} after ${String(error.message).slice(0, 60)}`);
      await new Promise((r) => setTimeout(r, 3000 * attempts));
      continue;
    }
    // Append the chunk to the part file.
    const chunk = await readFile(chunkPath);
    await appendFile(partPath, chunk);
    await rm(chunkPath, { force: true });
    const size = (await stat(partPath)).size;
    if (size === have) throw new Error(`no progress fetching ${uri}`);
    have = size;
    if (!expectedLength) break;
    if (have < expectedLength) onProgress?.(`resumed at ${(have / 1048576).toFixed(0)} MB`);
  }
  return { resumes, attempts, partPath };
}

async function main() {
  const planPath = resolve(option("plan", ""));
  if (!planPath) throw new Error("--plan=<path> is required");
  const plan = JSON.parse(await readFile(planPath, "utf8"));

  // The plan is immutable: refuse one whose object list has been edited.
  const digest = createHash("sha256")
    .update(JSON.stringify(plan.objects.map((o) => [o.sourceUri, o.contentLength])))
    .digest("hex");
  if (plan.planDigest && digest !== plan.planDigest) {
    throw new Error(`plan digest mismatch: expected ${plan.planDigest}, computed ${digest}`);
  }

  const cacheDir = resolve(option("cache", plan.cacheDir ?? "tmp/world-source-cache"));
  const manifestPath = `${cacheDir}/manifest.json`;
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest.release !== plan.release) {
    throw new Error(`plan release ${plan.release} does not match cache release ${manifest.release}`);
  }
  const already = new Set(manifest.parts.map((p) => p.sourceUri));
  const pending = plan.objects.filter((o) => !already.has(o.sourceUri));

  const totalBytes = pending.reduce((a, o) => a + (o.contentLength ?? 0), 0);
  console.log(`plan       ${planPath}`);
  console.log(`digest     ${digest}`);
  console.log(`release    ${plan.release}`);
  console.log(`cache      ${cacheDir} (${already.size} objects, ${(manifest.totalBytes / 1048576).toFixed(0)} MB)`);
  console.log(`to fetch   ${pending.length} of ${plan.objects.length} planned (${(totalBytes / 1073741824).toFixed(2)} GB)\n`);
  if (flag("dry-run")) {
    for (const o of pending) console.log(`  would fetch ${basename(o.sourceUri)}  ${(o.contentLength / 1048576).toFixed(0)} MB`);
    console.log("\ndry run: nothing downloaded");
    return;
  }
  if (pending.length === 0) {
    console.log("nothing to do: every planned object is already cached");
    return;
  }

  await mkdir(cacheDir, { recursive: true });
  const bytesBefore = manifest.totalBytes;
  const manifestDigestBefore = createHash("sha256")
    .update(JSON.stringify(manifest.parts.map((p) => [p.sourceUri, p.sha256]))).digest("hex");
  const evidence = { resumed: 0, retried: 0, downloadedBytes: 0 };
  let acquired = 0;

  // Low bounded concurrency: two at a time. Given the DNS/STAC instability
  // already observed, reliability matters more than saturating the link.
  const CONCURRENCY = 2;
  const queue = [...pending];
  async function worker(id) {
    while (queue.length > 0) {
      const object = queue.shift();
      if (!object) return;
      const name = basename(object.sourceUri);
      const dest = join(cacheDir, `${object.theme}__${object.type}__${name}`);
      const started = Date.now();
      const { resumes, attempts, partPath } = await downloadResumable(
        object.sourceUri, dest, object.contentLength,
        (m) => console.log(`  [w${id}] ${name.slice(0, 34)} ${m}`)
      );
      evidence.resumed += resumes;
      evidence.retried += Math.max(0, attempts - 1);

      const info = await stat(partPath);
      if (typeof object.contentLength === "number" && info.size !== object.contentLength) {
        await rm(partPath, { force: true });
        throw new Error(`size mismatch for ${object.sourceUri}: expected ${object.contentLength}, got ${info.size}`);
      }
      const sha256 = createHash("sha256").update(await readFile(partPath)).digest("hex");
      // Adopt only now: verified length, computed digest, then rename.
      await rename(partPath, dest);
      manifest.parts.push({
        selection: object.selection, theme: object.theme, type: object.type,
        sourceUri: object.sourceUri, localPath: dest, bytes: info.size, sha256,
        etag: object.etag ?? null, retrievedAt: new Date().toISOString(),
        acquiredByPlan: plan.planDigest ?? digest
      });
      manifest.totalBytes = manifest.parts.reduce((a, p) => a + p.bytes, 0);
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      evidence.downloadedBytes += info.size;
      acquired += 1;
      const mins = ((Date.now() - started) / 60000).toFixed(1);
      console.log(`  [w${id}] ${name.slice(0, 34)} ${(info.size / 1048576).toFixed(0)} MB ${sha256.slice(0, 16)} ${mins}m${resumes ? ` resumes=${resumes}` : ""}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, (_, i) => worker(i + 1)));

  manifest.totalBytes = manifest.parts.reduce((a, p) => a + p.bytes, 0);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const manifestDigestAfter = createHash("sha256")
    .update(JSON.stringify(manifest.parts.map((p) => [p.sourceUri, p.sha256]))).digest("hex");
  console.log(`\n=== ACQUISITION EVIDENCE ===`);
  console.log(`planned missing objects  ${plan.missingDistinct ?? plan.objects.length}`);
  console.log(`planned missing bytes    ${plan.exactMissingBytes}`);
  console.log(`actual objects acquired  ${acquired}`);
  console.log(`actual bytes downloaded  ${evidence.downloadedBytes}`);
  console.log(`resumed segments         ${evidence.resumed}`);
  console.log(`retries                  ${evidence.retried}`);
  console.log(`cache bytes before       ${bytesBefore} (${(bytesBefore / 1073741824).toFixed(2)} GB)`);
  console.log(`cache bytes after        ${manifest.totalBytes} (${(manifest.totalBytes / 1073741824).toFixed(2)} GB)`);
  console.log(`manifest digest before   ${manifestDigestBefore}`);
  console.log(`manifest digest after    ${manifestDigestAfter}`);
}

main().catch((error) => {
  console.error(`acquire-source-plan: ${error.message}`);
  process.exitCode = 2;
});
