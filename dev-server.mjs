import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const FRONTEND = path.resolve("frontend");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  // Proxy /api/* and /s/* to Wrangler
  if (urlPath.startsWith("/api/") || urlPath.startsWith("/s/")) {
    const proxy = http.request(
      { hostname: "127.0.0.1", port: 8787, path: req.url, method: req.method, headers: req.headers },
      (pRes) => {
        res.writeHead(pRes.statusCode || 502, pRes.headers);
        pRes.pipe(res);
      }
    );
    proxy.on("error", () => {
      res.writeHead(502);
      res.end("Worker not reachable on :8787");
    });
    req.pipe(proxy);
    return;
  }

  // Serve static files from frontend/
  let filePath = path.join(FRONTEND, urlPath === "/" ? "index.html" : urlPath);
  if (!filePath.startsWith(FRONTEND) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(FRONTEND, "index.html");
  }
  const ext = path.extname(filePath);
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
}).listen(8788, () => console.log("Cloud Library running at http://localhost:8788"));
