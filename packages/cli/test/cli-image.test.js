import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable, Writable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { main } from '../bin/airsim.js';
import { createApi } from '../src/api.js';
import { createDockerLocal } from '../src/docker-local.js';

const ID = 'sha256:' + 'a'.repeat(64);
let server, base, state;

const sink = () => {
  let s = '';
  const w = new Writable({ write(c, _e, cb) { s += c; cb(); } });
  w.text = () => s;
  return w;
};

function fakeRunner({ os = 'linux', arch = 'arm64', id = ID } = {}) {
  const calls = [];
  return {
    calls,
    async exec(args) {
      calls.push(args);
      return JSON.stringify([{ Id: id, Os: os, Architecture: arch, Size: 1000 }]);
    },
    spawn(args) {
      calls.push(args);
      return Readable.from([Buffer.from('fake-tar-content-'.repeat(50))]);
    },
  };
}

before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      state.requests.push({ method: req.method, path: u.pathname, query: u.search, headers: req.headers, body });
      if (u.pathname === '/api/sim/me') return send(200, { server: { platform: state.platform } });
      if (req.method === 'HEAD' && u.pathname.startsWith('/api/sim/images/by-id/')) return send(state.exists ? 200 : 404);
      if (req.method === 'PUT' && u.pathname === '/api/sim/images/upload') {
        return send(201, { imageId: ID, tags: u.searchParams.get('tags').split(','), platform: state.platform, sizeBytes: 1000,
          // Shape produced by readImageMetadata (packages/protocol-server/server/metadata/index.js).
          metadata: { serverName: 'store', releaseVersion: '1.2.3', protocols: [{ name: 'Online Store API', version: '1.1.0', featuresVersion: '2.0.0', extraFeatures: ['POST /orders/*/payments'] }] } });
      }
      if (req.method === 'POST' && u.pathname === '/api/sim/images/tag') return send(200, { ...JSON.parse(body), previousId: null });
      if (req.method === 'GET' && u.pathname === '/api/sim/images') {
        return send(200, { items: [{ _id: ID, refs: [{ ref: 'aircode/store:1.0.0' }], sizeBytes: 5 * 1024 * 1024, uploadedBy: 'a@b.c' }] });
      }
      if (req.method === 'DELETE' && u.pathname === '/api/sim/images/forbidden%2Fx') return send(403, { error: 'no', code: 'forbidden' });
      if (req.method === 'DELETE' && u.pathname === '/api/sim/images/aircode%2Fstore%3A1.0.0') return send(409, { error: 'in use', code: 'image-in-use' });
      send(404, { error: 'nf', code: 'not-found' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function cli(argv, runner) {
  state.requests = state.requests || [];
  const out = sink();
  const err = sink();
  const api = createApi({ server: base, token: 't', env: {} });
  const docker = createDockerLocal({ runner });
  // main() builds ctx itself; inject docker through a wrapper api property.
  const { run } = await import('../src/commands/image.js');
  const { parseArgs } = await import('../src/args.js');
  const { exitCodeFor } = await import('../bin/airsim.js');
  void main;
  try {
    const code = await run(parseArgs(argv), { api, docker, stdout: out, stderr: err, out, err });
    return { code, out: out.text(), err: err.text() };
  } catch (e) {
    err.write(String(e.message));
    return { code: exitCodeFor(e), out: out.text(), err: err.text() };
  }
}

test('push refuses platform mismatch with buildx hint', async () => {
  state = { platform: 'linux/amd64', exists: false, requests: [] };
  const r = await cli(['image', 'push', 'aircode/store:1.0.0'], fakeRunner({ arch: 'arm64' }));
  assert.equal(r.code, 2);
  assert.match(r.err, /docker buildx build --platform linux\/amd64/);
  assert.ok(!state.requests.some((q) => q.method === 'PUT'));
});

test('push dedupe path tags and never uploads', async () => {
  state = { platform: 'linux/arm64', exists: true, requests: [] };
  const runner = fakeRunner();
  const r = await cli(['image', 'push', 'a/b:1', 'a/b:latest'], runner);
  assert.equal(r.code, 0);
  assert.ok(!state.requests.some((q) => q.method === 'PUT'));
  assert.ok(!runner.calls.some((c) => c[0] === 'save'));
  const tags = state.requests.filter((q) => q.path === '/api/sim/images/tag').map((q) => JSON.parse(q.body).ref);
  assert.deepEqual(tags, ['a/b:1', 'a/b:latest']);
});

test('push uploads gzip with tags and prints metadata', async () => {
  state = { platform: 'linux/arm64', exists: false, requests: [] };
  const r = await cli(['image', 'push', 'aircode/store:1.0.0', 'aircode/store:latest'], fakeRunner());
  assert.equal(r.code, 0, r.err);
  const put = state.requests.find((q) => q.method === 'PUT');
  assert.ok(put);
  assert.equal(put.headers['content-type'], 'application/gzip');
  assert.equal(new URL('http://x' + put.path + put.query).searchParams.get('tags'), 'aircode/store:1.0.0,aircode/store:latest');
  assert.equal(gunzipSync(put.body).toString(), 'fake-tar-content-'.repeat(50));
  assert.match(r.out, /serverName: store/);
  assert.match(r.out, /protocol: Online Store API@1\.1\.0 \(featuresVersion 2\.0\.0\)/);
  assert.match(r.out, /extraFeatures: POST \/orders\/\*\/payments/);
  assert.match(r.out, /releaseVersion: 1\.2\.3/);
});

test('ls prints refs, short id, size, uploader', async () => {
  state = { requests: [] };
  const r = await cli(['image', 'ls'], fakeRunner());
  assert.equal(r.code, 0);
  assert.match(r.out, /aircode\/store:1\.0\.0\taaaaaaaaaaaa\t5\.0MB\ta@b\.c/);
});

test('rm maps 403 to exit 6 and 409 to exit 1', async () => {
  state = { requests: [] };
  assert.equal((await cli(['image', 'rm', 'forbidden/x'], fakeRunner())).code, 6);
  assert.equal((await cli(['image', 'rm', 'aircode/store:1.0.0'], fakeRunner())).code, 1);
});
