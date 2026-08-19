import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";
// @ts-expect-error -- plain ESM tooling module, shared with the CLI materializer.
import { devWorldServicePlugin } from "./scripts/world/dev-world-service.mjs";

export default defineConfig({
  plugins: [
    react(),
    viteStaticCopy({
      targets: ["Workers", "Assets", "Widgets", "ThirdParty"].map((directory) => ({
        src: `node_modules/cesium/Build/Cesium/${directory}`,
        dest: "cesium"
      }))
    }),
    // Serves the Phase-4.5 global-addressable world from the gitignored runtime
    // cache. Development only: production points the same contract at a CDN.
    devWorldServicePlugin()
  ],
  server: {
    host: "127.0.0.1",
    // Honour PORT so a second dev server can run alongside one already holding
    // the default; nothing here depends on 5173 specifically.
    port: Number(process.env.PORT) || 5173,
    proxy: {
      // OpenSky's REST API does not grant CORS to arbitrary origins, so the
      // dev server relays it. Production deployments set VITE_OPENSKY_URL to
      // their own relay (or serve the app from an origin OpenSky allows).
      "/opensky": {
        target: "https://opensky-network.org/api",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/opensky/, "")
      }
    }
  },
  build: {
    target: "es2022",
    sourcemap: true
  }
});
