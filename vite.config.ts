import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";

export default defineConfig({
  plugins: [
    react(),
    viteStaticCopy({
      targets: ["Workers", "Assets", "Widgets", "ThirdParty"].map((directory) => ({
        src: `node_modules/cesium/Build/Cesium/${directory}`,
        dest: "cesium"
      }))
    })
  ],
  server: {
    host: "127.0.0.1",
    // Honour PORT so a second dev server can run alongside one already holding
    // the default; nothing here depends on 5173 specifically.
    port: Number(process.env.PORT) || 5173
  },
  build: {
    target: "es2022",
    sourcemap: true
  }
});
