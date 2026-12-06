
import fs from 'fs-extra';
import { glob } from 'glob';
import CleanCSS from 'clean-css';
import * as esbuild from 'esbuild';
import { minify as htmlMinify } from 'html-minifier-terser';
import path from 'node:path';
import crypto from 'node:crypto';
import postcss from 'postcss';
import autoprefixer from 'autoprefixer';
import sharp from 'sharp';

const DIST_DIR = 'dist';

// Maps stable public asset paths to their content-hashed equivalents so HTML and
// the service worker can be rewritten after the assets are built. Content hashing
// makes the 1-year immutable cache safe: a content change yields a new URL.
const assetManifest = {};

function contentHash(data) {
  return crypto.createHash('sha256').update(data).digest('hex').slice(0, 8);
}

function applyManifest(text) {
  let out = text;
  for (const [from, to] of Object.entries(assetManifest)) {
    out = out.split(from).join(to);
  }
  return out;
}

const HTML_MINIFY_OPTIONS = {
  collapseWhitespace: true,
  removeComments: true,
  removeOptionalTags: false,
  removeRedundantAttributes: true,
  removeScriptTypeAttributes: true,
  removeStyleLinkTypeAttributes: true,
  useShortDoctype: true,
  minifyCSS: true,
  minifyJS: true,
};

// esbuild resolves imports into one scope-isolated IIFE per entry point. Its output
// is deterministic for identical input, which keeps the content hashes reproducible.
// console.warn/error stay; log/info/debug calls are dropped as side-effect free.
const ESBUILD_OPTIONS = {
  bundle: true,
  minify: true,
  format: 'iife',
  target: 'es2020',
  write: false,
  legalComments: 'none',
  drop: ['debugger'],
  pure: ['console.log', 'console.info', 'console.debug'],
  logLevel: 'silent',
};

const SW_CACHE_VERSION_RE = /^const CACHE_VERSION = '[^'\n]*';$/m;
const SW_STATIC_ASSETS_RE = /const STATIC_ASSETS = \[([^\]]*)\]/;

// Glob patterns for raster sources that get re-encoded (optimized + WebP sibling).
const RASTER_GLOBS = [
  'assets/img/**/*.{jpg,jpeg,png}',
  'assets/books/**/*.{jpg,jpeg,png}',
];
const SVG_GLOBS = ['assets/img/**/*.svg', 'assets/books/**/*.svg'];

const ROOT_FILES = [
  'sw.js',
  'CNAME',
  'robots.txt',
  'sitemap.xml',
  'manifest.json',
  'og-image.png',
  'LICENSE',
  '.nojekyll',
  '.well-known',
];

const ASSET_FOLDERS = ['assets/icons', 'assets/fonts']; // books and img are handled by optimizeImages

async function cleanDist() {
  console.log(`Cleaning ${DIST_DIR} directory...`);
  await fs.emptyDir(DIST_DIR);
}

async function minifyHtmlFiles() {
  console.log('Minifying HTML files...');
  const htmlFiles = await glob('**/*.html', { ignore: ['node_modules/**', `${DIST_DIR}/**`] });
  for (const file of htmlFiles) {
    const content = await fs.readFile(file, 'utf-8');
    const minifiedContent = await htmlMinify(content, HTML_MINIFY_OPTIONS);
    const destPath = path.join(DIST_DIR, file);
    await fs.ensureDir(path.dirname(destPath));
    await fs.writeFile(destPath, applyManifest(minifiedContent));
    console.log(`Successfully minified and copied ${file} to ${destPath}`);
  }
}

async function processCssFiles() {
  console.log('Processing and minifying CSS files...');
  const cssFiles = await glob('assets/css/**/*.css', { ignore: [`${DIST_DIR}/**`, '**/*.min.css'] });
  const cleanCSS = new CleanCSS({
    level: 2,
    compatibility: '*',
  });
  const postcssProcessor = postcss([autoprefixer]);

  for (const file of cssFiles) {
    try {
      const content = await fs.readFile(file, 'utf-8');
      const postCssResult = await postcssProcessor.process(content, { from: file, to: file });
      const minified = cleanCSS.minify(postCssResult.css);

      if (minified.errors.length > 0) {
        console.error(`CSS errors in ${file}:`, minified.errors);
        throw new Error(`CSS minification failed for ${file}`);
      }

      if (minified.warnings.length > 0) {
        console.warn(`CSS warnings in ${file}:`, minified.warnings);
      }

      const hash = contentHash(minified.styles);
      const relMin = file.replace(/\.css$/, '.min.css');
      const relHashed = file.replace(/\.css$/, `.${hash}.min.css`);
      const destPath = path.join(DIST_DIR, relHashed);
      await fs.ensureDir(path.dirname(destPath));
      await fs.writeFile(destPath, minified.styles);
      assetManifest[`/${relMin}`] = `/${relHashed}`;
      console.log(`Successfully processed and minified ${file} to ${destPath}`);
    } catch (error) {
      console.error(`Failed to process ${file}:`, error.message);
      throw error;
    }
  }
}

async function bundleJs(entry) {
  const result = await esbuild.build({ ...ESBUILD_OPTIONS, entryPoints: [entry] });
  if (result.outputFiles.length !== 1) {
    throw new Error(`esbuild emitted ${result.outputFiles.length} files for ${entry}, expected 1`);
  }
  return result.outputFiles[0].text;
}

// Every top-level assets/js/*.js is an entry point: main.js pulls in modules/ through
// its imports, standalone files (theme-init.js) bundle to themselves.
async function bundleAndMinifyJs() {
  console.log('Bundling and minifying JavaScript...');
  const entries = (await glob('assets/js/*.js', {
    ignore: [`${DIST_DIR}/**`, '**/*.min.js'],
  })).sort();

  for (const file of entries) {
    try {
      const code = await bundleJs(file);
      const relHashed = file.replace(/\.js$/, `.${contentHash(code)}.js`);
      const dest = path.join(DIST_DIR, relHashed);
      await fs.ensureDir(path.dirname(dest));
      await fs.writeFile(dest, code);
      assetManifest[`/${file}`] = `/${relHashed}`;
      console.log(`Successfully bundled ${file} to ${dest} (${code.length} bytes)`);
    } catch (error) {
      console.error(`Failed to bundle ${file}:`, error.message);
      throw error;
    }
  }
}

// Re-encode every raster (jpg/png) with sharp into an optimized same-format file
// plus a WebP sibling, preserving the source path under dist/. SVGs are copied
// through unchanged (sharp rasterizes rather than minifies SVG).
async function optimizeImages() {
  console.log('Optimizing images and generating WebP...');
  const rasters = await glob(RASTER_GLOBS, { ignore: [`${DIST_DIR}/**`] });
  for (const file of rasters) {
    const destPath = path.join(DIST_DIR, file);
    await fs.ensureDir(path.dirname(destPath));

    const pipeline = sharp(await fs.readFile(file));
    const isPng = path.extname(file).toLowerCase() === '.png';
    const optimized = isPng
      ? await pipeline.clone().png({ compressionLevel: 9, palette: true, quality: 80 }).toBuffer()
      : await pipeline.clone().jpeg({ quality: 80, mozjpeg: true }).toBuffer();
    await fs.writeFile(destPath, optimized);

    const webpDest = destPath.replace(/\.(jpe?g|png)$/i, '.webp');
    await fs.writeFile(webpDest, await pipeline.clone().webp({ quality: 80 }).toBuffer());
    console.log(`Optimized ${file} (+ WebP)`);
  }

  const svgs = await glob(SVG_GLOBS, { ignore: [`${DIST_DIR}/**`] });
  for (const file of svgs) {
    const destPath = path.join(DIST_DIR, file);
    await fs.ensureDir(path.dirname(destPath));
    await fs.copy(file, destPath);
    console.log(`Copied ${file} (SVG, not re-encoded)`);
  }
  console.log('Successfully optimized images.');
}

async function copyOtherAssets() {
  console.log('Copying other assets...');
  for (const folder of ASSET_FOLDERS) {
    const destPath = path.join(DIST_DIR, 'assets', folder.replace('assets/', ''));
    await fs.copy(folder, destPath);
    console.log(`Successfully copied ${folder} to ${destPath}`);
  }
}

async function copyRootFiles() {
  console.log('Copying root files...');
  for (const file of ROOT_FILES) {
    if (await fs.pathExists(file)) {
      const destPath = path.join(DIST_DIR, file);
      await fs.copy(file, destPath);
      console.log(`Successfully copied ${file} to ${destPath}`);
    } else {
      console.warn(`Warning: ${file} not found, skipping...`);
    }
  }
}

function precachePaths(swSource) {
  const match = SW_STATIC_ASSETS_RE.exec(swSource);
  if (!match) {
    throw new Error('sw.js: STATIC_ASSETS array not found');
  }
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

// The cache name is a hash of everything the service worker serves from its
// precache: the asset manifest, the SW source and the bytes of every precached file.
// Any content change yields a new cache (activate then deletes the old one); the same
// input yields the same name, so rebuilding an unchanged tree is a no-op for clients.
async function cacheVersion(swSource, precached) {
  const hash = crypto.createHash('sha256');
  for (const [from, to] of Object.entries(assetManifest).sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(`${from}=${to}\n`);
  }
  hash.update(await fs.readFile('sw.js'));
  for (const url of [...precached].sort((a, b) => a.localeCompare(b))) {
    const file = path.join(DIST_DIR, url === '/' ? 'index.html' : url);
    if (!(await fs.pathExists(file))) {
      throw new Error(`sw.js precaches ${url} but ${file} does not exist; install would fail`);
    }
    hash.update(`\0${url}\0`);
    hash.update(await fs.readFile(file));
  }
  return hash.digest('hex').slice(0, 16);
}

async function stampServiceWorker() {
  const swPath = path.join(DIST_DIR, 'sw.js');
  if (!(await fs.pathExists(swPath))) {
    throw new Error(`${swPath} not found`);
  }
  const sw = applyManifest(await fs.readFile(swPath, 'utf-8'));
  if (!SW_CACHE_VERSION_RE.test(sw)) {
    throw new Error("sw.js: placeholder line \"const CACHE_VERSION = '...';\" not found");
  }
  const version = await cacheVersion(sw, precachePaths(sw));
  await fs.writeFile(swPath, sw.replace(SW_CACHE_VERSION_RE, `const CACHE_VERSION = '${version}';`));
  console.log(`Rewrote service worker precache paths; CACHE_VERSION=${version}`);
}

// Fail the build if any HTML/SW reference points at a CSS/JS asset that was not
// emitted (e.g. a missed manifest rewrite). Turns silent breakage into a hard error.
async function verifyAssetRefs() {
  const files = await glob(`${DIST_DIR}/**/*.{html,js}`);
  const refRe = /\/assets\/(?:css|js)\/[A-Za-z0-9._-]+\.(?:min\.css|js)/g;
  const missing = [];
  for (const file of files) {
    const text = await fs.readFile(file, 'utf-8');
    for (const ref of text.match(refRe) || []) {
      if (!(await fs.pathExists(path.join(DIST_DIR, ref)))) {
        missing.push(`${ref} (referenced in ${path.relative(DIST_DIR, file)})`);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(`Build references assets that do not exist:\n  ${missing.join('\n  ')}`);
  }
  console.log('Asset reference integrity check passed.');
}

try {
  console.log('Starting build process...');
  await cleanDist();
  await processCssFiles();
  await bundleAndMinifyJs();
  await minifyHtmlFiles();
  await optimizeImages();
  await copyOtherAssets();
  await copyRootFiles();
  await stampServiceWorker();
  await verifyAssetRefs();
  console.log('Build process completed successfully!');
} catch (error) {
  console.error('Build process failed:', error);
  process.exit(1);
}
