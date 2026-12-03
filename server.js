/**
 * SpeakFlow AI — Zero-Dependency Local Production Server
 * Loads GEMINI_API_KEY from .env server-side and proxies /api/gemini safely.
 * Blocks all direct HTTP access to .env, .git, server files, and /api source code.
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const geminiHandler = require("./api/gemini");

const ROOT_DIR = __dirname;

// Built-in .env loader (does not overwrite existing environment variables)
function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env) || process.env[key] === "") {
      process.env[key] = val;
    }
  }
}

loadDotEnv(path.join(ROOT_DIR, ".env"));
loadDotEnv(path.join(ROOT_DIR, ".env.local"));

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2"
};

const BLOCKED_FILES = new Set([
  "server.js",
  "package.json",
  "package-lock.json",
  "vercel.json",
  "readme.md"
]);

function isPathForbidden(urlPath) {
  const normalized = urlPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((seg) => seg.startsWith(".") || seg === ".." || seg === "api" || seg === "node_modules")) {
    return true;
  }
  if (segments.length === 1 && BLOCKED_FILES.has(segments[0].toLowerCase())) {
    return true;
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = decodeURIComponent(parsedUrl.pathname);

    // Secure API route
    if (pathname === "/api/gemini" || pathname === "/api/gemini/") {
      await geminiHandler(req, res);
      return;
    }

    // Never serve .env, dotfiles, server.js, or /api source
    if (isPathForbidden(pathname)) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Forbidden");
      return;
    }

    const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const absPath = path.resolve(ROOT_DIR, relPath);

    // Ensure resolved path remains strictly inside ROOT_DIR
    if (!absPath.startsWith(ROOT_DIR + path.sep) && absPath !== path.join(ROOT_DIR, "index.html")) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    fs.stat(absPath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("Not Found");
        return;
      }

      const ext = path.extname(absPath).toLowerCase();
      res.statusCode = 200;
      res.setHeader("Content-Type", MIME_TYPES[ext] || "application/octet-stream");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
      res.setHeader("Permissions-Policy", "microphone=(self)");
      if (ext === ".html") {
        res.setHeader("Cache-Control", "no-cache");
      }

      fs.createReadStream(absPath).pipe(res);
    });
  } catch {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: "Internal server error" }));
  }
});

const PORT = parseInt(process.env.PORT || "3000", 10);
server.listen(PORT, "0.0.0.0", () => {
  const configured = Boolean((process.env.GEMINI_API_KEY || "").trim());
  console.log(`SpeakFlow AI server running on http://localhost:${PORT}`);
  console.log(`Gemini API (.env): ${configured ? "CONFIGURED (hidden server-side)" : "NOT SET (using built-in local adaptive engine)"}`);
});
