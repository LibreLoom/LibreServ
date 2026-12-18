import fs from "fs";
import { bundleReportPlugin } from "./scripts/bundle-report.js";
import path from "path";
import zlib from "zlib";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Precompress build output so the backend's sibling fast path
// (serveStaticPath) can serve brotli/gzip without paying per-request
// compression cost. Only writes a sibling when it actually saves bytes.
function gzipAssets() {
  // The build's real output dir, so `vite build --outDir X` compresses X
  // instead of the default backend dist.
  let outDir = path.resolve(__dirname, "../backend/OS/dist");
  const compress = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        compress(full);
        continue;
      }
      if (full.endsWith(".gz") || !/\.(js|css|html|svg|json|txt|map)$/.test(entry.name)) {
        continue;
      }
      const data = fs.readFileSync(full);
      if (data.length < 1024) continue;
      const gz = zlib.gzipSync(data, { level: 9 });
      if (gz.length < data.length) {
        fs.writeFileSync(full + ".gz", gz);
      }
      const br = zlib.brotliCompressSync(data, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
      });
      if (br.length < data.length) {
        fs.writeFileSync(full + ".br", br);
      }
    }
  };
  return {
    name: "gzip-assets",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      fs.mkdirSync(outDir, { recursive: true });
      compress(outDir);
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), gzipAssets(), bundleReportPlugin()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
    dedupe: ["react", "react-dom", "react-router-dom", "lucide-react"],
  },
  publicDir: "public",
  build: {
    outDir: "../backend/OS/dist",
    rollupOptions: {
      output: {
        manualChunks: {
          vendor: ["react", "react-dom", "react-router-dom"],
          ui: ["lucide-react"],
          query: ["@tanstack/react-query"],
        },
      },
    },
    chunkSizeWarningLimit: 500,
    minify: "esbuild",
    cssMinify: true,
  },
  server: {
    port: Number(process.env.SOL_DEV_FRONTEND_PORT || 3000),
    strictPort: true,
    host: "0.0.0.0",
    open: false,
    allowedHosts: true,
    fs: {
      // Repo root: serves the symlinked @libreloom/ui package (shared/ui/)
      allow: ["../../.."],
    },
    proxy: {
      "/api": {
        target: process.env.SOL_DEV_API_URL || "http://localhost:8080",
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            proxyReq.setHeader("X-Forwarded-For", req.socket?.remoteAddress || "");
          });
        },
      },
      "/health": {
        target: process.env.SOL_DEV_API_URL || "http://localhost:8080",
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            proxyReq.setHeader("X-Forwarded-For", req.socket?.remoteAddress || "");
          });
        },
      },
      // OIDC provider endpoints — served by the backend, not the SPA.
      "/.well-known": {
        target: process.env.SOL_DEV_API_URL || "http://localhost:8080",
        changeOrigin: true,
      },
      "/authorize": {
        target: process.env.SOL_DEV_API_URL || "http://localhost:8080",
        changeOrigin: true,
      },
      "/oauth": {
        target: process.env.SOL_DEV_API_URL || "http://localhost:8080",
        changeOrigin: true,
      },
      "/userinfo": {
        target: process.env.SOL_DEV_API_URL || "http://localhost:8080",
        changeOrigin: true,
      },
      "/revoke": {
        target: process.env.SOL_DEV_API_URL || "http://localhost:8080",
        changeOrigin: true,
      },
      "/end_session": {
        target: process.env.SOL_DEV_API_URL || "http://localhost:8080",
        changeOrigin: true,
      },
      "/keys": {
        target: process.env.SOL_DEV_API_URL || "http://localhost:8080",
        changeOrigin: true,
      },
    },
  },
});
