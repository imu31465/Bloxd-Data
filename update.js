#!/usr/bin/env node
// ============================================================================
// Bloxd.io data update script (single file / zero dependencies / Node >= 18)
//
//   node update.js              check the latest bundle and update this folder if it changed
//   node update.js --force      re-extract even if the bundle is the same as last time
//   node update.js --skip-fetch re-extract from the downloaded bundle (no network)
//
// How it works:
//   1. Detect the main bundle URL from the bloxd.io HTML (the filename contains a content hash)
//   2. If the build is code-split (webpack 5), also download the async chunks declared by
//      the main bundle and merge their module tables into the main one
//   3. Execute the registry-building code inside the bundle on the same V8 the game uses
//      (the webpack runtime is reproduced on Node; both are V8, so results match the live game)
//   4. Write to a temp folder (.update_tmp) -> verify -> swap in
//      (a mid-run failure cannot corrupt the existing data in this folder)
//
// Files updated (inside this folder):
//   entries.json               id<->name map for all entries (block+item) as [{id, name}] (sorted by id, contiguous 0..N)
//   entries/                   one JSON per entry (5-digit zero-padded ID_Name.json, kind=block/item)
//   textures/                  one PNG per entry (atlas tile / sprite / fallback)
//   media/                     every webpack static/media asset (sprites, atlases, GLB models, wasm, fonts, SVG, WebP)
//   models/                    item models from the CDN (/models/<Name>.glb, name-keyed)
//   sounds/                    generated sound registry (ogg+m4a) and music tracks (mp3) from the CDN
//   translations/              UI translation JSONs from the CDN
//   site/                      site-root files outside the bundles (/textures game art, sky boxes, day/night,
//                               charSkins previews, /videos previews)
//   assets.json                per-category asset index (counts + bytes)
//   README.md / CHANGES.md /     documentation / added+removed / ID changes from the previous run
//   ID-CHANGES.md / HISTORY.md   older runs (text-only, no thumbnails)
//   update-state.json          last bundle url + diff counts (committed, used by CI to skip unchanged runs)
//
// JS/CSS bundles themselves (main.js + async chunks + css) are archived by
// https://github.com/imu31465/Bloxd-Build-Monitor and deliberately excluded here.
// Compatibility: if legacy blocks.json / items.json / blocks/ / items/ exist, they are read and
//               migrated to the unified format on a successful update (legacy files are deleted).
//
// The bundle cache lives in the OS temp folder (bloxd-io-update).
// update-state.json (committed) records the last bundle + diff so that CI runs
// and other machines skip extraction when the bundle is unchanged.
// ============================================================================
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const OUT = __dirname; // bloxd_data folder containing this script
const STAGING = path.join(OUT, '.update_tmp');
const REPO_STATE_PATH = path.join(OUT, 'update-state.json');
const INLINE_LIST_MAX = 15; // lists longer than this are collapsed into <details> in CHANGES.md
const CACHE = path.join(os.tmpdir(), 'bloxd-io-update');
const SRC_PATH = path.join(CACHE, 'bloxd_main.js');
const STATE_PATH = path.join(CACHE, 'state.json');
const ORIGIN = 'https://bloxd.io';
const FORCE = process.argv.includes('--force');
const SKIP_FETCH = process.argv.includes('--skip-fetch');
const REFRESH_ASSETS = process.argv.includes('--refresh-assets'); // re-download name-keyed assets (models/music/site) even when the file already exists

// Bump when the asset extraction logic changes: the next run re-syncs every category once,
// even when the bundle URL is unchanged (the committed update-state.json records the version).
const ASSETS_VERSION = 1;

// The name-keyed CDN the game prefixes with clientSideServerUrls.staticUrl (static1..static8
// all serve the same content; one host keeps downloads cache-friendly).
const STATIC_CDN = 'https://static1.bloxd.io';
const ASSET_CONCURRENCY = 12;

const AIR_NOTE = 'Air is not instantiated in the registry; id 0 is a special value in the game code (Sj: 0 === id -> "Air").';

// ---------- Logging ----------
const t0 = Date.now();
let stepNo = 0;
function logStep(title) { stepNo++; console.log(`\n[${stepNo}] ${title}`); }
function logSub(msg) { console.log(`    ${msg}`); }
function elapsed() { return ((Date.now() - t0) / 1000).toFixed(1) + 's'; }

// ============================================================================
// 1. Bundle fetch (detect the main bundle URL from the bloxd.io HTML and download it)
// ============================================================================
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Referer': 'https://bloxd.io/',
};

// Real Node fetch, saved before the browser-harness stubs replace globalThis.fetch.
// Used by writeTextures for the item sprite downloads (the harness must never touch the network).
const rawFetch = globalThis.fetch && globalThis.fetch.bind(globalThis);

async function httpGet(url) {
  // bloxd.io intermittently answers 503/429 to CI runners; a single attempt
  // used to fail the whole run before anything could be committed.
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url, { headers: HEADERS, redirect: 'follow' });
      if (res.ok) return { buf: Buffer.from(await res.arrayBuffer()), finalUrl: res.url || url };
      lastErr = new Error(`HTTP ${res.status} for ${url}`);
      if (res.status !== 429 && res.status < 500) break;
    } catch (e) {
      lastErr = e;
    }
    if (attempt < 4) await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
  }
  throw lastErr;
}

// Example HTML: <script defer src="/static/js/6qxffk.main.5912a15f.js">
// Prefer "*.main.*.js"; fall back to /static/js/*.js if absent
function findMainBundleUrl(html) {
  const main = html.match(/["'(]?(\/static\/js\/[A-Za-z0-9_.-]*main[A-Za-z0-9_.-]*\.js)/);
  if (main) return main[1];
  const any = html.match(/["'(]?(\/static\/js\/[A-Za-z0-9_.-]+\.js)/);
  return any ? any[1] : null;
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch (_) { return {}; }
}
function writeState(st) {
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(st, null, 2));
}

function readRepoState() {
  try { return JSON.parse(fs.readFileSync(REPO_STATE_PATH, 'utf8')); } catch (_) { return {}; }
}
function writeRepoState(st) {
  fs.writeFileSync(REPO_STATE_PATH, JSON.stringify(st, null, 2) + '\n');
}

// The 8-hex content hash embedded in the bundle file name (e.g. ...main.6188124c.js)
function hash8FromUrl(url) {
  const m = String(url || '').match(/\.([0-9a-f]{8})\.js$/);
  return m ? m[1] : null;
}

// Bundle info regardless of the source (fresh fetch / cached bundle / temp cache)
function bundleInfo(fetchInfo) {
  const st = readState();
  const url = fetchInfo ? fetchInfo.url : (st.lastBundleUrl || null);
  if (!url) return null;
  const sha256 = fetchInfo ? fetchInfo.sha256 : (st.lastSha256 || null);
  return {
    url,
    file: fetchInfo ? fetchInfo.file : (st.lastBundleFile || (url.split('/').pop() || null)),
    sha256,
    hash8: hash8FromUrl(url) || (sha256 ? sha256.slice(0, 8) : null),
  };
}

async function fetchLatestBundle() {
  logStep('Checking the bloxd.io main bundle');
  fs.mkdirSync(CACHE, { recursive: true });
  const { buf: htmlBuf, finalUrl } = await httpGet(ORIGIN + '/');
  const html = htmlBuf.toString('utf8');
  const rel = findMainBundleUrl(html);
  if (!rel) throw new Error('Bundle URL not found in HTML (site structure may have changed)');
  const url = new URL(rel, finalUrl).href;
  logSub(`Detected: ${rel}`);

  // Committed repo state has priority: run only when the bundle differs from what the
  // current data was extracted from (this is what makes CI a cheap no-op loop).
  if (!FORCE) {
    const repo = readRepoState();
    if (repo && repo.lastBundle && repo.lastBundle.url === url && repo.assetsVersion === ASSETS_VERSION && !repo.assetsPending) {
      logSub('Same bundle and asset schema as the committed state -> nothing to do');
      return { changed: false, url, file: rel, sha256: repo.lastBundle.sha256 || null };
    }
  }

  const state = readState();
  if (state.lastBundleUrl === url && fs.existsSync(SRC_PATH)) {
    logSub('Bundle is new for this repo, but already cached locally');
    const chunkMap = findChunkMap(fs.readFileSync(SRC_PATH, 'utf8'));
    const chunkFiles = chunkMap ? await downloadChunkFiles(chunkMap) : [];
    return { changed: true, url, file: rel, sha256: state.lastSha256 || null, chunkFiles };
  }

  logSub('Downloading ...');
  const { buf } = await httpGet(url);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  fs.writeFileSync(SRC_PATH, buf);
  writeState({
    ...state,
    lastBundleUrl: url,
    lastBundleFile: rel,
    lastSha256: sha256,
    lastFetchedAt: new Date().toISOString(),
    bytes: buf.length,
  });
  logSub(`Saved: ${(buf.length / 1e6).toFixed(1)} MB / sha256 ${sha256.slice(0, 16)}...`);
  const chunkMap = findChunkMap(buf.toString('utf8'));
  const chunkFiles = chunkMap ? await downloadChunkFiles(chunkMap) : [];
  return { changed: true, url, file: rel, sha256, bytes: buf.length, chunkFiles };
}

// ============================================================================
// 2. Browser global stubs (harness to run the bundle on Node)
// ============================================================================
// NOTE: the harness only reproduces the webpack module system; async chunks are
// merged into the module table beforehand (see loadModuleTable), so chunk
// requests are stubbed and never hit the network during extraction.
function installBrowserStubs() {
  function addProp(obj, name, getter) {
    Object.defineProperty(obj, name, { get: getter, configurable: true });
  }
  const noop = () => {};
  const stubElement = () => {
    const el = {
      style: new Proxy({}, { get: () => '', set: () => true }),
      classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
      dataset: {},
      children: [],
      appendChild: stubElement, removeChild: noop, remove: noop,
      setAttribute: noop, getAttribute: () => null, removeAttribute: noop,
      addEventListener: noop, removeEventListener: noop,
      getContext: () => null,
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }),
      focus: noop, blur: noop, click: noop, attachShadow: () => stubElement(),
      querySelector: () => null, querySelectorAll: () => [],
      innerHTML: '', textContent: '', value: '', width: 0, height: 0,
    };
    el.style.setProperty = noop;
    return el;
  };
  const win = globalThis;
  const forceDef = (obj, name, value) => {
    try { Object.defineProperty(obj, name, { value, writable: true, configurable: true }); }
    catch (e) { console.log(`    [harness] failed to define global: ${name} (${e.message})`); }
  };
  forceDef(win, 'window', win);
  win.self = win;
  win.global = win;
  win.document = {
    addEventListener: noop, removeEventListener: noop,
    querySelector: () => null, querySelectorAll: () => [],
    getElementById: () => null,
    createElement: (t) => { const el = stubElement(); if (/canvas/i.test(String(t))) { el.getContext = () => null; } return el; },
    createElementNS: () => stubElement(),
    createTextNode: () => stubElement(),
    body: stubElement(), head: stubElement(), documentElement: stubElement(),
    readyState: 'complete', cookie: '',
    hasFocus: () => true, exitFullscreen: noop, getSelection: () => null,
  };
  forceDef(win, 'navigator', {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Node-harness',
    language: 'en', languages: ['en'], platform: 'Linux x86_64',
    hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 0,
    vendor: 'Google Inc.', clipboard: { writeText: async () => {} },
    getGamepads: () => [], storage: { estimate: async () => ({}) },
    mediaDevices: { enumerateDevices: async () => [] },
    userAgentData: { mobile: false, platform: 'Linux' },
    onLine: true, serviceWorker: undefined,
  });
  forceDef(win, 'location', {
    href: 'https://bloxd.io/', origin: 'https://bloxd.io', protocol: 'https:',
    host: 'bloxd.io', hostname: 'bloxd.io', port: '', pathname: '/', search: '', hash: '',
    assign: noop, replace: noop, reload: noop, toString: () => 'https://bloxd.io/',
  });
  const storageStub = () => {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), clear: () => m.clear(), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } };
  };
  forceDef(win, 'localStorage', storageStub());
  forceDef(win, 'sessionStorage', storageStub());
  win.addEventListener = noop; win.removeEventListener = noop;
  win.dispatchEvent = () => true;
  win.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
  win.cancelAnimationFrame = (id) => clearTimeout(id);
  win.matchMedia = () => ({ matches: false, media: '', addListener: noop, removeListener: noop, addEventListener: noop, removeEventListener: noop, onchange: null, dispatchEvent: () => false });
  win.getComputedStyle = () => new Proxy({ getPropertyValue: () => '' }, { get: (t, k) => (k === 'getPropertyValue' ? t[k] : '') });
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.history = { pushState: noop, replaceState: noop, back: noop, forward: noop, go: noop, state: null, length: 1 };
  win.Image = class { set src(_) {} addEventListener() {} };
  win.Audio = class { addEventListener() {} play() { return Promise.resolve(); } };
  win.fetch = () => Promise.reject(new Error('network disabled in harness'));
  win.XMLHttpRequest = class { open() {} send() {} addEventListener() {} setRequestHeader() {} };
  win.WebSocket = class { constructor() { this.readyState = 0; } close() {} send() {} addEventListener() {} };
  win.Worker = class { constructor() {} postMessage() {} addEventListener() {} terminate() {} };
  win.Notification = undefined;
  win.sentryOnLoad = undefined;
  win.onbeforeunload = undefined;
  win.ReactNativeWebView = undefined;
  win.devicePixelRatio = 1;
  win.innerWidth = 1920; win.innerHeight = 1080;
  win.outerWidth = 1920; win.outerHeight = 1080;
  win.screen = { width: 1920, height: 1080, availWidth: 1920, availHeight: 1080, colorDepth: 24, pixelDepth: 24, orientation: { type: 'landscape-primary', angle: 0 } };
  win.visualViewport = { width: 1920, height: 1080, scale: 1, addEventListener: noop, removeEventListener: noop };
  if (!win.crypto) forceDef(win, 'crypto', require('crypto').webcrypto);
  win.alert = noop; win.confirm = () => false; win.prompt = () => null;
  win.open = () => null; win.close = noop;
  win.scrollTo = noop; win.scrollBy = noop; win.focus = noop; win.blur = noop;
  win.postMessage = noop;
  win.QueueMicrotask = queueMicrotask;
  win.DOMException = win.DOMException || class DOMException extends Error {};
  win.TextDecoder = win.TextDecoder || require('util').TextDecoder;
  win.TextEncoder = win.TextEncoder || require('util').TextEncoder;
  win.grecaptcha = { ready: (cb) => cb && cb(), execute: async () => 'stub', render: () => 0, reset: noop, getResponse: () => '' };
  win.onRecaptchaLoaded = noop;
  void addProp; // (declaration kept for compatibility with the old implementation)
}

// ============================================================================
// 3. webpack runtime reproduction + registry discovery (update-resilient)
//   - Module array bounds are detected with a regex (independent of minified names)
//   - The registry is identified by "content" (instances with name+id), not by export key names
// ============================================================================
function objectifyModules(arr) {
  const obj = Object.create(null);
  for (let i = 0; i < arr.length; i++) if (typeof arr[i] === 'function') obj[i] = arr[i];
  return obj;
}

// Detects the webpack module table in both known shapes:
//   1. classic single-bundle ARRAY:  (()=>{var X=[fn,fn,...],Y={};function Z(
//   2. webpack 5 OBJECT module map:  (()=>{var X={1476:(a,b,c)=>{...},...},Y={};function Z(
// Returns { modules } as a plain id -> function object (ids as keys).
function findModuleMapBounds(source) {
  // ---- form 1: module array (old monolithic bundles) ----
  const startRe1 = /\(\(\)=>\{var ([A-Za-z_$][\w$]*)=\[/g;
  let sm1;
  while ((sm1 = startRe1.exec(source))) {
    const arrStart = sm1.index + sm1[0].length - 1; // position of '['
    const endRe1 = /\],([A-Za-z_$][\w$]*)=\{\};function ([A-Za-z_$][\w$]*)\(/g;
    endRe1.lastIndex = arrStart;
    let em1;
    while ((em1 = endRe1.exec(source))) {
      const arrEnd = em1.index + 1; // include the closing ']'
      const arrSrc = source.slice(arrStart, arrEnd);
      try {
        const arr = new Function('return ' + arrSrc)();
        if (Array.isArray(arr) && arr.length > 500) {
          return { modules: objectifyModules(arr), form: 'array' };
        }
      } catch (_) { /* false boundary inside a module body -> try the next one */ }
    }
  }
  // ---- form 2: module object (webpack 5 code-split builds) ----
  const startRe2 = /\(\(\)=>\{var ([A-Za-z_$][\w$]*)=\{(?=(\d+):)/g;
  let sm2;
  while ((sm2 = startRe2.exec(source))) {
    const mapStart = sm2.index + sm2[0].length - 1; // position of '{'
    const firstId = sm2[2];
    const endRe2 = /\},([A-Za-z_$][\w$]*)=/g;
    endRe2.lastIndex = mapStart;
    let em2, tried = 0;
    while ((em2 = endRe2.exec(source))) {
      if (++tried > 20000) break;
      const mapEnd = em2.index + 1; // include the closing '}'
      const mapSrc = source.slice(mapStart, mapEnd);
      try {
        const map = new Function('return (' + mapSrc + ')')();
        const keys = Object.keys(map);
        if (keys.length > 100 && keys.every((k) => typeof map[k] === 'function') && map[firstId] !== undefined) {
          return { modules: map, form: 'object' };
        }
      } catch (_) { /* not the real boundary -> try the next candidate */ }
    }
  }
  return null;
}

// Detects the webpack 5 async-chunk URL builder in the main bundle:
//   .u=<id>=>"static/js/<prefix>."+({0:"name",...}[<id>]||<id>)+"."+{<id>:"hash",...}[<id>]+".chunk.js"
// Returns { urlPrefix, names, hashes } or null when the build has no async JS chunks.
function findChunkMap(source) {
  // 2026-11 (a): bloxd.io grew past ~260 async chunks, so the .u= arrow function got longer
  // than the old fixed 4000-char window and the regex stopped matching (no chunks were
  // downloaded -> "Block registry not found"). Slice to the function's ".chunk.js"
  // terminator instead of a fixed window, with a generous fallback.
  // 2026-11 (b): minified app code can contain unrelated ".u=" occurrences (e.g. ".u===X"
  // comparisons) BEFORE the real webpack chunk-URL builder, so source.search(/\.u=/) hit the
  // wrong one and the regex never matched. Try EVERY ".u=" occurrence and accept the first
  // one that parses as the URL-builder shape.
  let iu = -1;
  while ((iu = source.indexOf('.u=', iu + 1)) !== -1) {
    let end = source.indexOf('.chunk.js"', iu);
    if (end < 0 || end - iu > 100000) end = iu + 100000;
    const seg = source.slice(iu, Math.min(end + 12, source.length));
    const m = seg.match(/^\.u=\(?[A-Za-z_$][\w$]*\)?=>("([^"]*)")\+\(?(\{[^{}]*\})\[([A-Za-z_$][\w$]*)\]\|\|([A-Za-z_$][\w$]*)\)\+"\."\+(\{[^{}]*\})\[([A-Za-z_$][\w$]*)\]\+"\.chunk\.js"/);
    if (!m) continue;
    let names, hashes;
    try {
      names = new Function('return (' + m[3] + ')')();
      hashes = new Function('return (' + m[6] + ')')();
    } catch (_) { continue; }
    if (!hashes || typeof hashes !== 'object' || Object.keys(hashes).length === 0) continue;
    return { urlPrefix: m[2], names, hashes };
  }
  return null;
}

const CHUNK_DIR = path.join(CACHE, 'chunks');

function chunkFileName(chunkMap, id) {
  const hash = chunkMap.hashes[id];
  const label = chunkMap.names[id] !== undefined ? chunkMap.names[id] : String(id);
  return `${label}.${hash}.chunk.mjs`;
}

// Paths of the async chunk files that are already present in the cache
function existingChunkFiles(chunkMap) {
  const out = [];
  for (const id of Object.keys(chunkMap.hashes)) {
    const f = path.join(CHUNK_DIR, chunkFileName(chunkMap, id));
    if (fs.existsSync(f)) out.push(f);
  }
  return out;
}

// Download all async JS chunks declared by the main bundle (cached files are reused).
// Failures are non-fatal: the registries live in the main bundle; chunks only add coverage.
async function downloadChunkFiles(chunkMap) {
  fs.mkdirSync(CHUNK_DIR, { recursive: true });
  // drop files from older bundles
  const expected = new Set(Object.keys(chunkMap.hashes).map((id) => chunkFileName(chunkMap, id)));
  for (const f of fs.readdirSync(CHUNK_DIR)) {
    if (!expected.has(f)) { try { fs.rmSync(path.join(CHUNK_DIR, f), { force: true }); } catch (_) {} }
  }
  const ids = Object.keys(chunkMap.hashes).map(Number).sort((a, b) => a - b);
  const files = [];
  let downloaded = 0, missing = 0, failed = 0;
  const queue = ids.slice();
  async function worker() {
    while (queue.length) {
      const id = queue.shift();
      const fname = chunkFileName(chunkMap, id);
      const dest = path.join(CHUNK_DIR, fname);
      if (fs.existsSync(dest)) { files.push(dest); continue; }
      const label = fname.replace(/\.chunk\.mjs$/, '');
      const url = `${ORIGIN}/${chunkMap.urlPrefix}${label}.chunk.js`;
      let buf = null;
      for (let attempt = 0; attempt < 2 && !buf; attempt++) {
        try {
          const res = await fetch(url, { headers: HEADERS, redirect: 'follow' });
          if (res.status === 404) break; // not published -> not an error
          if (!res.ok) throw new Error('HTTP ' + res.status);
          buf = Buffer.from(await res.arrayBuffer());
        } catch (e) {
          if (attempt === 1) { failed++; logSub(`Warning: chunk ${label} download failed (${e.message})`); }
          else await new Promise((r) => setTimeout(r, 500));
        }
      }
      if (buf) { fs.writeFileSync(dest, buf); downloaded++; files.push(dest); }
      else missing++;
    }
  }
  await Promise.all(Array.from({ length: 6 }, () => worker()));
  logSub(`Async chunks: ${files.length} available / ${downloaded} downloaded / ${missing} not published / ${failed} failed`);
  return files;
}

// ============================================================================
// 1b. Texture extraction (block atlas sheets + item sprite URLs -> textures/)
// ============================================================================
// The game ships block textures as base64 PNG "atlas sheets" (one 8-px-wide column of
// 8x8 tiles, 256 tiles per sheet; sheet = floor(atlasIdx / 256), tile = atlasIdx % 256)
// and item textures as static/media/<name>.<hash>.png files declared in a require.context
// sprite chunk. We crop each block's tile into its own PNG and copy item sprites, so
// CHANGES.md can show ![name](textures/XXXXX_Name.png) thumbnails.
const zlib = require('zlib');

// Minimal PNG codec (8-bit RGBA, non-interlaced only; enough for atlas sheets and sprites).
function pngDecode(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8, w = 0, h = 0, bitDepth = 0, colorType = 0, interlace = 0, idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.slice(off + 4, off + 8).toString('ascii');
    const data = buf.slice(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2) || interlace !== 0) throw new Error(`unsupported PNG (depth=${bitDepth} color=${colorType} interlace=${interlace})`);
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = x >= bpp && prev ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) { // Paeth
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      }
      cur[x] = v;
    }
  }
  return { width: w, height: h, bpp, pixels: out };
}

const PNG_CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function pngChunk(type, data) {
  const b = Buffer.alloc(8 + data.length + 4);
  b.writeUInt32BE(data.length, 0);
  b.write(type, 4, 'ascii');
  data.copy(b, 8);
  let c = -1;
  for (const byte of Buffer.concat([Buffer.from(type, 'ascii'), data])) c = PNG_CRC[(c ^ byte) & 0xff] ^ (c >>> 8);
  b.writeUInt32BE((c ^ -1) >>> 0, 8 + data.length); // final XOR + unsigned, per PNG spec
  return b;
}
function pngEncode(width, height, bpp, pixels) {
  const stride = width * bpp;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none (tiles are tiny; size is irrelevant here)
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = bpp === 4 ? 6 : 2; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Extract the atlas sheets (data URIs) and the item sprite URL map from the chunk sources.
// Returns { sheets, width, perAtlas, itemUrls, inlineSprites, glbUrls, mobAtlas } or null.
//
// Update-resilience: the game's bundler rotates its minified 1-3 character identifiers on
// every release (one build ships WW/RW/MW, the next my/yy/lm) — exactly what broke texture
// extraction before. No pattern below may depend on concrete minified names: everything
// anchors on stable string literals (blockAtlasUrls, static/media/, data:image/png) and
// captures the minified identifiers with backreferences instead. Several chunks carry
// look-alike tables (HUD icons, capes, wasm-client icons, player models), so candidate
// tables are collected from every chunk and the largest one wins — readdir order is
// arbitrary and must not decide which table we use.
function findTextureSources(chunkSrcs) {
  let sheets = null, width = 8, perAtlas = 256;
  let itemUrls = null, inlineSprites = null, glbUrls = null, mobAtlas = null;
  // module id -> static/media URL, e.g. `49320:(my,yy,lm)=>{my.exports=lm.p+"static/media/67.<hash>.png"}`.
  // The module var (arg 1) and the require fn carrying `.p` (always the LAST arg) are
  // backreferenced, so this matches any minifier naming as well as the legacy (WW,RW,MW) shape.
  const URL_MODULE_RE = /(?<!\d)(\d+):\((\w+),(?:\w+,)*(\w+)\)=>\{\2\.exports=\3\.p\+"([^"]+)"\}/g;
  // {name:"allium",url:()=>lm(47937)} — require fn name is minified, match it structurally
  const NAMED_URL_RE = /\{name:"([^"]+)",url:\(\)=>\w+\((\d+)\)\}/g;
  // 34447:my=>{my.exports="data:image/png;base64,..."} (any minified arg name)
  const INLINE_PNG_RE = /(?<!\d)(\d+):\w+=>\{\w+\.exports="data:image\/png;base64,([A-Za-z0-9+/=]+)"\}/g;
  const spriteCandidates = []; // require.context './name.png' -> static/media URL tables
  const glbCandidates = []; // { glb, mob, size } model catalogues
  for (const src of chunkSrcs) {
    // --- block atlas chunk: blockAtlasUrls:()=>Pm with Pm=[lm(32992),...] data:image/png modules ---
    if (!sheets && src.includes('blockAtlasUrls')) {
      // the export getter names the array variable; the array names the require fn and module ids
      const getter = src.match(/blockAtlasUrls:\(\)=>(\w+)/);
      const arr = getter
        ? src.match(new RegExp(getter[1] + '=\\[(\\w+)\\((\\d+)\\)((?:,\\1\\(\\d+\\))*)\\]'))
        : src.match(/\[(\w+)\((\d+)\)((?:,\1\(\d+\))*)\]/); // legacy inlined shape: [MW(32679),...]
      if (arr) {
        // matchAll() returns a plain iterator (no .map until Node 22 iterator helpers),
        // so materialize it with a spread first — this must keep working on Node 18/20
        const ids = [arr[2], ...[...(arr[3] || '').matchAll(/(\d+)/g)].map((x) => x[0])];
        const bufs = [];
        let ok = true;
        for (const id of ids) {
          // any arg count, any names: 32992:my=>{my.exports="data:image/png;base64,..."}
          const dm = src.match(new RegExp('(?<!\\d)' + id + ':(?:\\(\\w+(?:,\\w+)*\\)|\\w+)=>\\{(\\w+)\\.exports=\\"data:image/png;base64,([A-Za-z0-9+/=]+)\\"\\}'));
          if (!dm) { ok = false; break; }
          bufs.push(Buffer.from(dm[2], 'base64'));
        }
        if (ok && bufs.length) {
          sheets = bufs;
          // const pm=8,Im=[256,...] (tile width + images per atlas sheet)
          const wM = src.match(/(?:const|let|var) (\w+)=(\d+),(\w+)=\[([\d,]+)\]/);
          if (wM) { width = Number(wM[2]); perAtlas = Number(wM[4].split(',')[0]); }
        }
      }
    }
    // --- require.context sprite tables: './name.png' -> id -> static/media URL ---
    {
      const urlById = new Map();
      for (const m of src.matchAll(URL_MODULE_RE)) urlById.set(m[1], m[4]);
      if (urlById.size > 100 && src.includes('static/media/')) {
        const urls = {};
        for (const m of src.matchAll(/"\.\/([^"]+)\.png":(\d+)/g)) {
          const u = urlById.get(m[2]);
          if (u) urls[m[1]] = u;
        }
        if (Object.keys(urls).length > 100) spriteCandidates.push(urls);
      }
    }
    // --- sprite chunks with INLINE base64 PNGs (id:X=>{X.exports="data:image/png;base64,..."}) ---
    {
      if (src.includes('data:image/png;base64,')) {
        const dataById = new Map();
        for (const m of src.matchAll(INLINE_PNG_RE)) dataById.set(m[1], m[2]);
        // chunk-wide pair scan: the refs live in one ctx object per module, so a
        // single-ctx regex would only ever see the first ~100 entries
        const found = {};
        for (const m of src.matchAll(/"\.\/([^"]+)\.png":(\d+)(?=[,}])/g)) {
          const b64 = dataById.get(m[2]);
          if (b64 && !found[m[1]]) found[m[1]] = 'data:image/png;base64,' + b64;
        }
        // merge every qualifying chunk instead of keeping an arbitrary first match
        if (Object.keys(found).length > 100) {
          inlineSprites ??= {};
          for (const [k, v] of Object.entries(found)) inlineSprites[k] ??= v;
        }
      }
    }
    // --- model catalogue chunk: './name.glb'/'./Mob/Mob_Atlas.png' -> static/media URL ---
    {
      const urlById = new Map();
      for (const m of src.matchAll(URL_MODULE_RE)) urlById.set(m[1], m[4]);
      if (urlById.size > 100) {
        // chunk-wide pair scan: the catalogue spreads its refs over one ctx object per
        // module, so a single-ctx regex would only ever see the first ~100 entries
        const glb = {}, mob = {};
        for (const m of src.matchAll(/"\.\/([^"]+?)\.glb":(\d+)(?=[,}])/g)) {
          const u = urlById.get(m[2]);
          if (!u) continue;
          // './Armour Collector/Armour Collector_Model.glb' -> also key by the plain name
          // entries use in blockModel ('Armour Collector'), not just the full path
          const stem = m[1].split('/').pop();
          const base = stem.replace(/_(?:Model|Reconstructed)$/, '');
          if (!glb[base]) glb[base] = u;
          if (!glb[m[1]]) glb[m[1]] = u;
        }
        for (const m of src.matchAll(/"\.\/([^"/"]+)\/[^"]+?_Atlas\.png":(\d+)(?=[,}])/g)) {
          const u = urlById.get(m[2]);
          if (u && !mob[m[1]]) mob[m[1]] = u;
        }
        const size = Object.keys(glb).length + Object.keys(mob).length;
        if (size > 20) glbCandidates.push({ glb, mob, size });
        // the catalogue also exports named texture urls ({name:"x",url:()=>require(id)});
        // these are real block textures (cross-model plants...), keep them for lookups
        for (const m of src.matchAll(NAMED_URL_RE)) {
          const u = urlById.get(m[2]);
          if (u) (itemUrls ??= {})[m[1]] ??= u;
        }
      }
    }
  }
  // Largest sprite table wins: the real item sprite table is by far the biggest, the
  // smaller look-alikes are HUD icons / capes / wasm-client icons.
  let bestSprites = null;
  for (const urls of spriteCandidates) {
    if (!bestSprites || Object.keys(urls).length > Object.keys(bestSprites).length) bestSprites = urls;
  }
  if (bestSprites) {
    itemUrls ??= {};
    for (const [k, v] of Object.entries(bestSprites)) itemUrls[k] ??= v;
  }
  let bestGlb = null;
  for (const c of glbCandidates) if (!bestGlb || c.size > bestGlb.size) bestGlb = c;
  if (bestGlb) { glbUrls = bestGlb.glb; mobAtlas = bestGlb.mob; }
  if (!sheets && !itemUrls && !inlineSprites && !glbUrls) return null;
  return { sheets, width, perAtlas, itemUrls, inlineSprites, glbUrls, mobAtlas };
}

// Crop the 8x8 tile for atlasIdx out of the decoded sheets and return an (optionally scaled) PNG buffer.
function blockTilePng(sheetsDecoded, width, perAtlas, atlasIdx, scale = 2) {
  const sheet = Math.floor(atlasIdx / perAtlas);
  const tile = atlasIdx % perAtlas;
  const dec = sheetsDecoded[sheet];
  if (!dec) return null;
  const cols = Math.max(1, Math.floor(dec.width / width)); // tiles per row (1 for the 8px-wide strips)
  const tx = (tile % cols) * width;
  const ty = Math.floor(tile / cols) * width;
  if (ty + width > dec.height) return null;
  const out = Buffer.alloc(width * width * scale * scale * dec.bpp);
  for (let y = 0; y < width * scale; y++) {
    for (let x = 0; x < width * scale; x++) {
      const sy = ty + Math.floor(y / scale), sx = tx + Math.floor(x / scale);
      for (let c = 0; c < dec.bpp; c++) {
        out[(y * width * scale + x) * dec.bpp + c] = dec.pixels[(sy * dec.width + sx) * dec.bpp + c];
      }
    }
  }
  return pngEncode(width * scale, width * scale, dec.bpp, out);
}

// Write textures/XXXXX_Name.png for every entry we can render.
// Blocks use the atlas sheets (first texture of arrays/animations). Blocks without an atlas
// index (cross-model plants, rotatable machines, doors...) and items use the item sprite
// chunk: textureInfo first, then itemTexture — the name the game itself shows in inventory
// UIs. Every entry gets its own PNG even when several share one sprite (e.g. recolored
// armour sets: 'Wood Helmet' .. 'Yellow Wood Helmet' all use wood_helmet.png).
// Update-resilience: when this build's sources cannot be parsed (the bundler rotated its
// minified identifiers again) or an entry simply has no renderable source, the PNG a
// previous update committed for the SAME ENTRY NAME is reused — names and their textures
// are stable across game updates, only the numeric ID prefixes rotate.
// Returns Map<name, filename> for CHANGES.md image embedding, or null when nothing rendered.
async function writeTextures(staging, chunkSrcs, blockInstances, items, prevTexDir) {
  const texDir = path.join(staging, 'textures');
  fs.mkdirSync(texDir, { recursive: true });

  // name -> texture file name, e.g. 'Dirt' -> '00002_Dirt.png'
  const texIdx = new Map();
  const texName = (inst) => `${String(inst.id).padStart(5, '0')}_${sanitizeFilename(inst.name)}.png`;

  // Previously committed textures keyed by name suffix: 'Dirt.png' -> '00002_Dirt.png'
  const prevTexByName = new Map();
  if (prevTexDir && fs.existsSync(prevTexDir)) {
    for (const f of fs.readdirSync(prevTexDir)) {
      if (!f.endsWith('.png')) continue;
      const sfx = f.replace(/^\d+_/, '');
      if (sfx && sfx !== f && !prevTexByName.has(sfx)) prevTexByName.set(sfx, f);
    }
  }

  // src is null when no texture sources could be parsed; the fallback chain below (plus
  // the name reuse above) still fills textures/ from the previous set in that case.
  const src = (chunkSrcs && chunkSrcs.length) ? findTextureSources(chunkSrcs) : null;
  if (!src) logSub('No atlas / sprite chunks found; falling back to the previous textures/ set');

  let blocksDone = 0;
  if (src && src.sheets) {
    const sheetsDecoded = src.sheets.map((b) => { try { return pngDecode(b); } catch (_) { return null; } });
    if (sheetsDecoded.some(Boolean)) {
      for (const inst of blockInstances) {
        let idx = inst.atlasIdx;
        if (Array.isArray(idx)) idx = idx[0]; // per-face / animation: use the first texture
        if (typeof idx !== 'number' || !Number.isFinite(idx)) continue;
        const png = blockTilePng(sheetsDecoded, src.width, src.perAtlas, Math.floor(idx));
        if (!png) continue;
        const fname = texName(inst);
        fs.writeFileSync(path.join(texDir, fname), png);
        if (!texIdx.has(inst.name)) texIdx.set(inst.name, fname);
        blocksDone++;
      }
    }
  }

  // Sprite-based rendering: one job per (entry, sprite) pair, so shared sprites are
  // downloaded once per entry file name rather than once per distinct texture name.
  // Sources per sprite name: static/media URL map, then the inline base64 PNG map.
  const byUrl = new Map();
  let itemsDone = 0;
  if (src) {
    const spriteJobs = [];
    const queueSprite = (inst, sprite) => {
      const url = src.itemUrls && src.itemUrls[sprite];
      const inline = src.inlineSprites && src.inlineSprites[sprite];
      if (!url && !inline) return false;
      spriteJobs.push({ inst, url, inline });
      return true;
    };
    // items: textureInfo is a sprite name like 'stone_pickaxe'
    for (const it of items) {
      if (typeof it.textureInfo === 'string' && queueSprite(it, it.textureInfo)) continue;
      if (typeof it.itemTexture === 'string') queueSprite(it, it.itemTexture);
    }
    // blocks without a usable atlas tile: textureInfo (cross-model plants) then itemTexture
    for (const inst of blockInstances) {
      const idx = Array.isArray(inst.atlasIdx) ? inst.atlasIdx[0] : inst.atlasIdx;
      if (typeof idx === 'number' && Number.isFinite(idx)) continue; // already atlas-rendered
      if (typeof inst.textureInfo === 'string' && queueSprite(inst, inst.textureInfo)) continue;
      if (typeof inst.itemTexture === 'string') queueSprite(inst, inst.itemTexture);
    }

    // Shared URLs are fetched once and written to every referencing entry's file.
    for (const j of spriteJobs) {
      const key = j.inline ? 'inline:' + j.inline.slice(-48) : 'url:' + j.url;
      if (!byUrl.has(key)) byUrl.set(key, { url: j.url, inline: j.inline, insts: [] });
      byUrl.get(key).insts.push(j.inst);
    }
    const jobs = [...byUrl.entries()].map(async ([, { url, inline, insts }]) => {
      if (inline) {
        // embedded data URI: no network needed
        const buf = Buffer.from(inline.slice('data:image/png;base64,'.length), 'base64');
        for (const inst of insts) {
          const fname = texName(inst);
          fs.writeFileSync(path.join(texDir, fname), buf);
          if (!texIdx.has(inst.name)) texIdx.set(inst.name, fname);
          itemsDone++;
        }
        return true;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await rawFetch(`${ORIGIN}/${url}`, { headers: HEADERS, redirect: 'follow' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const buf = Buffer.from(await res.arrayBuffer());
          for (const inst of insts) {
            const fname = texName(inst);
            fs.writeFileSync(path.join(texDir, fname), buf);
            if (!texIdx.has(inst.name)) texIdx.set(inst.name, fname);
            itemsDone++;
          }
          return true;
        } catch (e) {
          if (attempt === 1) return false;
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      return false;
    });
    await Promise.all(jobs);
  }

  // ---------- fallback chain for entries still without a PNG ----------
  const doneSet = new Set(fs.existsSync(texDir) ? fs.readdirSync(texDir) : []);
  const markDone = (fname) => doneSet.add(fname);
  const glbNorm = new Map();
  if (src && src.glbUrls) for (const [k, v] of Object.entries(src.glbUrls)) glbNorm.set(k.toLowerCase().replace(/\s+/g, '_'), v);

  // Extract the first embedded PNG from a GLB buffer (binary glTF: json chunk + bin chunk).
  function glbFirstPng(buf) {
    if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) return null;
    let jsonLen;
    try { jsonLen = buf.readUInt32LE(12); } catch (_) { return null; }
    let json;
    try { json = JSON.parse(buf.slice(20, 20 + jsonLen).toString('utf8')); } catch (_) { return null; }
    if (!json.images || !json.images.length || !json.bufferViews) return null;
    const binHeader = 20 + jsonLen;
    const binLen = buf.readUInt32LE(binHeader);
    const bin = buf.slice(binHeader + 8, binHeader + 8 + binLen);
    for (const img of json.images) {
      if (img.mimeType !== 'image/png') continue;
      const bv = json.bufferViews[img.bufferView];
      if (!bv) continue;
      const png = bin.slice(bv.byteOffset || 0, (bv.byteOffset || 0) + (bv.byteLength || bin.length));
      if (png.length > 8 && png.readUInt32BE(0) === 0x89504e47) return png;
    }
    return null;
  }

  // 16x16 solid RGBA swatch (for GLB models whose material is a plain baseColorFactor,
  // and for color-only blocks like Water whose textureInfo IS an [r,g,b,a] array).
  function solidSwatchPng(r, g, b, a) {
    const W = 16, raw = Buffer.alloc((W * 4 + 1) * W);
    for (let y = 0; y < W; y++) {
      raw[y * (W * 4 + 1)] = 0;
      for (let x = 0; x < W * 4; x += 4) {
        const o = y * (W * 4 + 1) + 1 + x;
        raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
      }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(W, 4); ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', zlib.deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
  }

  const byId = new Map(blockInstances.map((b) => [b.id, b]));
  const byName = new Map(blockInstances.map((b) => [b.name, b]));
  let extra = 0, reused = 0;
  const addPng = (inst, png) => {
    const fname = texName(inst);
    fs.writeFileSync(path.join(texDir, fname), png);
    markDone(fname);
    if (!texIdx.has(inst.name)) texIdx.set(inst.name, fname);
    extra++;
  };

  for (const inst of [...blockInstances, ...items]) {
    if (doneSet.has(texName(inst))) continue;

    // (a) meta variants inherit the root entry's PNG (doors, trapdoors, rot variants)
    const rootId = inst.meta && inst.meta.rootId;
    const root = rootId != null ? byId.get(rootId) : null;
    if (root && root.id !== inst.id && doneSet.has(texName(root))) {
      fs.copyFileSync(path.join(texDir, texName(root)), path.join(texDir, texName(inst)));
      markDone(texName(inst));
      if (!texIdx.has(inst.name)) texIdx.set(inst.name, texName(inst));
      extra++;
      continue;
    }

    // (b) blocks whose drops-item has a texture reuse that icon (machines dropping their item)
    if (inst.kind === undefined || inst.kind === 'block') {
      const drop = inst.drops && byName.get(inst.drops);
      if (drop && drop.id !== inst.id && doneSet.has(texName(drop))) {
        fs.copyFileSync(path.join(texDir, texName(drop)), path.join(texDir, texName(inst)));
        markDone(texName(inst));
        if (!texIdx.has(inst.name)) texIdx.set(inst.name, texName(inst));
        extra++;
        continue;
      }
    }

    // (c) color-only blocks: textureInfo = [r, g, b, a] (0..1), e.g. Water
    if (Array.isArray(inst.textureInfo) && inst.textureInfo.length >= 3
        && inst.textureInfo.every((v) => typeof v === 'number')) {
      const [r, g, b, a] = inst.textureInfo;
      addPng(inst, solidSwatchPng(Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), Math.round((a ?? 1) * 255)));
      continue;
    }

    // (d) GLB models: embedded texture, else a baseColorFactor swatch
    if (src && typeof inst.blockModel === 'string' && src.glbUrls) {
      const url = glbNorm.get(inst.blockModel.toLowerCase().replace(/\s+/g, '_'));
      if (!url) continue;
      try {
        const res = await rawFetch(`${ORIGIN}/${url}`, { headers: HEADERS, redirect: 'follow' });
        if (!res.ok) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        const png = glbFirstPng(buf);
        if (png) { addPng(inst, png); continue; }
        // untextured model: render its material's base color as a swatch
        const jsonLen = buf.readUInt32LE(12);
        const json = JSON.parse(buf.slice(20, 20 + jsonLen).toString('utf8'));
        const mat = (json.materials || []).find((m) => m.pbrMetallicRoughness && m.pbrMetallicRoughness.baseColorFactor);
        const c = mat ? mat.pbrMetallicRoughness.baseColorFactor : [0.5, 0.5, 0.5, 1];
        addPng(inst, solidSwatchPng(Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255), Math.round((c[3] ?? 1) * 255)));
      } catch (_) { /* network/parse failure: leave untextured */ }
    }

    // (e) reuse the PNG a previous update committed for the same entry name: numeric IDs
    //     rotate between builds but names and their textures stay stable, so the old file
    //     is the correct image whenever this build has no fresh render for the entry.
    const prevPng = prevTexByName.get(sanitizeFilename(inst.name) + '.png');
    if (prevPng) {
      fs.copyFileSync(path.join(prevTexDir, prevPng), path.join(texDir, texName(inst)));
      markDone(texName(inst));
      if (!texIdx.has(inst.name)) texIdx.set(inst.name, texName(inst));
      reused++;
    }
  }

  logSub(`Textures: ${blocksDone} blocks (atlas tiles) + ${itemsDone} sprites written (${byUrl.size} sources) + ${extra} via fallbacks (root/drops/GLB/swatch) + ${reused} reused from the previous set`);
  return texIdx.size ? texIdx : null;
}

// Build the id -> module-function table from the main bundle + all cached async chunks.
async function loadModuleTable(mainPath, chunkFiles) {
  const mainSrc = fs.readFileSync(mainPath, 'utf8');
  const bounds = findModuleMapBounds(mainSrc);
  if (!bounds) throw new Error('webpack module map not found (bundle structure may have changed)');
  const modules = bounds.modules;
  let fromChunks = 0, broken = 0;
  const chunkSrcs = []; // chunk texts are searched for the i18n / hardcoded-ID tables
  for (const f of chunkFiles) {
    try {
      const mod = await import(pathToFileURL(f).href);
      if (mod && mod.modules && typeof mod.modules === 'object') {
        for (const [id, fn] of Object.entries(mod.modules)) {
          if (typeof fn === 'function' && modules[id] === undefined) { modules[id] = fn; fromChunks++; }
        }
        try { chunkSrcs.push(fs.readFileSync(f, 'utf8')); } catch (_) {}
      }
    } catch (e) {
      broken++;
      logSub(`Warning: could not import chunk ${path.basename(f)} (${String(e.message).split('\n')[0]})`);
    }
  }
  logSub(`Module table: ${Object.keys(modules).length} modules` + (chunkFiles.length ? ` (main bundle + ${fromChunks} from ${chunkFiles.length - broken} chunks)` : ' (single bundle)'));
  return { modules, mainSrc, chunkSrcs };
}

function createExtractor(mainSrc, modules, chunkSrcs = []) {
  installBrowserStubs();

  if (!modules || Object.keys(modules).length === 0) throw new Error('webpack module map not found (bundle structure may have changed)');
  const cache = Object.create(null);

  // ---------- webpack require (faithfully reproduces the bundle runtime) ----------
  function Oj(id) {
    const cached = cache[id];
    if (cached !== undefined) return cached.exports;
    const mod = (cache[id] = { id, loaded: false, exports: {} });
    const fn = modules[id];
    if (typeof fn !== 'function') throw new Error('module ' + id + ' not in module table (hole/lazy chunk)');
    fn.call(mod.exports, mod, mod.exports, Oj);
    mod.loaded = true;
    return mod.exports;
  }
  Oj.m = modules;
  Oj.n = (md) => { const g = md && md.__esModule ? () => md.default : () => md; Oj.d(g, { a: g }); return g; };
  (() => { let protoChain, getProto = Object.getPrototypeOf ? (o) => Object.getPrototypeOf(o) : (o) => o.__proto__;
    Oj.t = function (value, mode) {
      if (1 & mode && (value = this(value)), 8 & mode) return value;
      if ('object' === typeof value && value) { if (4 & mode && value.__esModule) return value; if (16 & mode && 'function' === typeof value.then) return value; }
      const ns = Object.create(null); Oj.r(ns);
      const def = {}; protoChain = protoChain || [null, getProto({}), getProto([]), getProto(getProto)];
      for (let cur = 2 & mode && value; 'object' == typeof cur && !~protoChain.indexOf(cur); cur = getProto(cur))
        Object.getOwnPropertyNames(cur).forEach((k) => { def[k] = () => value[k]; });
      def.default = () => value; Oj.d(ns, def); return ns;
    }; })();
  Oj.d = (obj, def) => { for (const k in def) Oj.o(def, k) && !Oj.o(obj, k) && Object.defineProperty(obj, k, { enumerable: true, get: def[k] }); };
  Oj.f = {};
  Oj.e = (chunkId) => { console.log(`    [harness] stubbing chunk request: ${chunkId}`); return Promise.resolve(); };
  Oj.o = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  Oj.r = (o) => { Object.defineProperty(o, Symbol.toStringTag, { value: 'Module' }); Object.defineProperty(o, '__esModule', { value: !0 }); };
  Oj.nmd = (m) => (m.paths = [], m.children || (m.children = []), m);
  Oj.p = '/';
  Oj.u = () => { throw new Error('css chunk'); };
  Oj.miniCssF = () => 'x.css';
  Oj.h = () => {};

  // ---------- Module / registry discovery ----------
  function findModulesBySource(needle) {
    const out = [];
    for (const id of Object.keys(modules)) {
      const fn = modules[id];
      if (typeof fn === 'function' && fn.toString().includes(needle)) out.push(id);
    }
    return out;
  }

  // A registry is an object indexable by both name keys (values have id:number) and numeric ID keys (values have name:string)
  // NOTE: keys may be ordered as "all numeric IDs -> all names", so scan every key instead of sampling the head
  function looksLikeRegistry(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    let named = 0, numeric = 0;
    for (const k of Object.keys(v)) {
      const inst = v[k];
      if (!inst || typeof inst !== 'object') return false;
      if (/^\d+$/.test(k)) { numeric++; if (typeof inst.name !== 'string') return false; }
      else { named++; if (typeof inst.id !== 'number') return false; }
    }
    return named >= 20 && numeric >= 20;
  }
  function findRegistryExports(exp) {
    const found = [];
    for (const k of Object.keys(exp)) {
      try { if (looksLikeRegistry(exp[k])) found.push({ key: k, obj: exp[k] }); } catch (_) {}
    }
    return found;
  }
  function registryMaxId(reg) {
    let m = 0;
    for (const k of Object.keys(reg)) if (/^\d+$/.test(k) && +k > m) m = +k;
    return m;
  }
  function registryMinId(reg) {
    let m = Infinity;
    for (const k of Object.keys(reg)) if (/^\d+$/.test(k) && +k < m) m = +k;
    return m;
  }

  // Block module: identify it by a data string ("Unloaded" is always the first block)
  function loadBlockRegistry() {
    const needles = ['Unloaded:{ttb:100', 'Unloaded:{ttb', 'Unloaded:{'];
    const tried = new Set();
    for (const needle of needles) {
      for (const id of findModulesBySource(needle)) {
        if (tried.has(id)) continue;
        tried.add(id);
        try {
          const exp = Oj(id);
          const cands = findRegistryExports(exp);
          const pick =
            cands.find((c) => c.obj['Unloaded'] !== undefined) ||
            (looksLikeRegistry(exp.j) ? { key: 'j', obj: exp.j } : null) ||
            cands.find((c) => registryMaxId(c.obj) > 1000) || null;
          if (pick) return { id, exports: exp, registry: pick.obj };
        } catch (_) { /* different module or require failed -> continue */ }
      }
    }
    throw new Error('Block registry not found (candidate modules exhausted)');
  }

  // Item module: items occupy the ID space after all block IDs.
  // A module can contain multiple registry-like exports (item-only + unified), so
  // the one with the largest minimum numeric ID is treated as the item registry.
  // 2026-12 (6mv4m): the item-only registry disappeared; only the unified
  // block+item registry remains (ids 1..10408, blocks 1..8836). In that case the
  // item registry is derived as the id > blockMaxId slice of the unified one,
  // after verifying the block range agrees with the block registry.
  function loadItemRegistries(blockMaxId, blockModuleId, blockRegistry) {
    const needles = ['AK-47', 'AWP', 'woodPickaxe', 'Grenade', 'stonePickaxe', 'Crossbow'];
    const tried = new Set();
    for (const needle of needles) {
      for (const id of findModulesBySource(needle)) {
        if (tried.has(id)) continue;
        tried.add(id);
        if (id === blockModuleId) continue;
        try {
          const exp = Oj(id);
          let cands = findRegistryExports(exp);
          if (!cands.length && looksLikeRegistry(exp.y)) cands = [{ key: 'y', obj: exp.y }];
          if (!cands.length) continue;
          const sorted = cands.slice().sort((a, b) => registryMinId(b.obj) - registryMinId(a.obj));
          const itemReg = sorted[0].obj;
          if (registryMinId(itemReg) > blockMaxId) {
            const unifiedCand = sorted.slice(1).find((c) => registryMaxId(c.obj) >= blockMaxId) || null;
            return { id, exports: exp, itemRegistry: itemReg, unified: unifiedCand ? unifiedCand.obj : null };
          }
          // Unified-only shape: one registry spanning blocks and items. Accept it
          // only if it extends past the block range and its block-range entries
          // agree with the block registry (sampled at both ends and the middle),
          // so a stray registry-like export cannot be mistaken for it.
          for (const cand of sorted) {
            const reg = cand.obj;
            if (registryMaxId(reg) <= blockMaxId) continue;
            if (blockRegistry) {
              const probes = [1, Math.floor(blockMaxId / 2), blockMaxId];
              const agree = probes.every((pid) => reg[pid] && blockRegistry[pid] && reg[pid].name === blockRegistry[pid].name);
              if (!agree) continue;
            } else if (!reg.Unloaded || reg.Unloaded.id !== 1) continue;
            const itemSlice = {};
            for (const k of Object.keys(reg)) {
              const inst = reg[k];
              if (inst && typeof inst === 'object' && typeof inst.id === 'number' && inst.id > blockMaxId) itemSlice[k] = inst;
            }
            if (!looksLikeRegistry(itemSlice)) continue;
            return { id, exports: exp, itemRegistry: itemSlice, unified: reg };
          }
        } catch (_) { /* continue */ }
      }
    }
    throw new Error('Item registry not found (candidate modules exhausted)');
  }

  // Compare against the hardcoded ID table in the bundle (e.g. Mj={...}). Informational only in case it disappears in the future.
  // 2026-11: the table moved out of the main bundle into an async chunk -> search every source.
  function validateAgainstHardcodedMap(nameToId) {
    let mjCount = 0, mjMatch = 0;
    const mjMismatch = [];
    // the ID may drift between builds -> anchor on the name in table form ("name":<number>) and read the expected value from the table itself
    for (const src of [mainSrc, ...chunkSrcs]) {
      const tableHit = src.match(/"Patterned Yellow Glass":(\d+)/);
      if (!tableHit) continue;
      const mi = tableHit.index;
      const open = src.lastIndexOf('{', mi);
      if (!src.slice(open + 1, open + 1 + 40).startsWith('"Patterned Yellow Glass"')) continue; // wrong occurrence -> try other sources
      let depth = 0, inStr = null, mEnd = -1;
      for (let i = open; i < src.length; i++) {
        const c = src[i];
        if (inStr) { if (c === '\\') i++; else if (c === inStr) inStr = null; continue; }
        if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) { mEnd = i; break; } }
      }
      if (mEnd < 0) continue;
      try {
        const Mj = new Function('return ' + src.slice(open, mEnd + 1))();
        for (const [name, idv] of Object.entries(Mj)) {
          mjCount++;
          const base = name.split('|')[0];
          const ourId = nameToId[name] !== undefined ? nameToId[name] : (nameToId[base] !== undefined ? nameToId[base] : null);
          if (ourId === idv) mjMatch++;
          else mjMismatch.push({ name, expected: idv, got: ourId });
        }
      } catch (e) { logSub(`Failed to parse hardcoded ID table: ${e.message}`); continue; }
      logSub(`Hardcoded ID table comparison: ${mjMatch}/${mjCount} match${mjMismatch.length ? ' ' + JSON.stringify(mjMismatch.slice(0, 10)) : ''}`);
      return { count: mjCount, match: mjMatch };
    }
    logSub('Hardcoded ID table not found; skipping comparison');
    return null;
  }

  // Cosmetics catalogue: the module defining the pieces (previewTex + cosmeticPack literals)
  // exports the slot -> piece map {hat, head, ..., emote}. Export key names rotate with the
  // minifier, so the map is found by shape (contains emote/hat/skin slots with piece objects).
  function loadCosmeticsCatalogue() {
    for (const id of findModulesBySource('previewTex')) {
      if (!modules[id] || !modules[id].toString().includes('cosmeticPack')) continue;
      try {
        const exp = Oj(id);
        for (const k of Object.keys(exp)) {
          const v = exp[k];
          if (v && typeof v === 'object' && !Array.isArray(v) && v.emote && typeof v.emote === 'object'
              && v.hat && typeof v.hat === 'object' && v.skin && typeof v.skin === 'object') {
            return { moduleId: id, slots: v };
          }
        }
      } catch (_) { /* different module -> continue */ }
    }
    return null;
  }

  // Character presets (onboarding looks): map of id -> {cosmeticPack, cosmetics:{...}}.
  // Discovered by shape as well; anchored on the "default" pack + tier literal in the source.
  function loadCharacterPresets() {
    for (const id of findModulesBySource('cosmeticPack:"default",tier:')) {
      try {
        const exp = Oj(id);
        for (const k of Object.keys(exp)) {
          const v = exp[k];
          if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
          const keys = Object.keys(v);
          if (keys.length < 5 || keys.length > 200) continue;
          const vals = Object.values(v);
          if (vals.every((x) => x && typeof x === 'object' && x.cosmetics && typeof x.cosmetics === 'object')) {
            return { moduleId: id, presets: v };
          }
        }
      } catch (_) { /* continue */ }
    }
    return null;
  }

  return { src: mainSrc, modules, loadBlockRegistry, loadItemRegistries, registryMaxId, validateAgainstHardcodedMap, loadCosmeticsCatalogue, loadCharacterPresets };
}

// ============================================================================
// 4. Discovery of the English translation table ("item" namespace)
// ============================================================================
function braceMatchFrom(source, open) {
  let depth = 0, inStr = null;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (inStr) { if (c === '\\') i++; else if (c === inStr) inStr = null; continue; }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}
function findItemTranslationsInSource(source) {
  const patterns = [/"item":\{/g, /'item':\{/g, /item:\{/g];
  for (const re of patterns) {
    let m, best = null;
    while ((m = re.exec(source))) {
      const open = m.index + m[0].length - 1;
      const end = braceMatchFrom(source, open);
      if (end < 0) continue;
      let obj;
      try { obj = new Function('return ' + source.slice(open, end + 1))(); } catch (_) { continue; }
      const keys = Object.keys(obj);
      if (keys.length < 100) continue;
      if (obj.woodPickaxe !== undefined) return { obj, strong: true }; // strong signal: well-known item key
      const strVals = keys.filter((k) => typeof obj[k] === 'string').length;
      if (strVals / keys.length > 0.8 && (!best || keys.length > Object.keys(best).length)) best = obj;
    }
    if (best) return { obj: best, strong: false };
  }
  return null;
}

// 2026-11: the English i18n table moved out of the main bundle into an async chunk, so
// search every source (main first). A strong (woodPickaxe) hit in ANY source wins over
// heuristic hits from earlier sources.
function findItemTranslations(sources) {
  let best = null;
  for (const source of sources) {
    const hit = findItemTranslationsInSource(source);
    if (!hit) continue;
    if (hit.strong) return hit.obj;
    if (!best || Object.keys(hit.obj).length > Object.keys(best).length) best = hit.obj;
  }
  return best;
}

// ============================================================================
// 5. Serialization (plainify / i18n resolution / filenames / meta null removal)
// ============================================================================
function plainify(v, seen) {
  const t = typeof v;
  if (v === undefined) return undefined;
  if (t === 'function') return '<function>';
  if (v === null || t !== 'object') {
    if (t === 'number' && !isFinite(v)) return String(v);
    return v;
  }
  if (seen.has(v)) return '<circular>';
  seen.add(v);
  try {
    if (Array.isArray(v)) return v.map((x) => plainify(x, seen));
    const o = {};
    for (const k of Object.keys(v)) {
      const val = plainify(v[k], seen);
      if (val !== undefined) o[k] = val;
    }
    return o;
  } finally { seen.delete(v); }
}

function resolveI18n(v, itemNs) {
  if (!itemNs) return plainify(v, new Set());
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return { text: v };
  if (typeof v === 'function') return { dynamic: true };
  if (v.translationKey) {
    const key = v.translationKey;
    const ci = key.indexOf(':');
    const k2 = ci >= 0 ? key.slice(ci + 1) : key;
    const text = itemNs[k2] ?? null;
    const out = { key };
    if (text != null) out.text = text;
    else out.unresolved = true;
    if (v.params) out.params = plainify(v.params, new Set());
    return out;
  }
  return plainify(v, new Set());
}

function sanitizeFilename(name) {
  let s = String(name).replace(/\|/g, '.').replace(/[/\\:*?"<>]/g, '_').replace(/\s+/g, ' ').trim();
  if (!s) s = '_';
  if (s.length > 90) s = s.slice(0, 90);
  return s;
}

// Read the canonical per-entry JSON. entries.json is only the compact ID/name index;
// changelog labels and display metadata come from the matching entries/*.json record.
function readEntryRecord(baseDir, name, id) {
  const fname = String(id).padStart(5, '0') + '_' + sanitizeFilename(name) + '.json';
  const entriesDir = path.join(baseDir, 'entries');
  if (fs.existsSync(entriesDir)) {
    const fp = path.join(entriesDir, fname);
    if (!fs.existsSync(fp)) throw new Error('Missing per-entry JSON: ' + fp);
    let entry;
    try {
      entry = JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch (e) {
      throw new Error('Invalid per-entry JSON ' + fp + ': ' + e.message);
    }
    if (!entry || Number(entry.id) !== Number(id) || entry.name !== name) {
      throw new Error('Per-entry JSON identity mismatch: ' + fp + ' (expected ' + id + '/' + name + ')');
    }
    return { entry, folder: 'entries', fileName: fname };
  }

  // Backward compatibility for snapshots created with the legacy layout.
  for (const folder of ['blocks', 'items']) {
    const fp = path.join(baseDir, folder, fname);
    if (!fs.existsSync(fp)) continue;
    try {
      const entry = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (entry && Number(entry.id) === Number(id) && entry.name === name) {
        return { entry, folder };
      }
    } catch (_) {}
  }
  return null;
}

// Omit meta for base entries (only {rootName, rootId, metaStr}) and drop null keys as well
function trimMeta(entry) {
  if (!entry.meta || typeof entry.meta !== 'object' || Array.isArray(entry.meta)) return;
  for (const k of Object.keys(entry.meta)) {
    if (entry.meta[k] === null) delete entry.meta[k];
  }
  const keys = Object.keys(entry.meta);
  const baseLike = !entry.meta.metaStr && keys.every((k) => k === 'rootName' || k === 'rootId' || k === 'metaStr');
  if (baseLike) { delete entry.meta; return; }
  if (entry.meta.metaStr === '') delete entry.meta.metaStr;
}

function buildEntry(inst, kind, itemNs) {
  const entry = { id: inst.id, name: inst.name, kind };
  if (itemNs) {
    const dn = resolveI18n(inst.displayName, itemNs);
    if (dn) entry.displayName = dn;
    const desc = resolveI18n(inst.description, itemNs);
    if (desc) entry.description = desc;
  }
  for (const k of Object.keys(inst)) {
    if (/^\d+$/.test(k)) continue;
    if (k === 'displayName' || k === 'description' || k === 'name' || k === 'id') continue;
    const val = plainify(inst[k], new Set());
    if (val !== undefined) entry[k] = val;
  }
  trimMeta(entry);
  return entry;
}

// ============================================================================
// 6. Write to staging (per-entry JSON + id/name map)
// ============================================================================
function writeStagedData(staging, blockInstances, blocksWithAir, items, itemNs) {
  const entryDir = path.join(staging, 'entries');
  fs.mkdirSync(entryDir, { recursive: true });

  const usedNames = new Set();
  let n = 0;
  let nextProgress = 1000;
  const total = blocksWithAir.length + items.length;

  function writeOne(inst, kind, dir) {
    const entry = buildEntry(inst, kind, itemNs);
    const fname = `${String(inst.id).padStart(5, '0')}_${sanitizeFilename(inst.name)}.json`;
    const key = fname;
    if (usedNames.has(key)) throw new Error(`Filename collision: ${key}`);
    usedNames.add(key);
    fs.writeFileSync(path.join(dir, fname), JSON.stringify(entry, null, 2));
    n++;
    if (n >= nextProgress) { logSub(`... ${n}/${total} files`); nextProgress += 1000; }
  }

  for (const b of blockInstances) writeOne(b, 'block', entryDir);
  const airInst = blockInstances.find((b) => b.id === 0);
  if (airInst) {
    writeOne(airInst, 'block', entryDir);
  } else {
    // Air has no instance in the registry (special value id 0), so write a synthetic entry
    const air = { id: 0, name: 'Air', kind: 'block', note: AIR_NOTE };
    fs.writeFileSync(path.join(entryDir, '00000_Air.json'), JSON.stringify(air, null, 2));
    n++;
    if (n >= nextProgress) { logSub(`... ${n}/${total} files`); nextProgress += 1000; }
  }
  for (const it of items) writeOne(it, 'item', entryDir);

  const blocksArr = blocksWithAir.map((b) => ({ id: b.id, name: b.name })).sort((a, b) => a.id - b.id);
  const itemsArr = items.map((it) => ({ id: it.id, name: it.name })).sort((a, b) => a.id - b.id);
  const entriesArr = [...blocksArr, ...itemsArr].sort((a, b) => a.id - b.id);
  fs.writeFileSync(path.join(staging, 'entries.json'), JSON.stringify(entriesArr, null, 2));
  return { n, blocksArr, itemsArr, entriesArr };
}

// ============================================================================
// 7. Integrity checks (no duplicates / contiguous IDs / unified registry comparison)
// ============================================================================
function integrityCheck(blocksWithAir, items, unified) {
  const problems = [];
  const nameCount = new Map();
  for (const { id, name } of [...blocksWithAir, ...items]) {
    if (nameCount.has(name)) problems.push(`duplicate name "${name}": ${nameCount.get(name)} vs ${id}`);
    else nameCount.set(name, id);
  }
  const seenIds = new Set();
  for (const { id } of [...blocksWithAir, ...items]) {
    if (seenIds.has(id)) problems.push(`duplicate id ${id}`);
    seenIds.add(id);
  }
  const allIds = [...seenIds].sort((a, b) => a - b);
  for (let i = 0; i < allIds.length; i++) {
    if (allIds[i] !== i) { problems.push(`id gap/mismatch: expected ${i}, found ${allIds[i]}`); break; }
  }
  let unifiedChecked = 0, unifiedBad = 0;
  if (unified) {
    for (const { id, name } of [...blocksWithAir, ...items]) {
      const u = unified[id];
      if (u && u.name === name) unifiedChecked++;
      else if (!u) { /* the unified registry may not include Air */ }
      else { unifiedBad++; if (unifiedBad <= 5) problems.push(`unified mismatch @${id}: ${u.name} != ${name}`); }
    }
    logSub(`Unified registry comparison: ${unifiedChecked} OK / ${unifiedBad} mismatches`);
  } else {
    logSub('Unified registry not present in this bundle; skipping comparison');
  }
  return problems;
}

// ============================================================================
// 8. Diff (compare with the previous blocks.json / items.json and generate CHANGES.md)
// ============================================================================
function readSnapshot(dir) {
  const e = path.join(dir, 'entries.json');
  if (fs.existsSync(e)) {
    try {
      const entries = JSON.parse(fs.readFileSync(e, 'utf8'));
      return { entries, dir };
    } catch (_) { return null; }
  }
  const b = path.join(dir, 'blocks.json');
  const i = path.join(dir, 'items.json');
  if (!fs.existsSync(b) || !fs.existsSync(i)) return null;
  try {
    return { blocks: JSON.parse(fs.readFileSync(b, 'utf8')), items: JSON.parse(fs.readFileSync(i, 'utf8')), dir };
  } catch (_) { return null; }
}

function mapsFromArrays(snap) {
  if (!snap) return null;
  const nameToId = {}, idToName = {}, kindOf = {};
  const entryDataByName = Object.create(null);
  const entryFileByName = Object.create(null);
  if (snap.entries) {
    // entries.json is the compact diff index; all item/block metadata is loaded from
    // the canonical per-entry JSON and validated against the index identity.
    const baseDir = snap.dir || OUT;
    for (const e of snap.entries) {
      nameToId[e.name] = e.id;
      idToName[String(e.id)] = e.name;
      const record = readEntryRecord(baseDir, e.name, e.id);
      if (!record) continue;
      entryDataByName[e.name] = record.entry;
      kindOf[e.name] = record.entry.kind || (record.folder === 'items' ? 'item' : 'block');
      if (record.folder === 'entries') entryFileByName[e.name] = record.fileName;
    }
    return { nameToId, idToName, kindOf, entryDataByName, entryFileByName };
  }
  for (const e of snap.blocks || []) { nameToId[e.name] = e.id; idToName[String(e.id)] = e.name; kindOf[e.name] = 'block'; }
  for (const e of snap.items || []) { nameToId[e.name] = e.id; idToName[String(e.id)] = e.name; kindOf[e.name] = 'item'; }
  return { nameToId, idToName, kindOf, entryDataByName, entryFileByName };
}

function diffNameToId(prev, next) {
  const prevMap = (prev && prev.nameToId) || {};
  const nextMap = (next && next.nameToId) || {};
  const added = [], removed = [], idChanged = [];
  for (const [name, id] of Object.entries(nextMap)) {
    if (!(name in prevMap)) added.push({ name, id });
    else if (prevMap[name] !== id) idChanged.push({ name, from: prevMap[name], to: id });
  }
  for (const [name, id] of Object.entries(prevMap)) {
    if (!(name in nextMap)) removed.push({ name, id });
  }
  added.sort((a, b) => a.id - b.id);
  removed.sort((a, b) => a.id - b.id);
  idChanged.sort((a, b) => a.to - b.to);
  return {
    firstRun: prev == null,
    added, removed, idChanged,
    summary: {
      prevCount: Object.keys(prevMap).length,
      nextCount: Object.keys(nextMap).length,
      added: added.length,
      removed: removed.length,
      idChanged: idChanged.length,
    },
  };
}

function kindOfEntry(snap, name) {
  return snap && snap.kindOf && snap.kindOf[name] ? snap.kindOf[name] : '';
}

// ============================================================================
// Minified prop stabilization
//   The minifier renames internal short props (light colors, model bounds, ...)
//   on every build (KJ->E9, tK->N9, ...), which would churn thousands of entry
//   files per update even when nothing changed. Each renamed key is resolved
//   against the previous extraction by value signature and renamed back to the
//   previous (stable) name, so entry files only change when values change.
// ============================================================================
const SHORT_KEY_RE = /^[A-Za-z]{1,2}\d?$/;

// Identity of an entry across extractions (rootMetaDesc is unique for state variants)
function entryIdent(obj) {
  return (obj && (obj.rootMetaDesc || obj.name)) || null;
}

function stabilizeMinifiedProps(instances, prevOutDir) {
  const tops = [], metas = [];
  for (const inst of instances) {
    if (!inst || typeof inst !== 'object') continue;
    const ident = entryIdent(inst);
    tops.push({ holder: inst, ident });
    if (inst.meta && typeof inst.meta === 'object') metas.push({ holder: inst.meta, ident, parent: inst, key: 'meta' });
  }
  stabilizeMinifiedLevel(tops, prevOutDir, false);
  if (metas.length) stabilizeMinifiedLevel(metas, prevOutDir, true);
}

function stabilizeMinifiedLevel(pairs, prevOutDir, isMeta) {
  const newKeys = new Set();
  for (const p of pairs) {
    for (const k of Object.keys(p.holder)) if (SHORT_KEY_RE.test(k) && k !== 'id') newKeys.add(k);
  }
  if (!newKeys.size) return;

  // previous short-key values: { oldKey: Map<entryIdent, serializedValue> }
  const prevValues = {};
  const prevKeys = new Set();
  const dir = path.join(prevOutDir, 'entries');
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        const id = entryIdent(j);
        const holder = isMeta ? (j.meta && typeof j.meta === 'object' ? j.meta : null) : j;
        if (!holder || !id) continue;
        for (const k of Object.keys(holder)) {
          if (!SHORT_KEY_RE.test(k) || k === 'id') continue;
          prevKeys.add(k);
          (prevValues[k] = prevValues[k] || new Map()).set(id, JSON.stringify(holder[k]));
        }
      } catch (_) { /* unreadable file -> skip */ }
    }
  }

  const rename = new Map();
  for (const k of newKeys) {
    if (prevKeys.has(k)) continue; // name unchanged since the last extraction
    let best = null;
    for (const old of prevKeys) {
      if (newKeys.has(old)) continue; // old key still exists under its own name
      const oldMap = prevValues[old];
      let total = 0, equal = 0;
      for (const p of pairs) {
        const nv = p.holder[k];
        if (nv === undefined) continue;
        const ov = oldMap.get(p.ident);
        if (ov === undefined) continue;
        total++;
        if (JSON.stringify(nv) === ov) equal++;
      }
      if (total > 0 && equal === total && (!best || total > best.total)) best = { old, total };
      else if (total >= 20 && equal / total >= 0.98 && (!best || total > best.total)) best = { old, total };
    }
    if (best) rename.set(k, best.old);
  }
  if (!rename.size) return;
  logSub(`Stabilized minified prop names (${isMeta ? 'meta' : 'entry'}): ${[...rename].map(([n, o]) => `${n} -> ${o}`).join(', ')}`);
  for (const p of pairs) {
    const keys = Object.keys(p.holder);
    if (!keys.some((k) => rename.has(k))) continue;
    const out = {};
    for (const k of keys) out[rename.has(k) ? rename.get(k) : k] = p.holder[k];
    if (p.parent) { p.parent[p.key] = out; continue; } // frozen meta objects are replaced via the parent entry
    for (const k of keys) delete p.holder[k];
    Object.assign(p.holder, out);
  }
}

// Number of per-entry files whose content differs between the staged data and the current data
function countChangedEntryFiles(stagingDir, outDir) {
  const a = path.join(stagingDir, 'entries');
  const b = path.join(outDir, 'entries');
  if (!fs.existsSync(b)) return null; // no previous data (first extraction)
  let changed = 0;
  for (const f of fs.readdirSync(a)) {
    const pb = path.join(b, f);
    if (!fs.existsSync(pb)) { changed++; continue; }
    try {
      if (!fs.readFileSync(path.join(a, f)).equals(fs.readFileSync(pb))) changed++;
    } catch (_) { changed++; }
  }
  return changed;
}

function escapeMarkdownLabel(value) {
  return String(value).replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

function escapeMarkdownLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

function fmtList(rows, snap, texIdx, options = {}) {
  if (!rows.length) return '_none_';
  const lines = rows.map((r) => {
    const data = snap && snap.entryDataByName && snap.entryDataByName[r.name];
    const name = data && typeof data.name === 'string' ? data.name : r.name;
    const kind = (data && data.kind) || kindOfEntry(snap, r.name);
    const itemType = kind === 'item' && data && typeof data.type === 'string'
      ? data.type.trim().replace(/\s+/g, ' ')
      : '';
    const tag = kind
      ? ' (' + (kind === 'block' ? 'block' : 'item') + (itemType ? ' · ' + itemType : '') + ')'
      : '';
    const displayName = data && data.displayName && typeof data.displayName.text === 'string'
      ? data.displayName.text.trim().replace(/\s+/g, ' ')
      : '';
    const displayTag = displayName && displayName !== name
      ? ' — display: ' + escapeMarkdownLabel(displayName)
      : '';
    const entryFile = options.linkJson && snap && snap.entryFileByName && snap.entryFileByName[r.name];
    const nameLabel = entryFile
      ? '[' + escapeMarkdownLabel(name) + '](entries/' + encodeURIComponent(entryFile).replace(/[()']/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()) + ')'
      : escapeMarkdownLabel(name);

    // Resolve canonical name/kind/display/type from the per-entry JSON. Keep texture
    // thumbnails alongside them. Only current entries are linked: removed rows refer
    // to the previous snapshot, whose files are not present after the directory swap.
    let img = '';
    if (texIdx && texIdx.has(r.name)) {
      img = '![' + name.replace(/[\[\]]/g, '') + '](textures/' +
        encodeURIComponent(texIdx.get(r.name)).replace(/[()']/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()) +
        ' "texture") ';
    }
    if (r.from !== undefined) return '- ' + img + nameLabel + tag + displayTag + ': ' + r.from + ' -> **' + r.to + '**';
    return '- ' + img + nameLabel + tag + displayTag + ': **' + r.id + '**';
  });
  return lines.join('\n');
}

function sectionBlock(title, rows, snap, texIdx, options = {}) {
  if (!rows.length) return null;
  const label = title + ' (' + rows.length + ')';
  if (rows.length <= INLINE_LIST_MAX) {
    return ['## ' + label, '', fmtList(rows, snap, texIdx, options), ''].join('\n');
  }
  return ['<details>', '<summary>' + label + '</summary>', '', fmtList(rows, snap, texIdx, options), '', '</details>', ''].join('\n');
}

// Remove the H1 and every check-status line ("Latest checked build" / legacy "Last check" /
// property-change notes) before reusing a body, so repeated no-change checks cannot pile
// up status lines in CHANGES.md or leak them into HISTORY.md. Blank runs are collapsed.
function slimHistory(md) {
  return String(md || '')
    .replace(/^# Extraction Change Log\s*\n/, '')
    .replace(/^- (?:Latest checked build:|Last check:|\d+ entry files? changed \(property values only).*?(?:\n|$)/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// CHANGES.md is kept small enough for GitHub to render (files above 512 KB are shown as raw
// text), so older runs move to HISTORY.md. There the lists are text-only: images would push
// HISTORY.md over the same limit and blow up the repo.
function stripHistoryImages(md) {
  return String(md || '')
    .split('\n')
    .map((line) => line
      .replace(/!\[[^\]]*\]\(textures\/[^)]*\s"texture"\)\s*/g, '')
      .replace(/\[([^\]]+)\]\(entries\/[^)]*\.json\)/g, '$1'))
    .join('\n');
}

// Insert/replace the "entries still unchanged" status line and keep the last real diff body
function unchangedMarkdown(existing, info = {}) {
  if (!info.bundleHash8 && !info.bundleUrl) return existing; // no bundle info (--skip-fetch) -> keep as is
  const when = new Date().toISOString();
  const buildName = info.file ? info.file.split('/').pop() : (info.bundleUrl ? info.bundleUrl.split('/').pop() : null);
  const b = buildName && info.bundleUrl
    ? `[\`${buildName}\`](${info.bundleUrl})`
    : buildName ? `\`${buildName}\``
    : info.bundleHash8 ? `\`${info.bundleHash8}\`` : '(cached bundle)';
  let lastCheck = `- Latest checked build: ${b} — checked at ${when}; entries unchanged since the last update below.`;
  if (info.entryFilesChanged) {
    lastCheck += `\n- ${info.entryFilesChanged} entry file${info.entryFilesChanged === 1 ? '' : 's'} changed (property values only; names and IDs untouched).`;
  }
  if (info.assetsLine) lastCheck += '\n' + info.assetsLine.join('\n');
  if (!existing) {
    return ['# Extraction Change Log', '', lastCheck, '', 'No previous diff recorded (first run with no entry changes).', ''].join('\n');
  }
  const stripped = slimHistory(existing);
  return ['# Extraction Change Log', '', lastCheck, '', stripped, ''].join('\n');
}

function changesMarkdown(diff, info = {}) {
  const s = diff.summary;
  const isZeroDiff = !diff.firstRun && !s.added && !s.removed && !s.idChanged;
  // Bundle unchanged and --skip-fetch: no need to touch CHANGES.md at all
  if (isZeroDiff) return unchangedMarkdown(info.existing, info);
  const L = [];
  L.push('# Extraction Change Log');
  L.push('');
  L.push(`- Run at: ${info.runAt || new Date().toISOString()}`);
  L.push(`- Bundle: ${info.bundleUrl || '(same as previous)'}`);
  if (diff.firstRun) {
    L.push('- Baseline: none (first extraction)');
    L.push(`- Entry count: ${s.nextCount}`);
  } else {
    L.push(`- Entries: ${s.prevCount} -> ${s.nextCount}`);
  }
  L.push('');
  if (!diff.firstRun) {
    L.push('| Type | Count |');
    L.push('|---|---|');
    L.push(`| Added | ${s.added} |`);
    L.push(`| Removed | ${s.removed} |`);
    L.push(`| ID changed | ${s.idChanged} |`);
    L.push('');
    if (s.added) { L.push(sectionBlock('Added', diff.added, info.nextSnap, info.texIdx, { linkJson: true })); L.push(''); }
    if (s.removed) { L.push(sectionBlock('Removed', diff.removed, info.prevSnap, info.texIdx)); L.push(''); }
  }
  if (info.assetsLine) L.push(...info.assetsLine);
  L.push('ID changes: [ID-CHANGES.md](ID-CHANGES.md)');
  L.push('Older updates: [HISTORY.md](HISTORY.md)');
  L.push('');
  return L.join('\n').replace(/\n{3,}/g, '\n\n');
}

// ID-CHANGES.md = the ID changes of the most recent run, with thumbnails. Kept in its own file
// because the added/removed and ID-changed lists together would push CHANGES.md past GitHub's
// 512 KB render limit (the reason this log is split across files in the first place).
function idChangesMarkdown(diff, info = {}) {
  const s = diff.summary;
  const L = [];
  L.push('# ID Change Log');
  L.push('');
  L.push(`- Run at: ${info.runAt || new Date().toISOString()}`);
  L.push(`- Bundle: ${info.bundleUrl || '(same as previous)'}`);
  if (diff.firstRun) {
    L.push('- Baseline: none (first extraction)');
    L.push(`- Entry count: ${s.nextCount}`);
  } else {
    L.push(`- Entries: ${s.prevCount} -> ${s.nextCount}`);
  }
  L.push('');
  if (!diff.firstRun && s.idChanged) {
    L.push(sectionBlock('ID changed', diff.idChanged, info.nextSnap, info.texIdx, { linkJson: true }));
    L.push('');
  } else {
    L.push('No ID changes in this update.');
    L.push('');
  }
  L.push('Latest added/removed: [CHANGES.md](CHANGES.md)');
  L.push('ID changes from older updates: [HISTORY.md](HISTORY.md)');
  L.push('');
  return L.join('\n').replace(/\n{3,}/g, '\n\n');
}

// Cross-link lines at the bottom of CHANGES.md / ID-CHANGES.md (dropped when a run is archived)
const CHANGELOG_LINK_RE = /^(?:ID changes: \[ID-CHANGES\.md\]\(ID-CHANGES\.md\)|Older updates: \[HISTORY\.md\]\(HISTORY\.md\)|Latest added\/removed: \[CHANGES\.md\]\(CHANGES\.md\)|ID changes from older updates: \[HISTORY\.md\]\(HISTORY\.md\)).*?(?:\n|$)/gm;

// The ID changed section of an ID-CHANGES.md without its H1, run meta and cross-links
function idChangesBody(md) {
  return String(md || '')
    .replace(/^# ID Change Log\s*\n/, '')
    .replace(/^- (?:Run at:|Bundle:|Entries:|Baseline: none \(first extraction\)|Entry count:).*?(?:\n|$)/gm, '')
    .replace(CHANGELOG_LINK_RE, '')
    .replace(/^No ID changes in this update\.\s*(?:\n|$)/m, '')
    .trim();
}

// HISTORY.md = previous runs, newest first, text-only (no thumbnails; images would exceed
// GitHub's 512 KB render limit). The previous CHANGES.md body and the ID changed section of
// the previous ID-CHANGES.md are merged back into one block per run. Every block is keyed by
// its "Run at" timestamp, so re-archiving a run (bundle checks with no entry changes) updates
// the existing block instead of prepending a second copy.
const HISTORY_INTRO = 'Diffs from older updates, newest first. Thumbnails are only shown in [CHANGES.md](CHANGES.md) and [ID-CHANGES.md](ID-CHANGES.md) (the latest diff) to keep this file renderable.';

// Split an existing HISTORY.md into run blocks keyed by their "- Run at:" timestamp.
// The H1, intro copies, check-status lines and separators are dropped; when a run appears
// more than once (files written before the dedup fix), the longest copy is kept.
// Legacy files nested every archived run inside another "<details><summary>Older changes
// </summary>" layer whose "</details>" piled up at the end of the file; unwrap those first.
function historyBlocks(md) {
  let text = String(md || '');
  let wrappers = 0;
  text = text.replace(/^<details>\n<summary>Older changes<\/summary>\n/gm, () => { wrappers++; return ''; });
  for (let i = 0; i < wrappers; i++) {
    if (!/\n<\/details>\s*$/.test(text)) throw new Error('HISTORY.md has an unbalanced "Older changes" wrapper');
    text = text.replace(/\n<\/details>\s*$/, '\n');
  }
  const blocks = [];
  let cur = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^- Run at: (\S+)/);
    if (m) {
      if (cur) blocks.push(cur);
      cur = { runAt: m[1], lines: [line] };
    } else if (!cur) {
      continue; // H1 / intro / status lines above the first block
    } else if (/^- Latest checked build: |^- Last check: |^- \d+ entry files? changed \(property values only|^Diffs from older updates/.test(line)) {
      continue; // leaked status / intro lines from files written before the fix
    } else if (/^---\s*$/.test(line)) {
      blocks.push(cur); // block separator
      cur = null;
    } else {
      cur.lines.push(line);
    }
  }
  if (cur) blocks.push(cur);
  const byRun = new Map();
  for (const b of blocks) {
    const body = b.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!body) continue;
    const prev = byRun.get(b.runAt);
    if (!prev || body.length > prev.length) byRun.set(b.runAt, body);
  }
  return byRun;
}

function historyMarkdown(prevChangesMd, prevIdChangesMd, existingHistoryMd) {
  const runBlock = stripHistoryImages(String(slimHistory(prevChangesMd) || '').replace(CHANGELOG_LINK_RE, '').trim());
  const idBody = stripHistoryImages(idChangesBody(prevIdChangesMd));
  const block = runBlock && idBody ? `${runBlock}\n\n${idBody}` : (runBlock || idBody);
  const blocks = historyBlocks(existingHistoryMd);
  const runAt = (String(prevChangesMd || '').match(/^- Run at: (\S+)/m) || [])[1];
  if (block && runAt) {
    const prev = blocks.get(runAt);
    if (!prev || block.length > prev.length) blocks.set(runAt, block);
  }
  const parts = [...blocks.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .map(([, text]) => text);
  return ['# Update History', '', HISTORY_INTRO, '', parts.join('\n\n---\n\n'), ''].join('\n').replace(/\n{3,}/g, '\n\n');
}

// ============================================================================
// 8b. Assets (everything the client loads outside the JS/CSS bundles)
// ============================================================================
// Categories (directory <- source):
//   media/        <- webpack static/media URLs + literals in the main bundle and chunks
//                    (content-hashed file names -> a file that exists locally is already current)
//   models/       <- CDN /models/<Name>.glb for every "static"-type name in the model catalogue
//   sounds/       <- CDN /sounds/generatedSounds/<...>.<hash>.<ogg|m4a> (registry strings in the
//                    chunks) + /sounds/music/<Track>.mp3 (names listed on the docs Sounds page)
//   translations/ <- CDN /translations/<lang>.json (language table in the bundle)
//   site/         <- site-root files: /textures/** (game art with embedded thumbhash table, sky
//                    boxes, day/night, misc images, charSkins previews incl. pfp components)
//                    and /videos/** (game preview videos + rank previews)
// Name-keyed (unhashed) files are downloaded once and kept; --refresh-assets re-downloads them.
// translations are small and updated independently of bundles, so they are re-fetched every run.

function newAssetCat() { return new Map(); } // relPath -> { url, hashed }
function addAsset(cat, relPath, url, hashed) {
  relPath = String(relPath || '').replace(/^\/+/, '');
  if (!relPath || relPath.includes('${') || relPath.includes('..')) return;
  if (!cat.has(relPath)) cat.set(relPath, { url, hashed: !!hashed });
}

// media: URL modules (id:(a,b,c)=>{a.exports=c.p+"static/media/x.png"}) + plain string literals
function collectMediaAssets(sources) {
  const cat = newAssetCat();
  const URL_RE = /(?<!\d)(\d+):\((\w+),(?:\w+,)*(\w+)\)=>\{\2\.exports=\3\.p\+"([^"]+)"\}/g;
  const LIT_RE = /["'](static\/media\/[^"']+)["']/g;
  for (const src of sources) {
    for (const m of src.matchAll(URL_RE)) {
      if (m[4].startsWith('static/media/')) addAsset(cat, m[4].slice('static/media/'.length), `${ORIGIN}/${m[4]}`, true);
    }
    for (const m of src.matchAll(LIT_RE)) addAsset(cat, m[1].slice('static/media/'.length), `${ORIGIN}/${m[1]}`, true);
  }
  return cat;
}

// models: the model catalogue chunk carries a names array + a per-name type string
// (b=block / s=static / l=lifeform; block+lifeform models live in static/media, static ones
// on the CDN). Anchored on the stable type-map literal, parsed with a bracket/string scanner.
function collectModelAssets(sources) {
  const cat = newAssetCat();
  const TYPE_MAP = '{b:"block",s:"static",l:"lifeform"}';
  for (const src of sources) {
    const tm = src.indexOf(TYPE_MAP);
    if (tm < 0) continue;
    // names array: closes right before ",<ident>={b:"block"...". It is a flat string array,
    // so the matching '[' is the first bracket outside string literals when walking back.
    let close = src.lastIndexOf(']', tm);
    if (close < 0) continue;
    let open = -1, inStr = null;
    for (let i = close - 1; i >= 0 && i > close - 300000; i--) {
      const c = src[i];
      if (inStr) { if (c === inStr && src[i - 1] !== '\\') inStr = null; continue; }
      if (c === '"' || c === "'") { inStr = c; continue; }
      if (c === '[') { open = i; break; }
      // ']' of a nested array would need depth tracking; the catalogue is flat, so bail instead
      if (c === ']') { open = -1; break; }
    }
    if (open < 0) continue;
    let names;
    try { names = new Function('return ' + src.slice(open, close + 1))(); } catch (_) { continue; }
    if (!Array.isArray(names) || names.length < 100 || !names.every((n) => typeof n === 'string')) continue;
    // types: string literal ending just before ",<ident>=[" of the names array
    let i = open - 1;
    while (i >= 0 && /\s/.test(src[i])) i--;
    if (src[i] !== '=') continue;
    i--;
    while (i >= 0 && /[\w$]/.test(src[i])) i--; // identifier
    if (src[i] !== ',') continue;
    i--;
    while (i >= 0 && /\s/.test(src[i])) i--;
    if (src[i] !== '"') continue;
    const typesEnd = i;
    let typesStart = -1;
    for (let j = typesEnd - 1; j >= 0 && j > typesEnd - 300000; j--) {
      if (src[j] === '"' && src[j - 1] !== '\\') { typesStart = j; break; }
    }
    if (typesStart < 0) continue;
    const types = src.slice(typesStart + 1, typesEnd);
    if (types.length !== names.length) continue;
    for (let n = 0; n < names.length; n++) {
      if (types[n].toLowerCase() === 's') {
        addAsset(cat, `${names[n]}.glb`, `${STATIC_CDN}/models/${encodeURIComponent(names[n])}.glb`, false);
      }
    }
    logSub(`Model catalogue: ${names.length} names, ${cat.size} static (CDN) models`);
    break;
  }
  if (!cat.size) logSub('Warning: model catalogue not found; models/ not updated');
  return cat;
}

// sounds: every /sounds/generatedSounds/... string in the sources (ogg + m4a, content-hashed)
function collectSoundAssets(sources) {
  const cat = newAssetCat();
  const RE = /["']\/?(sounds\/generatedSounds\/[^"']+)["']/g;
  for (const src of sources) for (const m of src.matchAll(RE)) addAsset(cat, m[1], `${STATIC_CDN}/${m[1]}`, true);
  return cat;
}

// music: track names are only listed on the docs "Sounds & Music" page (runtime data, not in the bundle).
// Uses rawFetch: the browser-harness fetch stub is already installed at this point.
async function collectMusicAssets(cat) {
  try {
    const res = await rawFetch(`${ORIGIN}/docs/sounds.md`, { headers: HEADERS, redirect: 'follow' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const md = Buffer.from(await res.arrayBuffer()).toString('utf8');
    const musicIdx = md.indexOf('## Music');
    const seg = musicIdx >= 0 ? md.slice(musicIdx) : '';
    let n = 0;
    for (const m of seg.matchAll(/^\| `([^`]+)` \|/gm)) {
      addAsset(cat, `music/${m[1]}.mp3`, `${STATIC_CDN}/sounds/music/${encodeURIComponent(m[1])}.mp3`, false);
      n++;
    }
    logSub(`Music: ${n} tracks from the docs Sounds page`);
  } catch (e) {
    logSub(`Warning: docs sounds.md fetch failed (${e.message}); music list unavailable`);
  }
  return cat;
}

// translations: language table in the bundle. The paths appear inside template literals
// (`${staticUrl}/translations/ja.json`), so no quote anchor is used.
function collectTranslationAssets(sources) {
  const cat = newAssetCat();
  const RE = /translations\/([A-Za-z-]+\.json)/g;
  for (const src of sources) for (const m of src.matchAll(RE)) addAsset(cat, m[1], `${STATIC_CDN}/translations/${m[1]}`, false);
  if (!cat.size) logSub('Warning: no translations/... references found');
  return cat;
}

// site: /textures/** + /videos/** served from the site root (as the game loads them).
// Literals cover the thumbhash-mapped game art, sky boxes, day/night, misc images and docs
// pages; charSkins previews come from the cosmetics catalogue evaluated in the harness;
// game preview videos are matched to their game directory via the game art file names.
function collectSiteAssets(sources, cosmetics, presets) {
  const cat = newAssetCat();
  const PREVIEW_BASE = '/textures/charSkins/previews/';
  const siteUrl = (p) => (p.startsWith('/videos/') ? `${STATIC_CDN}${p}` : `${ORIGIN}${p}`);

  // 1. /textures/ + /videos/ references anywhere in the sources (quoted strings, template
  // literals like `${origin}/textures/...`, and the thumbhash table keys). The path must end
  // in a file extension, which skips directory-prefix constants like "/textures/docs/icons".
  const LIT_RE = /\/((?:textures|videos)\/[A-Za-z0-9% ._\/-]+\.[A-Za-z0-9]{2,5})/g;
  for (const src of sources) {
    for (const m of src.matchAll(LIT_RE)) addAsset(cat, '/' + m[1], siteUrl('/' + m[1]), false);
  }

  // 2. day/night star faces: "/textures/dayNight/stars" + the face suffix array next to it
  for (const src of sources) {
    const si = src.indexOf('/textures/dayNight/stars');
    if (si < 0) continue;
    const seg = src.slice(si, si + 400);
    const faces = seg.match(/\[("_[a-z]+\.png"(?:,"_[a-z]+\.png")*)\]/);
    if (faces) {
      for (const f of faces[1].split(',').map((x) => x.replace(/"/g, ''))) {
        addAsset(cat, `/textures/dayNight/stars${f}`, siteUrl(`/textures/dayNight/stars${f}`), false);
      }
    }
    break;
  }


  // 3. charSkins previews from the cosmetics catalogue (evaluated on V8)
  let previewCount = 0, pfpCount = 0;
  if (cosmetics) {
    for (const [slot, pieces] of Object.entries(cosmetics.slots)) {
      if (!pieces || typeof pieces !== 'object') continue;
      for (const [pieceId, def] of Object.entries(pieces)) {
        if (!def || typeof def !== 'object') continue;
        if (slot === 'emote') {
          addAsset(cat, `${PREVIEW_BASE}emote_${pieceId}_preview.png`, siteUrl(`${PREVIEW_BASE}emote_${pieceId}_preview.png`), false);
          previewCount++;
        } else if (typeof def.previewTex === 'string') {
          addAsset(cat, `${PREVIEW_BASE}${def.previewTex}.png`, siteUrl(`${PREVIEW_BASE}${def.previewTex}.png`), false);
          previewCount++;
        } else if (typeof def.texture === 'string') {
          addAsset(cat, `${PREVIEW_BASE}${def.texture}_preview.png`, siteUrl(`${PREVIEW_BASE}${def.texture}_preview.png`), false);
          previewCount++;
        }
        // profile-picture components are probed for every piece id (only some exist)
        addAsset(cat, `/textures/charSkins/pfp_components/pfp_${pieceId}_preview.png`, siteUrl(`/textures/charSkins/pfp_components/pfp_${pieceId}_preview.png`), false);
        pfpCount++;
      }
    }
  }
  // 4. onboarding character presets
  let presetCount = 0;
  if (presets) {
    for (const id of Object.keys(presets.presets)) {
      addAsset(cat, `${PREVIEW_BASE}character_${id}_preview.png`, siteUrl(`${PREVIEW_BASE}character_${id}_preview.png`), false);
      presetCount++;
    }
  }
  logSub(`charSkins: ${previewCount} piece previews + ${presetCount} character presets + ${pfpCount} pfp component probes`);

  // 5. game preview videos: videoPreview names -> game directory via game art file names
  const vids = new Set();
  for (const src of sources) for (const m of src.matchAll(/videoPreview:"([^"]+)"/g)) vids.add(m[1]);
  const artPaths = [...cat.keys()].filter((p) => p.startsWith('textures/games/'));
  const commonPrefix = (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; };
  let videoCount = 0;
  for (const v of vids) {
    const cands = new Map(); // dir -> best prefix
    for (const p of artPaths) {
      const dir = p.slice('textures/games/'.length, p.lastIndexOf('/'));
      const base = p.slice(p.lastIndexOf('/') + 1).replace(/\.[a-z0-9]+$/, '');
      const c = commonPrefix(v, base);
      if (c >= 8 && (!cands.has(dir) || c > cands.get(dir))) cands.set(dir, c);
    }
    for (const dir of cands.keys()) {
      const p = `/videos/games/${dir}/${v}.webm`;
      addAsset(cat, p, siteUrl(p), false);
      videoCount++;
    }
  }
  logSub(`Game preview videos: ${vids.size} names -> ${videoCount} candidate files`);
  return cat;
}

// Fetch one binary. 404 -> {missing}, other failures -> {error}.
// 429 (CDN rate limit) gets a dedicated exponential backoff so a burst-limited
// run can still complete instead of looping assetsPending across runs.
async function fetchAsset(url) {
  let delay = 800;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const res = await rawFetch(url, { headers: HEADERS, redirect: 'follow' });
      if (res.status === 404) return { missing: true };
      if (res.status === 429 && attempt < 5) {
        const wait = Math.min(30000, 2000 * 2 ** attempt); // 2s, 4s, 8s, 16s, 30s
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return { buf: Buffer.from(await res.arrayBuffer()) };
    } catch (e) {
      if (attempt === 5) return { error: String(e.message || e) };
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(10000, delay * 2);
    }
  }
  return { error: 'unreachable' };
}

// List files of a directory tree as a Set of '/'-separated relative paths.
function listTreeFiles(dir) {
  const out = new Set();
  (function walk(d, prefix) {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (e.isDirectory()) walk(path.join(d, e.name), prefix + e.name + '/');
      else if (e.isFile()) out.add(prefix + e.name);
    }
  })(dir, '');
  return out;
}

// Sync one asset category into staging. Hashed files (media, generated sounds) are only
// downloaded when missing; name-keyed files (models, music, site) once, unless --refresh-assets
// (translations always re-fetch). Files no longer referenced are pruned.
// Returns { unchanged } or stats; throws when a fresh download fails hard (>10% errors).
async function syncAssetCategory(staging, dirName, files, opts = {}) {
  const prevDir = path.join(OUT, dirName);
  const existing = listTreeFiles(prevDir);
  const desired = new Set(files.keys());
  const toDownload = [...desired].filter((p) => {
    if (REFRESH_ASSETS) return true;
    if (existing.has(p)) return !!(opts.alwaysRefetch && !files.get(p).hashed);
    return true;
  });
  const toPrune = [...existing].filter((p) => !desired.has(p));

  // Guards: a parsing collapse must never wipe a committed set (mirrors the textures safety net)
  if (!desired.size && existing.size > 5) {
    logSub(`Warning: ${dirName}: empty file list but ${existing.size} committed files -> category kept unchanged`);
    return { unchanged: true, files: existing.size };
  }
  if (opts.minDesired && existing.size >= opts.minDesired && desired.size < existing.size * 0.5) {
    logSub(`Warning: ${dirName}: list shrank from ${existing.size} to ${desired.size} -> category kept unchanged`);
    return { unchanged: true, files: existing.size };
  }
  if (!toDownload.length && !toPrune.length) {
    logSub(`${dirName}: ${desired.size} files (unchanged)`);
    return { unchanged: true, files: desired.size };
  }

  const stageDir = path.join(staging, dirName);
  fs.mkdirSync(stageDir, { recursive: true });
  if (fs.existsSync(prevDir)) fs.cpSync(prevDir, stageDir, { recursive: true });

  let downloaded = 0, failed = 0, missing = 0, bytes = 0;
  const failures = [];
  const misses = [];
  const queue = toDownload.slice();
  async function worker() {
    while (queue.length) {
      const rel = queue.shift();
      const info = files.get(rel);
      const dest = path.join(stageDir, rel);
      const r = await fetchAsset(info.url);
      if (r.buf) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, r.buf);
        downloaded++; bytes += r.buf.length;
      } else if (r.missing) {
        missing++; if (misses.length < 5) misses.push(rel); // probe misses (e.g. pfp components) or removed files
      } else {
        failed++; if (failures.length < 5) failures.push(`${rel}: ${r.error}`);
      }
    }
  }
  await Promise.all(Array.from({ length: ASSET_CONCURRENCY }, () => worker()));

  // Prune files that are no longer referenced (after downloads, so a failure cannot delete data)
  let pruned = 0;
  for (const rel of toPrune) {
    if (files.has(rel)) continue;
    try { fs.rmSync(path.join(stageDir, rel), { force: true }); pruned++; } catch (_) {}
  }

  if (failed > 0 && failed > Math.max(10, toDownload.length * 0.1)) {
    throw new Error(`asset category ${dirName}: ${failed}/${toDownload.length} downloads failed (${failures.join('; ')})`);
  }
  logSub(`${dirName}: ${desired.size} files (${downloaded} downloaded${missing ? `, ${missing} not on server` : ''}${pruned ? `, ${pruned} pruned` : ''}${failed ? `, ${failed} FAILED` : ''})`);
  if (misses.length && missing <= 10) logSub(`  not on server: ${misses.join(', ')}`);
  if (failures.length) logSub(`  failures: ${failures.join(' | ')}`);
  // actual file count after downloads + prunes (probe misses never create files)
  const actual = listTreeFiles(stageDir).size;
  return { unchanged: false, files: actual, desired: desired.size, downloaded, missing, pruned, failed, bytes };
}

// Build the full asset index and sync every category into staging.
async function syncAssets(staging, extractor, chunkSrcs) {
  logStep('Syncing assets (media / models / sounds / translations / site)');
  const sources = [extractor.src, ...chunkSrcs];
  const cosmetics = extractor.loadCosmeticsCatalogue();
  const presets = extractor.loadCharacterPresets();
  logSub(`Cosmetics catalogue: ${cosmetics ? `module #${cosmetics.moduleId} (${Object.keys(cosmetics.slots).length} slots)` : 'not found'} / presets: ${presets ? `module #${presets.moduleId} (${Object.keys(presets.presets).length})` : 'not found'}`);

  const cats = [
    { dir: 'media', files: collectMediaAssets(sources), minDesired: 1500 },
    { dir: 'models', files: collectModelAssets(sources), minDesired: 800 },
    { dir: 'sounds', files: await collectMusicAssets(collectSoundAssets(sources)), minDesired: 800 },
    { dir: 'translations', files: collectTranslationAssets(sources), minDesired: 10, alwaysRefetch: true },
    { dir: 'site', files: collectSiteAssets(sources, cosmetics, presets), minDesired: 150 },
  ];
  const stats = {};
  let totalFiles = 0, totalBytes = 0;
  for (const c of cats) {
    let st;
    try {
      st = await syncAssetCategory(staging, c.dir, c.files, { minDesired: c.minDesired, alwaysRefetch: c.alwaysRefetch });
    } catch (e) {
      // A failed asset category must not block the entries extraction from being
      // committed. Keep the previously committed category untouched (drop the
      // staged copy so the swap leaves it in place) and record the failure so
      // update-state.json can flag assetsPending for a retry on the next run.
      fs.rmSync(path.join(staging, c.dir), { recursive: true, force: true });
      const kept = listTreeFiles(path.join(OUT, c.dir)).size;
      logSub(`Warning: ${c.dir}: asset sync failed (${String(e.message).split('\n')[0]}); keeping ${kept} committed files, will retry next run`);
      st = { unchanged: true, files: kept, failed: true, error: String(e.message).split('\n')[0] };
    }
    stats[c.dir] = st;
    if (!st.unchanged) { totalFiles += st.files; totalBytes += st.bytes || 0; }
    else totalFiles += st.files || 0;
  }
  const index = {
    version: ASSETS_VERSION,
    updatedAt: new Date().toISOString(),
    categories: Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, {
      files: v.files || 0,
      unchanged: !!v.unchanged,
      ...(v.downloaded ? { downloadedLastRun: v.downloaded } : {}),
      ...(v.pruned ? { prunedLastRun: v.pruned } : {}),
    }])),
    notes: 'media = webpack static/media (content-hashed names); models = CDN /models/<Name>.glb; sounds = CDN generatedSounds (ogg+m4a) + music; translations = CDN language JSONs; site = bloxd.io /textures/** + /videos/**. Name-keyed files are downloaded once; re-run with --refresh-assets to force a re-download.',
  };
  fs.writeFileSync(path.join(staging, 'assets.json'), JSON.stringify(index, null, 2) + '\n');
  return stats;
}

// One-line asset summary for the CHANGES.md run notes
function assetsSummaryLine(stats) {
  const part = (name, st) => `${name} ${st.files || 0}` + (st.unchanged ? '' : ` (+${st.downloaded || 0}${st.pruned ? `/-${st.pruned}` : ''})`);
  return ['- Assets: ' + ['media', 'models', 'sounds', 'site', 'translations'].map((k) => part(k, stats[k] || {})).join(' · ')];
}

// ============================================================================
// 9. README generation
// ============================================================================
function buildReadme({ sourceLabel, extractedAt, blocksArr, itemsArr }) {
  const maxBlockId = blocksArr[blocksArr.length - 1].id;
  const firstItemId = itemsArr[0].id;
  const lastItemId = itemsArr[itemsArr.length - 1].id;
  return `# Bloxd Data

Entries source: bloxd.io main bundle (${sourceLabel})
Extracted: ${extractedAt}

Block/item data is extracted by executing the registry-building code inside the bundle on the same JavaScript engine (V8) the game uses, so IDs and properties match the live game (verified against the hardcoded ID table in the bundle).
On top of the entries, this repository archives every resource the client loads outside the webpack bundles (see Assets).

## Updating

bloxd.io's main bundle is polled by the external Cloudflare Worker at https://github.com/imu31465/Bloxd-Build-Monitor/tree/main/cloudflare once per minute. It dispatches this workflow only when the bundle URL differs from \`update-state.json\`. A GitHub Actions schedule runs every 6 hours as a fallback because GitHub scheduled events are best-effort and may be delayed.
A dispatched run compares the bundle URL (its file name embeds a content hash) with \`update-state.json\`; if it changed, the data is
re-extracted and the diff is written to CHANGES.md (added/removed) and ID-CHANGES.md (ID changes). A run notes it in CHANGES.md even when the bundle changed but no entries did. README.md and the current ID-CHANGES.md are also refreshed for every successful bundle extraction, even when the extracted entries are unchanged; the previous detailed diff is kept in HISTORY.md.
Assets are re-synced in the same run; when the asset logic itself changes, \`assetsVersion\` in \`update-state.json\` is bumped and the next run re-syncs every category once, even without a new bundle.
The extraction script \`update.js\` is included at the repository root (single file, zero dependencies, Node >= 18).
Run it manually with \`node update.js\`, \`--force\` (re-extract even if unchanged), \`--skip-fetch\` (no network) or \`--refresh-assets\` (also re-download the name-keyed asset files).

## Layout

- CHANGES.md : diff produced by the most recent update (added / removed, with texture thumbnails)
- ID-CHANGES.md : ID changes from the most recent update, with texture thumbnails
- HISTORY.md : diffs from older updates, text-only (thumbnails would exceed GitHub's 512 KB render limit)
- entries.json : id↔name map for all entries (block+item) as [{id, name}] (sorted by id, contiguous 0..N)
- entries/     : one JSON per entry (file name starts with the 5-digit zero-padded ID, so name order = ID order; \`kind\` distinguishes block/item)
- textures/    : one PNG per entry where a texture is available (blocks = atlas tile upscaled 2x, items = the game's sprite; CHANGES.md and ID-CHANGES.md embed these next to entry names)
- media/       : every webpack \`static/media\` asset with its original content-hashed file name (item sprites, mob atlases, block/lifeform GLB models, wasm modules, fonts, SVG/WebP UI art, animation data)
- models/      : item models from the CDN (\`/models/<Name>.glb\`; the "static" names of the model catalogue, used by \`heldItemGlb\` and cosmetic attachables)
- sounds/      : \`generatedSounds/\` (the sound registry, both .ogg and .m4a) and \`music/\` (docs-listed tracks, .mp3) from the CDN
- translations/ : every UI translation JSON from the CDN
- site/        : files served from the site root outside the bundles: \`textures/games\` art (with the in-bundle thumbhash table), \`textures/skyBoxes\`, \`textures/dayNight\`, \`textures/charSkins\` previews (pieces, emotes, character presets, pfp components), \`textures/miscImages\`, \`videos/\` game previews
- assets.json  : per-category asset index (file counts, last-run additions)
- update-state.json : internal state for the automatic update (bundle URL/hash, asset schema version and diff counts of the last extraction)

State variants (orientation, open/closed, growth, charge, etc.) live in the same folder.
File names take the form \`00165_Furnace.meta.rot2.json\` (\`|\` in the original name replaced with \`.\`).
The \`meta\` field (rootName / rootId / metaStr) refers back to the base entry.

## Assets

Everything the bloxd.io client loads at runtime except the JS/CSS bundles (archived by [Bloxd-Build-Monitor](https://github.com/imu31465/Bloxd-Build-Monitor)):

| Source | Saved under | Keying |
|---|---|---|
| \`bloxd.io/static/media/*\` (webpack build assets) | \`media/\` | content-hashed file names — re-downloaded only when the hash changes |
| \`static{1-8}.bloxd.io/models/<Name>.glb\` (item models) | \`models/\` | name-keyed — downloaded once, \`--refresh-assets\` re-downloads |
| \`static{1-8}.bloxd.io/sounds/generatedSounds/*\` + \`sounds/music/*\` | \`sounds/\` | registry paths are content-hashed; music names come from the docs "Sounds & Music" page |
| \`static{1-8}.bloxd.io/translations/<lang>.json\` | \`translations/\` | re-fetched every run (they change independently of bundles) |
| \`bloxd.io/textures/*\`, \`bloxd.io/videos/*\` (site-root files) | \`site/\` | name-keyed — downloaded once, \`--refresh-assets\` re-downloads |

Enumeration is bundle-driven: URL modules and string literals for \`media\`, the model catalogue (names + types) for \`models\`, the generated-sound registry for \`sounds\`, the language table for \`translations\`, and the thumbhash art table + the cosmetics catalogue (evaluated on V8, like the entries) for \`site\`.
Texture packs are user content fetched from a separate GitHub repository and are not mirrored here.
Per-game wood-armour model variants (\`/models/<game>/<piece>.glb\`) are driven by server-side game metadata, cannot be enumerated from the bundle, and are not archived.

## ID Scheme

- 0 = Air (special value). 1 = Unloaded (unloaded chunk).
- Blocks: 0..${maxBlockId} / Items: ${firstItemId}..${lastItemId}
- Blocks and items share one contiguous ID space (items start at the highest block ID + 1).

## Common Fields (all entries)

| Field | Meaning |
|---|---|
| id / name / kind | Numeric ID / canonical name (for the API) / block or item |
| displayName | Display name. key=translation key, text=English display name (unresolved if lookup fails) |
| description | Description (same structure as displayName) |
| meta | State variant info {rootName, rootId, metaStr, rot, open, ...}. Null keys are removed; omitted for base entries |
| rootMetaDesc | Fully qualified variant name (e.g. "Loot Chest|meta|rot4") |
| stackable | Whether the item is stackable |

## Block Fields

| Field | Meaning |
|---|---|
| ttb | Time To Break (ms) |
| harvestType | Break type such as granule / wood / rock / cuttable |
| harvestLevel | Required tool tier |
| drops | Drops when broken (omitted = itself, null = no drops) |
| specialToolDrop | {tool, drops} special drop for a specific tool |
| specialToolBonusDrops | {tool: [{bonusDrop, probabilityOfDrop}]} bonus drops |
| textureInfo | Texture name. Array = per face. RGBA number array = solid color (e.g. Water) |
| texturePerSide | Texture assignment index for the 6 faces |
| atlasIdx | Index in the texture atlas (array for animations) |
| model | Render model such as CentreCross / rotatable / SquareSided / CustomModel |
| solid | Whether the block has collision |
| soundType | {break, place} break/place sounds |
| damage | Damage on contact (e.g. cactus) |
| stoodOnSpeedMultiplier | Movement speed multiplier while standing on the block |
| canBePlacedOver / attachedTop / slabFullBlock | Placement behavior flags |
| onMinedAura | Particle color when mined |
| kV | Door/trapdoor state -> mesh mapping |

## Item Fields

| Field | Meaning |
|---|---|
| type | Classification such as Gun / Tool / Chargeable |
| weight | Carried weight |
| damage / attackRange / secondaryDamage | Weapon damage / attack range |
| harvests / multiplier / level | Tool targets, speed multiplier, tier |
| armourReduction / knockbackReduction | Armour stats |
| eatable / eatHealAmt / afterEatenItem | Food stats |
| chargeTime / chargeStages / chargeSound | Charge behavior |
| fireRate / reloadTime / clipSize / inaccuracy* / kickback* / scopeType | Gun stats |
| fishingRodInfo / comboInfo / dashImpulse | Special action parameters |
| heldItemGlb / textureInfo | Held 3D model / texture |

## Notes

- displayName.text is resolved from the English table embedded in the bundle (all other UI languages are archived under translations/)
- atlasIdx is auxiliary info that can change with the texture pack configuration at runtime
- meta is output with null keys removed (base entries omit meta entirely)
`;
}

// Offline regression test for JSON-backed changelog labels and display metadata.
function selfTestChangelogEntryJson() {
  const assert = require('assert').strict;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bloxd-changelog-json-test-'));
  const previousDir = path.join(root, 'previous');
  const nextDir = path.join(root, 'next');
  const writeSnapshot = (dir, entries) => {
    const entryDir = path.join(dir, 'entries');
    fs.mkdirSync(entryDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'entries.json'), JSON.stringify(entries.map(({ id, name }) => ({ id, name })), null, 2));
    for (const entry of entries) {
      const filename = String(entry.id).padStart(5, '0') + '_' + sanitizeFilename(entry.name) + '.json';
      fs.writeFileSync(path.join(entryDir, filename), JSON.stringify(entry, null, 2));
    }
  };

  try {
    writeSnapshot(previousDir, [
      { id: 1, name: 'Removed Block', kind: 'block', displayName: { text: 'Old Block' } },
      { id: 41, name: 'Moved Block', kind: 'block', displayName: { text: 'Decorative Block' } },
      { id: 50, name: 'Moved Item', kind: 'item', type: 'Tool', displayName: { text: 'Example Tool' } },
    ]);
    writeSnapshot(nextDir, [
      { id: 42, name: 'Moved Block', kind: 'block', displayName: { text: 'Decorative Block' } },
      { id: 43, name: 'New Block', kind: 'block' },
      { id: 44, name: 'Deposit Seed (Copper)', kind: 'item', type: 'Resource' },
      { id: 51, name: 'Moved Item', kind: 'item', type: 'Tool', displayName: { text: 'Example Tool' } },
    ]);

    const previous = mapsFromArrays(readSnapshot(previousDir));
    const next = mapsFromArrays(readSnapshot(nextDir));
    const diff = diffNameToId(previous, next);
    const changes = changesMarkdown(diff, {
      runAt: '2026-01-01T00:00:00.000Z',
      bundleUrl: 'https://bloxd.io/test.bundle.js',
      nextSnap: next,
      prevSnap: previous,
      texIdx: new Map(),
    });
    const idChanges = idChangesMarkdown(diff, { nextSnap: next, texIdx: new Map() });

    assert.ok(changes.includes('[New Block](entries/00043_New%20Block.json) (block): **43**'));
    assert.ok(changes.includes('[Deposit Seed (Copper)](entries/00044_Deposit%20Seed%20%28Copper%29.json) (item · Resource): **44**'));
    assert.ok(changes.includes('Removed Block (block)'));
    assert.ok(idChanges.includes('[Moved Block](entries/00042_Moved%20Block.json) (block) — display: Decorative Block: 41 -> **42**'));
    assert.ok(idChanges.includes('[Moved Item](entries/00051_Moved%20Item.json) (item · Tool) — display: Example Tool: 50 -> **51**'));
    assert.ok(stripHistoryImages('[Moved Item](entries/00051_Moved%20Item.json)').includes('Moved Item'));
    console.log('Changelog JSON self-test: PASS (added, removed, block/item ID changes, JSON links, and display metadata)');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// ============================================================================
// 10. Main
// ============================================================================
async function main() {
  if (process.argv.includes('--self-test-changelog-json')) {
    selfTestChangelogEntryJson();
    return;
  }
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(`Bloxd.io data update script

Usage:
  node update.js                  check the latest bundle and update this folder if it changed
  node update.js --force          re-extract even if the bundle is the same as last time
  node update.js --skip-fetch     re-extract from the downloaded bundle (no network)
  node update.js --refresh-assets re-download name-keyed assets (models/music/site) too

Files updated: entries.json / entries/ / textures/ / media/ / models/ / sounds/ / translations/ / site/ / assets.json / README.md / CHANGES.md / ID-CHANGES.md / HISTORY.md`);
    return;
  }

  console.log('Bloxd.io data update');
  console.log('Target folder: ' + OUT);

  const prevRepoState = readRepoState(); // committed state, read before anything is touched

  // ---------- 1. Bundle ----------
  let fetchInfo = null;
  let chunkFiles = [];
  if (SKIP_FETCH) {
    logStep('Using cached bundle (--skip-fetch)');
    if (!fs.existsSync(SRC_PATH)) throw new Error('No bundle in cache. Re-run without --skip-fetch');
    logSub(`Using: ${SRC_PATH} (${(fs.statSync(SRC_PATH).size / 1e6).toFixed(1)} MB)`);
    const chunkMap = findChunkMap(fs.readFileSync(SRC_PATH, 'utf8'));
    if (chunkMap) chunkFiles = existingChunkFiles(chunkMap);
  } else {
    fetchInfo = await fetchLatestBundle();
    chunkFiles = (fetchInfo && fetchInfo.chunkFiles) || [];
  }
  const changed = fetchInfo ? fetchInfo.changed : true;
  const prevSnap = readSnapshot(OUT);
  if (!changed && !FORCE && prevSnap) {
    console.log('\nBundle is unchanged since the last run -> nothing to do (use --force to re-extract)');
    return;
  }

  const state = readState();
  const sourceLabel = fetchInfo ? fetchInfo.file : (state.lastBundleFile || path.basename(SRC_PATH));
  const extractedAt = new Date().toISOString();

  // ---------- 2. Extraction ----------
  logStep('Parsing the bundle and extracting registries');
  const { modules, mainSrc, chunkSrcs } = await loadModuleTable(SRC_PATH, chunkFiles);
  const itemNs = findItemTranslations([mainSrc, ...chunkSrcs]);
  if (itemNs) logSub(`English translation table: ${Object.keys(itemNs).length} keys`);
  else logSub('Warning: English translation table not found (displayName/description omitted)');

  const extractor = createExtractor(mainSrc, modules, chunkSrcs);
  logSub(`webpack modules: ${Object.keys(extractor.modules).length}`);
  const block = extractor.loadBlockRegistry();
  const blockRegistry = block.registry;
  const maxBlockId = extractor.registryMaxId(blockRegistry);
  const item = extractor.loadItemRegistries(maxBlockId, block.id, blockRegistry);
  logSub(`Blocks: module #${block.id} (max ID ${maxBlockId}) / Items: module #${item.id}`);

  const blockInstances = [];
  const blocksWithAir = [];
  for (let id = 0; id <= maxBlockId; id++) {
    const inst = blockRegistry[id];
    if (inst && typeof inst.name === 'string') { blockInstances.push(inst); blocksWithAir.push(inst); }
    else if (id === 0) blocksWithAir.push({ id: 0, name: 'Air' });
  }
  const items = [];
  for (const key of Object.keys(item.itemRegistry)) {
    if (/^\d+$/.test(key)) continue;
    const inst = item.itemRegistry[key];
    if (!inst || typeof inst !== 'object') continue;
    items.push(inst);
  }
  items.sort((a, b) => a.id - b.id);
  logSub(`Blocks ${blocksWithAir.length} (+Air) / Items ${items.length}`);

  // ---------- 3. Integrity checks ----------
  logStep('Integrity checks');
  const problems = integrityCheck(blocksWithAir, items, item.unified);
  extractor.validateAgainstHardcodedMap(Object.fromEntries(blocksWithAir.map((b) => [b.name, b.id])));
  if (problems.length) throw new Error('Integrity check failed:\n  ' + problems.join('\n  '));
  logSub('IDs/names: OK (no duplicates, contiguous)');

  // ---------- 4. Write to staging ----------
  logStep('Writing per-entry JSON (temp folder)');
  stabilizeMinifiedProps([...blockInstances, ...items], OUT);
  fs.rmSync(STAGING, { recursive: true, force: true });
  fs.mkdirSync(STAGING, { recursive: true });
  const staged = writeStagedData(STAGING, blockInstances, blocksWithAir, items, itemNs);
  logSub(`${staged.n} files total`);

  // ---------- 4b. Compare entry data before rebuilding textures ----------
  // A bundle can change while the extracted game data stays byte-for-byte identical.
  // Re-rendering thousands of PNGs in that case used to consume the whole Actions window,
  // even though no entry could reference a different texture. Keep the committed texture
  // tree untouched unless an entry/ID/property actually changed.
  const prevMaps = mapsFromArrays(prevSnap);
  const nextMaps = mapsFromArrays({ entries: staged.entriesArr, dir: STAGING });
  const diff = diffNameToId(prevMaps, nextMaps);
  const s = diff.summary;
  const isZeroDiff = !diff.firstRun && !s.added && !s.removed && !s.idChanged;
  const entryFilesChanged = countChangedEntryFiles(STAGING, OUT);
  const countPngs = (d) => {
    try { return fs.readdirSync(d).filter((f) => f.endsWith('.png')).length; } catch (_) { return 0; }
  };
  const prevTexDir = path.join(OUT, 'textures');
  const prevTexCount = countPngs(prevTexDir);
  let texIdx = null;
  let keepTextures = false;

  if (!diff.firstRun && isZeroDiff && entryFilesChanged === 0 && prevTexCount > 0) {
    logSub(`Entry records unchanged; reusing all ${prevTexCount} committed textures without re-rendering`);
  } else {
    try {
      texIdx = await writeTextures(STAGING, chunkSrcs, blockInstances, items, prevTexDir);
    } catch (e) {
      logSub(`Warning: texture generation skipped (${String(e.message).split('\n')[0]})`);
    }

    // Safety net: a game update that breaks texture extraction must not wipe the committed
    // set (that is how the CHANGES.md images went 404). When this run rendered almost
    // nothing while the repo already carries a full set, keep the committed files and index
    // the change log against them instead of swapping in the broken set.
    const stagedTexCount = countPngs(path.join(STAGING, 'textures'));
    if (prevTexCount >= 200 && stagedTexCount < prevTexCount * 0.5) {
      logSub(`Warning: only ${stagedTexCount} textures rendered (committed set: ${prevTexCount}); keeping the committed textures/ folder`);
      fs.rmSync(path.join(STAGING, 'textures'), { recursive: true, force: true });
      keepTextures = true;
      // Re-index the kept files so CHANGES.md / ID-CHANGES.md only reference PNGs that exist.
      const keptByName = new Map();
      for (const f of fs.readdirSync(prevTexDir)) {
        const sfx = f.replace(/^\d+_/, '');
        if (f.endsWith('.png') && sfx && sfx !== f && !keptByName.has(sfx)) keptByName.set(sfx, f);
      }
      texIdx = new Map();
      for (const inst of [...blocksWithAir, ...items]) {
        const f = keptByName.get(sanitizeFilename(inst.name) + '.png');
        if (f) texIdx.set(inst.name, f);
      }
    }
  }

  // ---------- 4c. Assets (media / models / sounds / translations / site) ----------
  let assetStats = null;
  try {
    assetStats = await syncAssets(STAGING, extractor, chunkSrcs);
  } catch (e) {
    // Asset sync as a whole failed (per-category failures are isolated inside
    // syncAssets). Still commit the extracted entries: blocking them on a CDN
    // asset error left the data stuck on an old bundle for days. The committed
    // asset categories stay untouched and assetsPending (below) makes the next
    // run retry the asset sync against the same bundle.
    for (const d of ['media', 'models', 'sounds', 'translations', 'site']) {
      fs.rmSync(path.join(STAGING, d), { recursive: true, force: true });
    }
    fs.rmSync(path.join(STAGING, 'assets.json'), { force: true });
    logSub(`Warning: asset sync failed (${String(e.message).split('\n')[0]}); committing entries anyway, assets will retry next run`);
    assetStats = { _allFailed: { failed: true, error: String(e.message).split('\n')[0] } };
  }
  const assetFailures = assetStats
    ? Object.entries(assetStats).filter(([, v]) => v && v.failed).map(([k, v]) => ({ category: k, error: v.error || 'failed' }))
    : [];

  // ---------- 5. ID/name map + README + CHANGES ----------
  logStep('Building the id/name map, README, and diff');
  const readme = buildReadme({ sourceLabel, extractedAt, blocksArr: staged.blocksArr, itemsArr: staged.itemsArr });
  fs.writeFileSync(path.join(STAGING, 'README.md'), readme);

  const info = bundleInfo(fetchInfo); // current bundle {url, file, sha256, hash8}
  const existingChanges = fs.existsSync(path.join(OUT, 'CHANGES.md'))
    ? fs.readFileSync(path.join(OUT, 'CHANGES.md'), 'utf8')
    : null;
  const md = changesMarkdown(diff, {
    runAt: extractedAt,
    bundleUrl: info ? `${info.url}` : null,
    bundleHash8: info ? info.hash8 : null,
    prevSnap: prevMaps,
    nextSnap: nextMaps,
    existing: existingChanges,
    entryFilesChanged,
    texIdx,
    assetsLine: assetStats ? assetsSummaryLine(assetStats) : null,
  });
  if (assetStats) {
    // the status-note path (zero entry diff) also reports what the asset sync did
    logSub('Asset summary: ' + assetsSummaryLine(assetStats)[0].replace('- Assets: ', ''));
  }
  fs.writeFileSync(path.join(STAGING, 'CHANGES.md'), md);
  fs.writeFileSync(path.join(STAGING, 'ID-CHANGES.md'), idChangesMarkdown(diff, {
    runAt: extractedAt,
    bundleUrl: info ? `${info.url}` : null,
    nextSnap: nextMaps,
    texIdx,
  }));

  // HISTORY.md: move the previous runs out of CHANGES.md / ID-CHANGES.md (GitHub renders only files < 512 KB)
  const existingHistory = fs.existsSync(path.join(OUT, 'HISTORY.md'))
    ? fs.readFileSync(path.join(OUT, 'HISTORY.md'), 'utf8')
    : null;
  const existingIdChanges = fs.existsSync(path.join(OUT, 'ID-CHANGES.md'))
    ? fs.readFileSync(path.join(OUT, 'ID-CHANGES.md'), 'utf8')
    : null;
  fs.writeFileSync(path.join(STAGING, 'HISTORY.md'), historyMarkdown(existingChanges, existingIdChanges, existingHistory));
  if (diff.firstRun) logSub('No baseline (first extraction)');
  else if (isZeroDiff) logSub(`Bundle changed but entries are unchanged -> CHANGES.md gets a status note only` + (entryFilesChanged ? ` (${entryFilesChanged} entry files have property updates)` : ''));
  else logSub(`Diff: added ${s.added} / removed ${s.removed} / ID changed ${s.idChanged}`);

  // ---------- 6. Swap in ----------
  logStep('Swapping in the data');
  // Keep bundle metadata current even when the extracted registry is identical.
  // --skip-fetch has no live bundle URL, so it must not overwrite the last known bundle references.
  const swapTargets = ['entries', 'entries.json', 'CHANGES.md'];
  if (fs.existsSync(path.join(STAGING, 'textures'))) swapTargets.push('textures');
  for (const d of ['media', 'models', 'sounds', 'translations', 'site']) {
    if (fs.existsSync(path.join(STAGING, d))) swapTargets.push(d);
  }
  if (fs.existsSync(path.join(STAGING, 'assets.json'))) swapTargets.push('assets.json');
  if (!SKIP_FETCH) {
    swapTargets.push('README.md', 'ID-CHANGES.md');
  } else if (!isZeroDiff) {
    swapTargets.push('ID-CHANGES.md');
  }
  // Archive the previous latest diff only for a real content change or a new bundle, not for --force alone.
  if (!isZeroDiff || entryFilesChanged || (fetchInfo && fetchInfo.changed)) {
    swapTargets.push('HISTORY.md');
  }
  for (const a of swapTargets) {
    if (keepTextures && a === 'textures') { logSub('Kept: textures (committed set preserved)'); continue; }
    const dst = path.join(OUT, a);
    fs.rmSync(dst, { recursive: true, force: true });
    fs.renameSync(path.join(STAGING, a), dst);
    logSub(`Updated: ${a}`);
  }
  // Delete legacy layout files if present and migrate to the unified format
  for (const a of ['blocks', 'items', 'blocks.json', 'items.json']) {
    const dst = path.join(OUT, a);
    if (fs.existsSync(dst)) { fs.rmSync(dst, { recursive: true, force: true }); logSub(`Deleted legacy: ${a}`); }
  }
  fs.rmSync(STAGING, { recursive: true, force: true });

  try {
    const st = readState();
    st.lastRunAt = extractedAt;
    st.lastExtract = { blocks: staged.blocksArr.length, items: staged.itemsArr.length, files: staged.n };
    writeState(st);
  } catch (_) {}

  // This committed state is the Cloudflare Worker's durable notification signal.
  // Fail the workflow rather than silently losing an Entries notification.
  writeRepoState({
    assetsVersion: ASSETS_VERSION,
    lastBundle: {
      file: info ? info.file : null,
      url: info ? info.url : null,
      sha256: info ? info.sha256 : null,
    },
    lastDiff: {
      firstRun: !!diff.firstRun,
      prevCount: s.prevCount,
      nextCount: s.nextCount,
      added: s.added,
      removed: s.removed,
      idChanged: s.idChanged,
      entryFilesChanged: entryFilesChanged || 0,
    },
    lastRunAt: extractedAt,
    ...(assetFailures.length ? { assetsPending: true, assetFailures } : {}),
  });

  // Optional JSON summary for CI (not written unless the caller sets the env var)
  if (process.env.BLOXD_UPDATE_OUT) {
    try {
      fs.writeFileSync(process.env.BLOXD_UPDATE_OUT, JSON.stringify({
        runAt: extractedAt,
        firstRun: !!diff.firstRun,
        prevCount: s.prevCount,
        nextCount: s.nextCount,
        added: s.added,
        removed: s.removed,
        idChanged: s.idChanged,
        entryFilesChanged: entryFilesChanged || 0,
        assets: assetStats ? Object.fromEntries(Object.entries(assetStats).map(([k, v]) => [k, {
          files: v.files || 0,
          unchanged: !!v.unchanged,
          downloaded: v.downloaded || 0,
          pruned: v.pruned || 0,
        }])) : null,
        assetFailures,
        bundleChanged: !!(fetchInfo && fetchInfo.changed),
        bundle: {
          url: info ? info.url : null,
          file: info ? info.file : null,
          hash8: info ? info.hash8 : null,
          sha256: info ? info.sha256 : null,
        },
      }, null, 2));
    } catch (_) {}
  }

  console.log('\n==========================================');
  console.log(`Done: blocks ${staged.blocksArr.length} / items ${staged.itemsArr.length} / per-entry JSON ${staged.n}`);
  console.log(diff.firstRun ? 'Diff vs previous: (first extraction)' : `Diff vs previous: added ${s.added} / removed ${s.removed} / ID changed ${s.idChanged}`);
  console.log(`Elapsed: ${elapsed()}`);
  console.log('==========================================');
}

main().then(() => {
  // Harness stubs / keep-alive sockets can hold the event loop open long
  // after the update is done (observed: Done printed, process still alive
  // 15 minutes later). Exit explicitly so CI commits promptly.
  process.exit(0);
}).catch((e) => {
  try { fs.rmSync(STAGING, { recursive: true, force: true }); } catch (_) {}
  console.error(`\n[update] failed: ${e.message}`);
  process.exit(1);
});
