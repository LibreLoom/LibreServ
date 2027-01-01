import fs from "fs";
import path from "path";
import zlib from "zlib";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import sharedFonts from "../../shared/ui/vite/sharedFonts.js";
import { testBudget } from "../../shared/ui/vite/testBudget.js";
import { bundleReportPlugin } from "./scripts/bundle-report.js";

// One reading for both budgets, so test and hook timeouts agree.
const budget = testBudget(20000);

const lunadTarget = process.env.VITE_LUNAD_TARGET || "http://localhost:8090";

// Dev proxies in front of Vite (browser preview, port forwards) rewrite
// Host but leave Origin pointing at the outer port, so lunad's CSRF guard
// sees Origin != Host and 403s every POST through them. Rewrite Origin to
// the inbound Host on the way out so the guard always sees a match — dev
// only; the session-cookie CSRF token check still applies to authed
// mutations. Requests that sent no Origin (curl, device tokens) stay
// Origin-less, since lunad passes those through untouched.
const lunaProxy = (extra = {}) => ({
  target: lunadTarget,
  changeOrigin: false,
  configure: (proxy) => {
    proxy.on("proxyReq", (proxyReq, req) => {
      if (req.headers.origin) {
        proxyReq.setHeader("origin", `http://${req.headers.host}`);
      }
    });
  },
  ...extra,
});

// Excalidraw fetches its canvas fonts at runtime from
// window.EXCALIDRAW_ASSET_PATH (default: a CDN). Luna serves them itself —
// dev reads straight from node_modules, the build copies them into dist so
// lunad's embedded web root carries them. Nothing leaves the device.
const EXCALIDRAW_PACK = path.resolve(
  __dirname,
  "node_modules/@excalidraw/excalidraw/dist/prod",
);

// Precompress JS/CSS/etc. so lunad can serve the .br/.gz sibling instead of
// the raw file (see system/staticweb.rs). Brotli first, gzip as the fallback
// for clients that do not accept it. Only writes a sibling when it saves
// bytes. Lunad embeds dist, so the siblings ride along in the binary.
const precompressAssets = () => {
  let outDir = path.resolve(__dirname, "../crates/lunad/web/dist");
  const compress = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".vite") continue;
        compress(full);
        continue;
      }
      if (/\.(gz|br)$/.test(entry.name) || !/\.(js|css|html|svg|json|txt|map)$/.test(entry.name)) {
        continue;
      }
      const data = fs.readFileSync(full);
      if (data.length < 1024) continue;
      const gz = zlib.gzipSync(data, { level: 9 });
      if (gz.length < data.length) fs.writeFileSync(full + ".gz", gz);
      const br = zlib.brotliCompressSync(data, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
      });
      if (br.length < data.length) fs.writeFileSync(full + ".br", br);
    }
  };
  return {
    name: "luna-precompress-assets",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      compress(outDir);
    },
  };
};

const excalidrawAssets = () => {
  // The build's real output dir, so `vite build --outDir X` (the release tool
  // builds into a scratch dir) gets the fonts too.
  let outDir = path.resolve(__dirname, "../crates/lunad/web/dist");
  return {
    name: "luna-excalidraw-assets",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use("/excalidraw", (req, res, next) => {
        const rel = decodeURIComponent((req.url || "").split("?")[0]);
        const file = path.join(EXCALIDRAW_PACK, rel);
        const stat =
          file.startsWith(EXCALIDRAW_PACK + path.sep) &&
          fs.statSync(file, { throwIfNoEntry: false });
        if (!stat || !stat.isFile()) return next();
        if (file.endsWith(".woff2")) res.setHeader("content-type", "font/woff2");
        fs.createReadStream(file).pipe(res);
      });
    },
    closeBundle() {
      fs.cpSync(
        path.join(EXCALIDRAW_PACK, "fonts"),
        path.join(outDir, "excalidraw/fonts"),
        { recursive: true },
      );
    },
  };
};


// Testing-marathon results (dev only). The state gallery at /__states can't
// write into the repo from the browser, so it posts here and this writes
// testing/results.json, which is committed so collaborators share progress.
// Only the local gallery writes: a POST from any other address is refused,
// so an opted-in LAN dev server can still be read on a phone but not write.
const statesResults = () => {
  const file = path.resolve(__dirname, "testing/results.json");
  const read = () => {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
  };
  const loopbackPeer = (req) => {
    const addr = req.socket.remoteAddress || "";
    // 127.0.0.0/8, ::1, and their IPv4-mapped forms on a dual-stack socket.
    if (addr.startsWith("127.") || addr.startsWith("::ffff:127.")) return true;
    return addr === "::1" || addr === "::ffff:7f00:1";
  };
  return {
    name: "luna-states-results",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/__states/api/results", (req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.method === "GET") { res.end(JSON.stringify(read())); return; }
        if (req.method !== "POST") { res.statusCode = 405; res.end("{}"); return; }
        if (!loopbackPeer(req)) {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: "results are written from this machine only" }));
          return;
        }
        let raw = "";
        req.on("data", (c) => { raw += c; });
        req.on("end", () => {
          try {
            const { id, result } = JSON.parse(raw);
            if (typeof id !== "string" || !id) throw new Error("missing id");
            const all = read();
            all[id] = result;
            const sorted = Object.fromEntries(Object.entries(all).sort(([a], [b]) => a.localeCompare(b)));
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify(sorted, null, 2) + "\n");
            res.end(JSON.stringify(sorted));
          } catch {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: "bad result" }));
          }
        });
      });
    },
  };
};

// Loopback by default. The dev data directory (luna/dev) holds the daemon's
// JWT signing key, the generated dev password and the developer database, and
// Vite serves every file under fs.allow at /@fs/<path> — bound to every
// interface, those three go to anyone on the same Wi-Fi. For phone testing,
// opt in explicitly: VITE_DEV_HOST=0.0.0.0 binds all interfaces, or pass this
// machine's LAN name/address so it is also accepted as a Host.
const DEV_HOST = process.env.VITE_DEV_HOST || "127.0.0.1";
// Vite always accepts IP literals as Host; names must be listed. Keep the
// appliance name for testing against a real Luna, plus the opt-in host.
const DEV_ALLOWED_HOSTS = ["localhost", "127.0.0.1", "[::1]", "luna.local"];
if (!["127.0.0.1", "localhost", "0.0.0.0", "::", "::1", "[::]"].includes(DEV_HOST)) {
  DEV_ALLOWED_HOSTS.push(DEV_HOST);
}

export default defineConfig({
  plugins: [react(), tailwindcss(), excalidrawAssets(), sharedFonts(), precompressAssets(), statesResults(), bundleReportPlugin()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
    dedupe: ["react", "react-dom", "react-router-dom", "lucide-react", "@noble/ciphers", "@noble/curves", "@noble/hashes", "@noble/post-quantum", "@scure/bip39"],
  },
  publicDir: "public",
  // Mermaid is imported lazily by the Markdown renderer. Left out, the first
  // diagram makes Vite discover and optimize it mid-session (a reload plus a
  // multi-second stall); pre-bundled, the lazy import is one request.
  optimizeDeps: {
    include: ["mermaid"],
  },
  build: {
    manifest: true,
    outDir: "../crates/lunad/web/dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          // react-dom/server is only imported lazily (settings search); left to
          // the vendor rule it would ride in the preloaded vendor chunk.
          if (/node_modules\/react-dom\/(server|cjs\/react-dom-server)/.test(id)) return undefined;
          if (/node_modules\/(react|react-dom|react-router|react-router-dom|scheduler)\//.test(id)) return "vendor";
          // Only React Query belongs in the initial query chunk. Its siblings
          // (react-virtual, virtual-core) are used only by the lazy file
          // browser; grouping all of @tanstack here dragged them into first load.
          if (/node_modules\/@tanstack\/(react-query|query-core)\//.test(id)) return "query";
          // lucide-react is left to Rollup's automatic splitting: one shared
          // chunk for every icon would put icons from lazy pages (Settings,
          // Photos, Files) into the initial download. Icons used by the entry
          // stay with it; the rest stay in the page chunk that uses them.
          return undefined;
        },
        // Excalidraw is a lazy chunk that only downloads on open. A manual
        // chunk would drag shared helpers into it and make the entry preload
        // it, so just name the dynamic chunk: lunad's system check looks for
        // assets/excalidraw-*.js.
        chunkFileNames(chunk) {
          const isExcalidraw = chunk.facadeModuleId?.includes(
            "node_modules/@excalidraw/excalidraw/");
          return isExcalidraw
            ? "assets/excalidraw-[hash].js"
            : "assets/[name]-[hash].js";
        },
      },
    },
    chunkSizeWarningLimit: 500,
    minify: "esbuild",
    cssMinify: true,
  },
  server: {
    port: Number(process.env.VITE_DEV_PORT) || 3001,
    strictPort: true,
    host: DEV_HOST,
    open: false,
    allowedHosts: DEV_ALLOWED_HOSTS,
    // The state gallery's results file is data the dev server writes itself.
    // Watching it lets @tailwindcss/vite (which scans every non-ignored file
    // for class names) answer each save with a silent full-reload of every page.
    watch: { ignored: ["**/testing/results.json"] },
    fs: {
      // Only what the app itself needs: its source, the entry document, and
      // @libreloom/ui — a symlink into <repo>/shared/ui, which Vite serves at
      // its resolved path. The repo root must never be here: it would expose
      // luna/dev (jwt_secret, dev-password, luna.db) through /@fs/.
      allow: [
        path.resolve(__dirname, "src"),
        path.resolve(__dirname, "index.html"),
        fs.realpathSync(path.resolve(__dirname, "../../shared/ui")),
      ],
    },
    // Keep the browser Host header (changeOrigin: false). lunad's CSRF guard
    // compares Origin to Host; rewriting Host to :8090 makes every Vite-dev
    // POST look cross-site and returns 403 "Cross-site request blocked."
    proxy: {
      "/api": lunaProxy({ ws: true }),
      "/health": lunaProxy(),
      // Public share links live on lunad under /s/{token}. Navigations to the
      // link root stay on Vite so the dev build renders the share page; data
      // fetches (Accept: json) and sub-resources (list/file/media/zip/upload/
      // respond) always proxy through.
      "/s/": lunaProxy({
        bypass: (req) => {
          const pathname = (req.url || "").split("?")[0];
          const isRootNav = /^\/s\/[^/]+$/.test(pathname);
          return isRootNav && req.headers.accept?.includes("text/html")
            ? req.url
            : undefined;
        },
      }),
      // Static EuroOffice pack + the docstorage socket from lunad. The editor
      // runs client-side; every asset and the WS live under /eurooffice.
      "/eurooffice": { target: lunadTarget, changeOrigin: false, ws: true },
      // The editor iframe resolves ../../sdkjs/ against the site root
      // (Document Server's nginx layout) — lunad serves it from the pack.
      "/sdkjs": { target: lunadTarget, changeOrigin: false },
      // Static draw.io webapp pack from lunad (self-hosted diagrams.net —
      // the editor iframe is same-origin, no websocket needed).
      "/drawio": { target: lunadTarget, changeOrigin: false },
      // sdkjs loads font metrics from site-root /fonts (same nginx layout).
      // Luna's brand fonts live in public/fonts — serve local files first;
      // only paths missing from public/ go to lunad's pack fonts dir.
      "/fonts": {
        target: lunadTarget,
        changeOrigin: false,
        bypass: (req) => {
          const local = path.resolve(__dirname, "public", `.${req.url}`);
          if (fs.existsSync(local) && fs.statSync(local).isFile()) {
            return req.url;
          }
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.js"],
    globals: true,
    include: ["src/**/*.test.{js,jsx}"],
    // Heavy jsdom pages (Settings, Files) take 1-2s alone and several times
    // that when every worker is busy; the 5s default flaked on a loaded machine.
    // The budget stretches (up to 2x, logged) while a release build shares the
    // box, and is capped so a real hang still fails promptly.
    testTimeout: budget,
    hookTimeout: budget,
    // Four forks is the sweet spot on an 8-core box; more only queue behind
    // the CPU when a release build shares it.
    maxWorkers: 4,
  },
});
