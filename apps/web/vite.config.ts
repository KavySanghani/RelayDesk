import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, transformWithEsbuild } from "vite";

function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function offlineShell(): Plugin {
  return {
    name: "relaydesk-offline-shell",
    apply: "build",
    enforce: "post",
    generateBundle: {
      order: "post",
      async handler(_options, bundle) {
        const index = bundle["index.html"];
        if (index?.type !== "asset" || typeof index.source !== "string" || !index.source.includes("</head>")) {
          throw new Error("The RelayDesk shell requires its generated index.html.");
        }
        const assets = Object.values(bundle)
          .filter((output) => /^assets\/.+-[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9]+$/.test(output.fileName))
          .map((output) => ({
            path: `/${output.fileName}`,
            sha256: sha256(output.type === "chunk" ? output.code : output.source),
          }))
          .sort((left, right) => left.path.localeCompare(right.path));
        if (!assets.some((asset) => asset.path.endsWith(".js"))) {
          throw new Error("The RelayDesk shell requires a hashed application bundle.");
        }
        const source = await readFile(new URL("./src/service-worker/worker.ts", import.meta.url), "utf8");
        const version = sha256(JSON.stringify({ source, index: index.source, assets }));
        index.source = index.source.replace(
          "</head>",
          `  <meta name="relaydesk-shell" content="${version}" />\n  </head>`,
        );
        const result = await transformWithEsbuild(source, "worker.ts", {
          loader: "ts",
          format: "iife",
          target: "es2022",
          define: {
            __RELAYDESK_SHELL__: JSON.stringify({
              version,
              assets: [{ path: "/index.html", sha256: sha256(index.source) }, ...assets],
            }),
          },
        });
        this.emitFile({ type: "asset", fileName: "relaydesk-sw.js", source: result.code });
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), offlineShell()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/dexie/")) return "browser-storage";
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api/v1": "http://127.0.0.1:3000",
    },
  },
});
