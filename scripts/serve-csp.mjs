// Static server for dist/ that sends the production security headers, so Lighthouse
// in CI sees the same CSP violations a visitor's browser would.
// Usage: node scripts/serve-csp.mjs [port]   (PORT env also works; default 8080)
//
// dist/ is indexed once at startup and requests are looked up in that index, so no
// filesystem path is ever built from a request URL (no traversal to guard against).
import { createServer } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CSP_FILE = path.join(SCRIPT_DIR, '..', '.github', 'csp.txt');
const DIST_DIR = path.join(SCRIPT_DIR, '..', 'dist');

const PORT = Number.parseInt(process.argv[2] ?? process.env.PORT ?? '8080', 10);

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function loadCsp(file) {
  const csp = readFileSync(file, 'utf8').trim();
  if (csp === '' || csp.includes('\n')) {
    throw new Error(`${file} must hold the CSP on a single non-empty line`);
  }
  return csp;
}

const SECURITY_HEADERS = {
  'Content-Security-Policy': loadCsp(CSP_FILE),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy':
    'geolocation=(), microphone=(), camera=(), payment=(), usb=(), magnetometer=(), gyroscope=()',
};

// Maps every URL GitHub Pages would answer to the file it serves: a directory serves its
// index.html, and an extensionless path falls back to <path>.html.
async function buildRoutes(root) {
  const routes = new Map();
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const url = `/${path.relative(root, file).split(path.sep).join('/')}`;
    routes.set(url, file);
    if (entry.name === 'index.html') {
      const dir = url.slice(0, -'index.html'.length);
      routes.set(dir, file);
      if (dir !== '/') routes.set(dir.slice(0, -1), file);
    } else if (url.endsWith('.html')) {
      routes.set(url.slice(0, -'.html'.length), file);
    }
  }
  return routes;
}

function send(res, status, headers, body) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

function sendText(res, status, text, extra = {}) {
  send(res, status, { 'Content-Type': 'text/plain; charset=utf-8', ...extra }, `${text}\n`);
}

async function handle(routes, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
    return;
  }

  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
  } catch {
    sendText(res, 400, 'Bad Request');
    return;
  }

  const file = routes.get(urlPath);
  if (file === undefined) {
    sendText(res, 404, 'Not Found');
    return;
  }

  const body = await readFile(file);
  const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  send(res, 200, { 'Content-Type': type, 'Content-Length': body.length }, req.method === 'HEAD' ? undefined : body);
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error('invalid port: expected an integer between 1 and 65535');
  process.exit(1);
}

const routes = await buildRoutes(DIST_DIR);

const server = createServer((req, res) => {
  handle(routes, req, res).catch((err) => {
    console.error(`request failed: ${err.code ?? err.name}`);
    if (res.headersSent) res.destroy();
    else sendText(res, 500, 'Internal Server Error');
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Serving ${DIST_DIR} (${routes.size} routes) at http://localhost:${PORT}/ with the production CSP`);
});
