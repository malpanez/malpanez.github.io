// Static server for dist/ that sends the production security headers, so Lighthouse
// in CI sees the same CSP violations a visitor's browser would.
// Usage: node scripts/serve-csp.mjs [port] [root]   (PORT env also works; default 8080, dist)
import { createServer } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CSP_FILE = path.join(SCRIPT_DIR, '..', '.github', 'csp.txt');

const PORT = Number.parseInt(process.argv[2] ?? process.env.PORT ?? '8080', 10);
const ROOT_ARG = process.argv[3] ?? 'dist';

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

function isInside(root, candidate) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

async function statOrNull(file) {
  try {
    return await stat(file);
  } catch {
    return null;
  }
}

// Mirrors GitHub Pages: a directory serves its index.html, an extensionless path falls back to .html.
async function resolveFile(root, urlPath) {
  const candidate = path.resolve(root, `.${urlPath}`);
  if (!isInside(root, candidate)) return null;

  const info = await statOrNull(candidate);
  let file = null;
  if (info?.isFile()) {
    file = candidate;
  } else if (info?.isDirectory()) {
    const index = path.join(candidate, 'index.html');
    if ((await statOrNull(index))?.isFile()) file = index;
  } else if (path.extname(candidate) === '') {
    const html = `${candidate}.html`;
    if ((await statOrNull(html))?.isFile()) file = html;
  }
  if (file === null) return null;

  const real = await realpath(file);
  return isInside(root, real) ? real : null;
}

function send(res, status, headers, body) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

async function handle(root, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' }, 'Method Not Allowed\n');
    return;
  }

  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
  } catch {
    send(res, 400, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Bad Request\n');
    return;
  }
  if (urlPath.includes('\0')) {
    send(res, 400, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Bad Request\n');
    return;
  }

  const file = await resolveFile(root, urlPath);
  if (file === null) {
    send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Not Found\n');
    return;
  }

  const body = await readFile(file);
  const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  send(res, 200, { 'Content-Type': type, 'Content-Length': body.length }, req.method === 'HEAD' ? undefined : body);
}

async function main() {
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    throw new Error(`invalid port: ${process.argv[2] ?? process.env.PORT}`);
  }
  const root = await realpath(path.resolve(ROOT_ARG));
  if (!(await stat(root)).isDirectory()) throw new Error(`${root} is not a directory`);

  const server = createServer((req, res) => {
    handle(root, req, res).catch((err) => {
      console.error(`${req.method} ${req.url}: ${err.message}`);
      if (!res.headersSent) send(res, 500, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Internal Server Error\n');
      else res.destroy();
    });
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Serving ${root} at http://localhost:${PORT}/ with the production CSP`);
  });
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
