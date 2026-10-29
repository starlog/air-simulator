// Render-test harness for the Protocol Server GUI (packages/protocol-server/client/src).
//
// A page (or any exported component) is bundled with esbuild together with react / react-dom/client
// (one bundle -> one React instance), imported from a temp file and rendered into a happy-dom document
// whose window, document, navigator, location, localStorage, matchMedia, ... are registered as globals.
// Network access goes through the `fetch` function given to renderPage (see fixtureFetch) and the run
// event stream through a fake EventSource driven by r.sse(runId).emit(type, data).
//
// Every console.error, uncaught/caught React error, unhandled rejection and unmatched fixture request is
// collected in r.errors; assertNoErrors(r) fails the test when any was reported, and r.waitFor() fails
// fast as soon as one is reported. Rendering a server object as a React child (React error #31) is
// therefore always a test failure.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { format } from 'node:util';
import { Window } from 'happy-dom';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** Client source root (packages/protocol-server/client/src). */
export const CLIENT_SRC = resolve(here, '../../client/src');
/** Recorded server responses (see record-fixtures.mjs). */
export const FIXTURES_DIR = resolve(here, 'fixtures');

const I18N = join(CLIENT_SRC, 'i18n.js');
const NODE_MODULES = dirname(dirname(require.resolve('react/package.json')));
const DEFAULT_TIMEOUT = 3000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Fixtures

/**
 * Reads a recorded fixture file ({ _recorded, body }) from test/client/fixtures.
 * @param {string} name File name without .json (e.g. 'run') or with it.
 * @returns {{ _recorded: object, body: any }} A fresh deep copy (safe to modify).
 */
export function loadFixture(name) {
  const file = join(FIXTURES_DIR, name.endsWith('.json') ? name : `${name}.json`);
  // Read through require.cache-free JSON parsing so every caller gets its own copy.
  return JSON.parse(JSON.stringify(require(file)));
}

/** Deep copy of a JSON value (for deriving extra rows from recorded ones). */
export const clone = (v) => JSON.parse(JSON.stringify(v));

const SPEC_KEYS = new Set(['status', 'body', 'headers', 'query', '_recorded']);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
/** { status?, body, headers?, query? } (a recorded fixture file { _recorded, body } qualifies too). */
const isSpec = (v) => isPlainObject(v) && 'body' in v && Object.keys(v).every((k) => SPEC_KEYS.has(k));

function decodePath(p) {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

/** Order-insensitive canonical form of a query string. */
function canonicalQuery(qs) {
  const params = [...new URLSearchParams(qs)].map(([k, v]) => `${k}=${v}`);
  params.sort();
  return params.join('&');
}

function jsonResponse(status, body, headers = {}) {
  if (status === 204 || body === undefined) return new Response(null, { status, headers });
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** Error for a request no fixture matches (recorded as a test error by the harness). */
export class UnmatchedRequestError extends Error {
  constructor(method, url, known) {
    super(`fixtureFetch: no fixture for ${method} ${url}\n  known fixtures:\n    ${known.join('\n    ') || '(none)'}`);
    this.name = 'UnmatchedRequestError';
    this.code = 'FIXTURE_UNMATCHED';
  }
}

/**
 * Builds a fetch(url, init) -> Promise<Response> from recorded responses.
 *
 * Keys are 'METHOD /path' or 'METHOD /path?query' (paths compared URL-decoded):
 *   - without '?': matches requests without a query string (or any query when the value has a `query` predicate);
 *   - with '?a=1&b=2': the request query must contain exactly these parameters (any order);
 *   - with '?*': any query string.
 * Values:
 *   - recorded JSON (served with status 200), or a fixture file { _recorded, body } (its body, 200);
 *   - { status, body, headers?, query?: (URLSearchParams, req) => boolean };
 *   - a Response;
 *   - a function (req) => any of the above (sync or async), req = { method, url, path, query, body, init }.
 * Unmatched requests reject with UnmatchedRequestError (which the harness records as a test error).
 * @param {Record<string, any>} map
 * @returns {(url: string, init?: RequestInit) => Promise<Response>}
 */
export function fixtureFetch(map) {
  const routes = Object.entries(map).map(([key, value]) => {
    const m = /^([A-Za-z]+)\s+(\S+)$/.exec(key.trim());
    if (!m) throw new Error(`fixtureFetch: bad key "${key}" (expected "METHOD /path[?query]")`);
    const target = m[2];
    const qi = target.indexOf('?');
    const path = decodePath(qi < 0 ? target : target.slice(0, qi));
    const qs = qi < 0 ? null : target.slice(qi + 1);
    return { key, method: m[1].toUpperCase(), path, anyQuery: qs === '*', query: qs === null || qs === '*' ? null : canonicalQuery(qs), value };
  });

  const resolveValue = async (value, req) => {
    let v = value;
    if (typeof v === 'function') v = await v(req);
    if (v instanceof Response) return v;
    if (isSpec(v)) return jsonResponse(v.status ?? 200, v.body, v.headers);
    return jsonResponse(200, v);
  };

  return async function fetchFixture(url, init = {}) {
    const method = String(init.method || 'GET').toUpperCase();
    const u = new URL(String(url), 'http://localhost');
    const path = decodePath(u.pathname);
    const query = canonicalQuery(u.search.slice(1));
    let body = init.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // raw text body
      }
    }
    const req = { method, url: String(url), path, query: u.searchParams, body, init };
    for (const r of routes) {
      if (r.method !== method || r.path !== path) continue;
      const predicate = isSpec(r.value) && typeof r.value.query === 'function' ? r.value.query : null;
      if (predicate) {
        if (!predicate(u.searchParams, req)) continue;
      } else if (!r.anyQuery && (r.query ?? '') !== query) {
        continue;
      }
      return resolveValue(r.value, req);
    }
    throw new UnmatchedRequestError(method, String(url), routes.map((r) => r.key));
  };
}

// ---------------------------------------------------------------------------------------------
// Browser environment (one happy-dom window per test process, reset for every render)

let env = null;
/** The render currently mounted (errors, fetch and EventSources are routed to it). */
let active = null;

class FakeResizeObserver {
  constructor(cb) {
    this.cb = cb;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

/** EventSource stand-in: instances are registered and driven by r.sse(runId). */
class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  constructor(url) {
    this.url = String(url);
    this.readyState = FakeEventSource.CONNECTING;
    this.withCredentials = false;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.listeners = new Map();
    const m = /\/runs\/([^/?#]+)\/stream/.exec(this.url);
    this.runId = m ? decodePath(m[1]) : null;
    const owner = active;
    this.owner = owner;
    if (owner) owner.sources.push(this);
    // Connects asynchronously like a real EventSource (inside the act() scope of the render).
    queueMicrotask(() => {
      if (this.readyState === FakeEventSource.CONNECTING) this.dispatch('open');
    });
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }

  /** Delivers an event: 'open' / 'error' / any named event (data is JSON-encoded unless a string). */
  dispatch(type, data) {
    if (this.readyState === FakeEventSource.CLOSED) return;
    if (type === 'open') this.readyState = FakeEventSource.OPEN;
    const ev = { type, target: this, currentTarget: this, lastEventId: '' };
    if (type !== 'open' && type !== 'error') ev.data = typeof data === 'string' ? data : JSON.stringify(data ?? null);
    const prop = this[`on${type}`];
    if (typeof prop === 'function') prop.call(this, ev);
    for (const fn of [...(this.listeners.get(type) || [])]) fn.call(this, ev);
  }
}

/** MessageChannel whose ports deliver messages with setImmediate (no ref'd native handles). */
class ImmediateMessageChannel {
  constructor() {
    const make = () => ({
      onmessage: null,
      peer: null,
      closed: false,
      postMessage(data) {
        const peer = this.peer;
        setImmediate(() => {
          if (!peer.closed && typeof peer.onmessage === 'function') peer.onmessage({ data, target: peer });
        });
      },
      start() {},
      close() {
        this.closed = true;
      },
      addEventListener(type, fn) {
        if (type === 'message') this.onmessage = fn;
      },
      removeEventListener() {},
    });
    this.port1 = make();
    this.port2 = make();
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}

/**
 * Minimal layout emulation (happy-dom does not lay out): an element is as wide as the viewport and as tall
 * as its computed pixel height, else as tall as the viewport. Enough for scroll containers measured by
 * @tanstack/react-virtual (which renders nothing for a 0px viewport) and for width-dependent widgets.
 */
function installLayout(window) {
  const size = (el) => {
    let width = window.innerWidth;
    let height = window.innerHeight;
    try {
      const cs = window.getComputedStyle(el);
      if (/^\d+(\.\d+)?px$/.test(cs.width)) width = parseFloat(cs.width);
      if (/^\d+(\.\d+)?px$/.test(cs.height)) height = parseFloat(cs.height);
    } catch {
      // keep the viewport size
    }
    return { width, height };
  };
  const proto = window.Element.prototype;
  proto.getBoundingClientRect = function getBoundingClientRect() {
    const { width, height } = size(this);
    return { x: 0, y: 0, top: 0, left: 0, width, height, right: width, bottom: height, toJSON() { return this; } };
  };
  const define = (name, pick) => Object.defineProperty(window.HTMLElement.prototype, name, {
    configurable: true,
    get() {
      return pick(size(this));
    },
  });
  define('offsetWidth', (s) => s.width);
  define('offsetHeight', (s) => s.height);
  define('clientWidth', (s) => s.width);
  define('clientHeight', (s) => s.height);
}

function defineGlobal(name, value) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: true });
}

function installEnvironment() {
  if (env) return env;
  const window = new Window({
    url: 'http://localhost/',
    width: 1920,
    height: 1080,
    settings: {
      disableJavaScriptFileLoading: true,
      disableJavaScriptEvaluation: true,
      disableCSSFileLoading: true,
      navigator: { userAgent: 'airsim-render-test' },
    },
  });
  const { document } = window;

  const raf = (cb) => setTimeout(() => cb(performance.now()), 16);
  const caf = (id) => clearTimeout(id);
  const windowFetch = (url, init) => {
    if (!active) return Promise.reject(new Error(`fetch outside of a render: ${url}`));
    return active.fetch(url, init);
  };
  Object.assign(window, {
    ResizeObserver: FakeResizeObserver,
    EventSource: FakeEventSource,
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    fetch: windowFetch,
    confirm: () => true,
    alert: () => {},
    scrollTo: () => {},
  });

  defineGlobal('window', window);
  defineGlobal('self', window);
  defineGlobal('document', document);
  defineGlobal('navigator', window.navigator);
  defineGlobal('location', window.location);
  defineGlobal('history', window.history);
  defineGlobal('localStorage', window.localStorage);
  defineGlobal('sessionStorage', window.sessionStorage);
  defineGlobal('matchMedia', window.matchMedia.bind(window));
  defineGlobal('getComputedStyle', window.getComputedStyle.bind(window));
  defineGlobal('requestAnimationFrame', raf);
  defineGlobal('cancelAnimationFrame', caf);
  defineGlobal('ResizeObserver', FakeResizeObserver);
  defineGlobal('EventSource', FakeEventSource);
  defineGlobal('fetch', windowFetch);
  // React's act() queues tasks through MessageChannel in a bundled (non-CommonJS) build; Node's ports keep
  // the event loop alive forever once onmessage is set. A setImmediate-based channel behaves the same
  // for React and lets the test process exit.
  defineGlobal('MessageChannel', ImmediateMessageChannel);
  // DOM constructors the client or React may reference as bare globals. Node's own Event/EventTarget/
  // URL/AbortController/Response stay untouched.
  for (const name of [
    'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLFormElement',
    'HTMLAnchorElement', 'HTMLButtonElement', 'HTMLIFrameElement', 'SVGElement', 'Text', 'Comment', 'DocumentFragment',
    'Document', 'MutationObserver', 'DOMParser', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'InputEvent', 'UIEvent',
    'PointerEvent', 'WheelEvent', 'Range', 'Selection', 'getSelection', 'screen', 'CSSStyleDeclaration', 'IntersectionObserver',
  ]) {
    if (name in globalThis) continue;
    const v = window[name];
    if (v !== undefined) defineGlobal(name, typeof v === 'function' && name === 'getSelection' ? v.bind(window) : v);
  }
  if (typeof globalThis.IntersectionObserver === 'undefined') {
    defineGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  }
  installLayout(window);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.IS_REACT_ACT_ENVIRONMENT = true;

  // Error capture (routed to the active render).
  const originalConsoleError = console.error;
  console.error = (...args) => {
    if (active) active.record('console.error', format(...args), args.find((a) => a instanceof Error));
    else originalConsoleError(...args);
  };
  window.addEventListener('error', (ev) => active?.record('window.error', ev?.error?.message || ev?.message || 'error', ev?.error));
  const onUncaught = (err) => {
    if (active) active.record('uncaught', err?.message || String(err), err);
    else throw err;
  };
  const onRejection = (reason) => {
    if (active) active.record('unhandled-rejection', reason?.message || String(reason), reason);
    else throw reason;
  };
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);

  const tmp = mkdtempSync(join(tmpdir(), 'airsim-render-'));
  process.on('exit', () => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  env = { window, document, tmp, bundles: new Map(), seq: 0 };
  return env;
}

// ---------------------------------------------------------------------------------------------
// Bundling

function resolveEntry(entry) {
  if (isAbsolute(entry)) return entry;
  const rel = entry.replace(/^\.\//, '');
  return resolve(CLIENT_SRC, rel);
}

async function loadBundle(entryAbs) {
  const e = installEnvironment();
  if (!e.bundles.has(entryAbs)) {
    e.bundles.set(entryAbs, (async () => {
      const esbuild = require('esbuild');
      const contents = [
        "import * as React from 'react';",
        "import { createRoot } from 'react-dom/client';",
        `import * as i18n from ${JSON.stringify(I18N)};`,
        `import * as Page from ${JSON.stringify(entryAbs)};`,
        'export { React, createRoot, i18n, Page };',
      ].join('\n');
      const result = await esbuild.build({
        stdin: { contents, resolveDir: CLIENT_SRC, sourcefile: 'render-entry.jsx', loader: 'jsx' },
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        jsx: 'automatic',
        loader: { '.css': 'empty' },
        define: { 'process.env.NODE_ENV': '"development"', global: 'globalThis' },
        // Entries outside client/src (e.g. temp test components) still resolve the same react/react-dom.
        nodePaths: [NODE_MODULES],
        logLevel: 'silent',
      });
      e.seq += 1;
      const file = join(e.tmp, `bundle-${e.seq}.mjs`);
      writeFileSync(file, result.outputFiles[0].text);
      return import(pathToFileURL(file).href);
    })());
  }
  return e.bundles.get(entryAbs);
}

// ---------------------------------------------------------------------------------------------
// Rendering

function visibleText(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue || '';
  if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return '';
  const tag = node.tagName;
  if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'TEMPLATE') return '';
  let out = '';
  for (const child of node.childNodes) out += visibleText(child);
  return out;
}

function nativeSetter(el, prop) {
  let proto = Object.getPrototypeOf(el);
  while (proto) {
    const d = Object.getOwnPropertyDescriptor(proto, prop);
    if (d?.set) return d.set;
    proto = Object.getPrototypeOf(proto);
  }
  return null;
}

/** Formats r.errors for assertion messages. */
export function formatErrors(errors) {
  return errors.map((e, i) => `  ${i + 1}. [${e.kind}] ${e.message}`.replace(/\n/g, '\n     ')).join('\n');
}

/**
 * Renders an exported component of a client module.
 * @param {string} entry Module path, absolute or relative to client/src (e.g. 'pages/ImagesPage.jsx').
 * @param {{ exportName?: string, props?: object, hash?: string, fetch?: Function, width?: number, height?: number,
 *   lang?: 'ko'|'en', strict?: boolean, storage?: Record<string,string> }} [opts]
 * @returns {Promise<RenderResult>}
 */
export async function renderPage(entry, opts = {}) {
  const {
    exportName = 'default',
    props = {},
    hash = '#/',
    fetch: fetchImpl,
    width = 1920,
    height = 1080,
    lang = 'ko',
    strict = true,
    storage = {},
  } = opts;
  const e = installEnvironment();
  if (active) throw new Error('renderPage: another render is still mounted; call unmount() first');
  const mod = await loadBundle(resolveEntry(entry));
  const { React, createRoot, i18n, Page } = mod;
  const Component = Page[exportName];
  if (typeof Component !== 'function' && typeof Component !== 'object') {
    throw new Error(`renderPage: ${entry} has no export "${exportName}" (exports: ${Object.keys(Page).join(', ')})`);
  }
  const { window, document } = e;
  const act = (fn) => React.act(fn);

  // Fresh document state.
  window.happyDOM.setViewport({ width, height });
  window.happyDOM.setURL(`http://localhost/${hash.startsWith('#') ? hash : `#${hash}`}`);
  window.localStorage.clear();
  for (const [k, v] of Object.entries(storage)) window.localStorage.setItem(k, v);
  document.body.innerHTML = '';
  const container = document.createElement('div');
  container.id = 'root';
  document.body.appendChild(container);

  const errors = [];
  const requests = [];
  const sources = [];
  const seen = new Set();
  const record = (kind, message, error) => {
    if (error && typeof error === 'object') {
      if (seen.has(error)) return;
      seen.add(error);
    }
    errors.push({ kind, message: String(message), error });
  };

  const userFetch = fetchImpl || fixtureFetch({});
  const state = {
    record,
    sources,
    async fetch(url, init = {}) {
      requests.push({ method: String(init.method || 'GET').toUpperCase(), url: String(url), body: init.body });
      try {
        return await userFetch(url, init);
      } catch (err) {
        record(err?.code === 'FIXTURE_UNMATCHED' ? 'fetch-unmatched' : 'fetch', err?.message || String(err), err);
        throw err;
      }
    },
  };
  active = state;

  const root = createRoot(container, {
    onUncaughtError: (err, info) => record('react-uncaught', `${err?.message || err}${info?.componentStack ? `\n${info.componentStack.trim().split('\n').slice(0, 6).join('\n')}` : ''}`, err),
    onCaughtError: (err) => record('react-caught', err?.message || String(err), err),
    onRecoverableError: (err) => record('react-recoverable', err?.message || String(err), err),
  });

  const guard = async (fn) => {
    try {
      await act(fn);
    } catch (err) {
      const list = err instanceof AggregateError ? err.errors : [err];
      for (const x of list) record('react-act', x?.message || String(x), x);
    }
  };

  await guard(async () => {
    if (i18n.getLanguage() !== lang) i18n.setLanguage(lang);
    let el = React.createElement(Component, props);
    if (strict) el = React.createElement(React.StrictMode, null, el);
    root.render(el);
  });

  let mounted = true;
  const resolveTarget = (target) => {
    const el = typeof target === 'string' ? document.body.querySelector(target) : target;
    if (!el) throw new Error(`no element for ${typeof target === 'string' ? `selector "${target}"` : String(target)}`);
    return el;
  };
  const text = () => visibleText(container).replace(/\s+/g, ' ').trim();

  /** @typedef {object} RenderResult */
  const r = {
    container,
    window,
    document,
    errors,
    requests,
    act,
    text,
    /** Visible text of an element (style/script content excluded, whitespace collapsed). */
    textOf: (el) => visibleText(el).replace(/\s+/g, ' ').trim(),
    query: (sel) => document.body.querySelector(sel),
    queryAll: (sel) => [...document.body.querySelectorAll(sel)],
    /** First element matching `selector` whose visible text equals (string) or matches (RegExp) `match`. */
    byText(match, selector = 'button, a, label, summary, [role=row], [role=tab], h1, h2, h3, li, span, div, code, dd, dt') {
      const test = (s) => (match instanceof RegExp ? match.test(s) : s === match);
      return r.queryAll(selector).find((el) => test(r.textOf(el))) || null;
    },
    async click(target) {
      const el = resolveTarget(target);
      await guard(async () => {
        el.click();
      });
    },
    /** Sets the value of an input/textarea/select like a user and fires input + change. */
    async type(target, value) {
      const el = resolveTarget(target);
      await guard(async () => {
        const setter = nativeSetter(el, 'value');
        if (setter) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new window.Event('input', { bubbles: true }));
        el.dispatchEvent(new window.Event('change', { bubbles: true }));
      });
    },
    /** Runs pending effects/timers for `ms` inside act(). */
    async flush(ms = 0) {
      await guard(async () => {
        await sleep(ms);
      });
    },
    /**
     * Polls `fn` (inside act) until it neither throws nor returns false/null; fails fast when the page
     * reported an error, and with the page text on timeout.
     */
    async waitFor(fn, { timeout = DEFAULT_TIMEOUT, interval = 10 } = {}) {
      const deadline = Date.now() + timeout;
      for (;;) {
        if (errors.length) throw new Error(`waitFor: the page reported errors:\n${formatErrors(errors)}`);
        let last;
        let failure = null;
        try {
          last = fn();
          if (last !== false && last !== null) return last;
        } catch (err) {
          failure = err;
        }
        if (Date.now() > deadline) {
          const why = failure ? failure.message : `condition returned ${String(last)}`;
          throw new Error(`waitFor timed out after ${timeout} ms: ${why}\n--- page text ---\n${text().slice(0, 1500)}`);
        }
        await guard(async () => {
          await sleep(interval);
        });
      }
    },
    /** Fake run event stream: emit(type, data), open(), error(); `sources` lists the live EventSources. */
    sse(runId) {
      const live = () => sources.filter((s) => s.readyState !== FakeEventSource.CLOSED && (runId === undefined || s.runId === String(runId)));
      const send = async (type, data) => {
        const list = live();
        if (!list.length) {
          throw new Error(`sse(${runId ?? ''}): no open EventSource${sources.length ? ` (seen: ${sources.map((s) => s.url).join(', ')})` : ''}`);
        }
        await guard(async () => {
          for (const s of list) s.dispatch(type, data);
        });
      };
      return {
        get sources() {
          return live();
        },
        emit: (type, data) => send(type, data),
        open: () => send('open'),
        error: () => send('error'),
      };
    },
    async unmount() {
      if (!mounted) return;
      mounted = false;
      await guard(async () => {
        root.unmount();
      });
      for (const s of sources) s.close();
      container.remove();
      if (active === state) active = null;
    },
  };
  return r;
}

/**
 * Renders a named export of a client module (shorthand for renderPage with exportName/props).
 * @param {string} entry
 * @param {string} exportName
 * @param {object} [props]
 * @param {object} [opts] renderPage options.
 */
export function renderComponent(entry, exportName, props = {}, opts = {}) {
  return renderPage(entry, { ...opts, exportName, props });
}

/**
 * Fails when the render reported any console.error, uncaught error or unmatched request.
 * @param {{ errors: Array<{ kind: string, message: string }> }} r
 */
export function assertNoErrors(r) {
  if (r.errors.length) {
    assert.fail(`${r.errors.length} error(s) reported while rendering:\n${formatErrors(r.errors)}`);
  }
}
