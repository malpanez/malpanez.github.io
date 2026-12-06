/* global Headers, Request */
/**
 * HomelabForge Service Worker
 * Optimized for performance and offline capabilities
 */

// Placeholder: scripts/build.js replaces this line with a hash of the precached
// content, so every deploy gets a fresh cache and activate drops the previous one.
const CACHE_VERSION = 'dev';
const CACHE_NAME = `homelabforge-${CACHE_VERSION}`;

// Assets to cache on install - keep minimal for fast SW install
const STATIC_ASSETS = [
    '/',
    '/index.html',
    '/offline.html',
    '/assets/css/styles.min.css',
    '/assets/js/main.js',
    '/assets/js/theme-init.js',
    '/assets/fonts/red-hat-display-latin-wght-normal.woff2',
    '/assets/fonts/red-hat-text-latin-wght-normal.woff2',
    '/assets/fonts/red-hat-mono-latin-wght-normal.woff2',
    '/assets/icons/favicon-32x32.png',
    '/assets/icons/icon-192x192.png',
    '/manifest.json'
];

// The build content-hashes CSS/JS filenames, so a cached /assets/ copy never goes
// stale: a changed file gets a new URL. They are cache-first like fonts and images.
const CACHE_FIRST_EXTENSIONS = new Set(['css', 'js', 'woff2', 'woff', 'ttf', 'eot', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico']);

/**
 * Install Event - Cache static assets.
 * A failed precache rejects waitUntil, so the install fails and the browser
 * retries on the next navigation instead of activating with an empty cache.
 */
globalThis.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => {
                // cache: 'reload' bypasses the browser HTTP cache, so a new worker
                // never precaches an old "/" that points at previous hashed assets.
                return cache.addAll(STATIC_ASSETS.map((url) => new Request(url, { cache: 'reload' })));
            })
            .then(() => globalThis.skipWaiting()) // Activate immediately
    );
});

/**
 * Activate Event - Clean up old caches
 */
globalThis.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((cacheNames) => {
                return Promise.all(
                    cacheNames
                        .filter((name) => name.startsWith('homelabforge-') && name !== CACHE_NAME)
                        .map((name) => caches.delete(name))
                );
            })
            .then(() => globalThis.clients.claim()) // Take control immediately
    );
});

/**
 * Fetch Event - Serve from cache with network fallback
 */
globalThis.addEventListener('fetch', (event) => {
    const { request } = event;
    const url = new URL(request.url);

    // Skip cross-origin and non-GET requests. Unbuilt source (`npm start`) has
    // unhashed CSS/JS, which cache-first would serve stale, so it is not cached.
    if (url.origin !== location.origin || request.method !== 'GET' || CACHE_VERSION === 'dev') {
        return;
    }

    if (request.mode === 'navigate') {
        event.respondWith(navigationStrategy(event));
        return;
    }

    // Only the build's own assets are content-hashed; anything else (e.g. scripts
    // Cloudflare injects under /cdn-cgi/) must not be frozen by cache-first.
    const fileExtension = url.pathname.split('.').pop();
    if (url.pathname.startsWith('/assets/') && CACHE_FIRST_EXTENSIONS.has(fileExtension)) {
        event.respondWith(cacheFirstStrategy(event));
    }
    // Everything else falls through to the network with no SW involvement.
});

/**
 * Store a copy of the response without delaying it; the event stays alive until
 * the write ends, and a failed write (e.g. quota) is logged, not left unhandled.
 */
function storeInCache(event, cache, response) {
    event.waitUntil(
        cache.put(event.request, response.clone()).catch((error) => {
            console.warn('[SW] Cache write failed:', event.request.url, error);
        })
    );
}

/**
 * Cache First Strategy - Try cache, fallback to network.
 * Best for: content-hashed CSS/JS, images and fonts.
 */
async function cacheFirstStrategy(event) {
    const { request } = event;
    const cache = await caches.open(CACHE_NAME);

    try {
        const cached = await cache.match(request);
        if (cached) {
            return cached;
        }

        const response = await fetch(request);
        if (response?.status === 200) {
            storeInCache(event, cache, response);
        }
        return response;
    } catch (error) {
        console.error('[SW] Cache-first strategy failed:', error);
        return offlineResponse('text/plain');
    }
}

/**
 * Navigation strategy - network first, then the cached page ignoring the query
 * string, then the offline page. Responses for URLs with a query string are not
 * stored, so tracking parameters cannot fill the cache with copies of one page.
 */
async function navigationStrategy(event) {
    const { request } = event;
    const cache = await caches.open(CACHE_NAME);

    try {
        const response = await fetch(request);
        if (response?.status === 200 && new URL(request.url).search === '') {
            storeInCache(event, cache, response);
        }
        return response;
    } catch {
        const cached = await cache.match(request, { ignoreSearch: true });
        if (cached) {
            return cached;
        }

        const offlinePage = await cache.match('/offline.html');
        return offlinePage || offlineResponse('text/html');
    }
}

/**
 * Minimal offline response used when nothing is cached.
 */
function offlineResponse(contentType) {
    return new Response('Offline - Content not available', {
        status: 503,
        statusText: 'Service Unavailable',
        headers: new Headers({ 'Content-Type': contentType })
    });
}
