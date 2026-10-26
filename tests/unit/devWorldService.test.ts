import { describe, expect, it, beforeAll, afterAll } from "vitest";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { createDevWorldService } from "../../scripts/world/dev-world-service.mjs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { encodeSemanticTile } from "../../scripts/world/jlst.mjs";

const REVISION = "jl-overture-2026-07-22.0-c1";
let root: string;
let server: Server;
let base: string;

function tile(kind: "roads" | "buildings", x: number, y: number, features: unknown[]) {
  return encodeSemanticTile({
    schemaVersion: 1,
    tileFormatVersion: 1,
    kind,
    address: { z: 13, x, y },
    overtureRelease: "2026-07-22.0",
    generatedAt: "2026-08-17T00:00:00Z",
    features,
    ...(kind === "roads" ? { connectors: [] } : {})
  });
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "jl-world-"));
  const objects = join(root, REVISION, "objects");
  await mkdir(join(objects, "roads", "13", "4084"), { recursive: true });
  await mkdir(join(objects, "buildings", "13", "4084"), { recursive: true });
  await writeFile(join(objects, "roads", "13", "4084", "2722.jlst"), tile("roads", 4084, 2722, []));
  // Deliberately empty: an open-water buildings tile is valid and READY.
  await writeFile(
    join(objects, "buildings", "13", "4084", "2722.jlst"),
    tile("buildings", 4084, 2722, [])
  );
  await writeFile(
    join(root, REVISION, "runtime-manifest.json"),
    JSON.stringify({
      formatVersion: 1,
      worldRevision: REVISION,
      overtureRelease: "2026-07-22.0",
      compilerVersion: "c1",
      zoom: 13,
      generatedAt: "2026-08-19T00:00:00Z",
      objects: 2,
      addresses: 1,
      bytes: 0,
      // A READY address whose buildings object was never written, used to
      // exercise the registry/store inconsistency path.
      ready: {
        "13/4084/2722": { roads: true, buildings: true },
        "13/4084/2723": { roads: true }
      }
    })
  );

  const service = createDevWorldService({ cacheRoot: root, logger: { info: () => {} } });
  const middleware = service.middleware("/world/global");
  server = createServer((req, res) => {
    void middleware(req, res, () => {
      res.statusCode = 404;
      res.end("no route");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/world/global/${REVISION}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

async function availability(tiles: unknown[], revision = REVISION) {
  const response = await fetch(`${base}/availability`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ worldRevision: revision, tiles })
  });
  return { status: response.status, body: await response.json() };
}

describe("dev world service", () => {
  it("serves a valid global-addressable manifest", async () => {
    const response = await fetch(`${base}/manifest.json`);
    const manifest = await response.json();
    expect(response.status).toBe(200);
    expect(manifest.coverageMode).toBe("global-addressable");
    expect(manifest.worldRevision).toBe(REVISION);
    expect(manifest.availability.maximumBatch).toBeGreaterThan(0);
    // A global world must not publish a tile index; that would be a list of
    // every compiled tile on Earth.
    expect(manifest.tileIndex).toBeUndefined();
  });

  it("reports READY for materialized objects and MISSING otherwise", async () => {
    const { body } = await availability([
      { kind: "roads", z: 13, x: 4084, y: 2722 },
      { kind: "roads", z: 13, x: 9999, y: 9999 }
    ]);
    expect(body.tiles[0].state).toBe("READY");
    expect(body.tiles[1].state).toBe("MISSING");
  });

  it("reports UNSUPPORTED for a level this world was never compiled for", async () => {
    const { body } = await availability([{ kind: "roads", z: 9, x: 255, y: 170 }]);
    expect(body.tiles[0].state).toBe("UNSUPPORTED");
  });

  it("refuses a request for a different world revision", async () => {
    const { status } = await availability([], "jl-overture-2020-01-01.0-c1");
    expect(status).toBe(409);
  });

  it("ignores unknown kinds rather than resolving them", async () => {
    const { body } = await availability([{ kind: "parquet", z: 13, x: 4084, y: 2722 }]);
    expect(body.tiles).toHaveLength(0);
  });

  it("serves a materialized object as JLST bytes", async () => {
    const response = await fetch(`${base}/objects/roads/13/4084/2722.jlst`);
    const buffer = new Uint8Array(await response.arrayBuffer());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    // JLST magic; the browser never receives anything but this envelope.
    expect([...buffer.slice(0, 4)]).toEqual([0x4a, 0x4c, 0x53, 0x54]);
  });

  it("serves a valid READY-empty object rather than a 404", async () => {
    const response = await fetch(`${base}/objects/buildings/13/4084/2722.jlst`);
    expect(response.status).toBe(200);
    expect(Number(response.headers.get("content-length"))).toBeGreaterThan(16);
  });

  it("404s a READY address whose object was never written", async () => {
    // The registry advertises roads at 4084/2723 but no object exists. The
    // service must answer honestly; the client classifies the inconsistency.
    const response = await fetch(`${base}/objects/roads/13/4084/2723.jlst`);
    expect(response.status).toBe(404);
  });

  it("refuses path traversal in every component", async () => {
    for (const path of [
      "/objects/roads/13/4084/../../../../../../etc/passwd",
      "/objects/../../../manifest.json",
      "/objects/roads/13/4084/2722.jlst/../../../../runtime-manifest.json",
      "/objects/%2e%2e/%2e%2e/etc/passwd"
    ]) {
      const response = await fetch(`${base}${path}`);
      expect(response.status).toBe(404);
    }
  });

  it("does not expose the source cache or arbitrary files", async () => {
    for (const path of [
      "/objects/parquet/13/4084/2722.jlst",
      "/runtime-manifest.json",
      "/materialization-state.json",
      "/objects"
    ]) {
      const response = await fetch(`${base}${path}`);
      expect(response.status).toBe(404);
    }
  });

  it("404s an unknown revision instead of reading outside the cache", async () => {
    const response = await fetch(`${base.replace(REVISION, "..")}/objects/roads/13/4084/2722.jlst`);
    expect(response.status).toBe(404);
  });
});
