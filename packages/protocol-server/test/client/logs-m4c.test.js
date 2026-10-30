// LogsPage render test for the M4-C badges (docs/m4-contracts.md §G): http.version 2, tls (sni / mode / handshake
// failure), target.replica, load, external egress (peer.to external:<host>) and egress-private-blocked / egress-blocked.
// Every server response comes from fixtures/logs-m4c.json (record-logs-m4c.mjs: real proxy ingress / egress /
// external egress with Run CA certificates, ingested through the real ingest + events routes on the test MongoDB).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, assertNoErrors, clone, fixtureFetch, renderPage } from './harness.js';

const FIXTURE = JSON.parse(readFileSync(join(FIXTURES_DIR, 'logs-m4c.json'), 'utf8'));
const REC = FIXTURE._recorded;
const RUN = REC.runId;
const IDS = REC.events;
const R = FIXTURE.responses;
const ev = (suffix) => `/api/sim/runs/${encodeURIComponent(RUN)}/events${suffix}`;
const one = (name) => R[ev(`/${encodeURIComponent(IDS[name])}`)];

// /me and the run document are recorded shapes (fixtures/me.json, fixtures/run.json: alice owns the run); only the runId is re-targeted.
const ME = JSON.parse(readFileSync(join(FIXTURES_DIR, 'me.json'), 'utf8')).body;
const RUN_DOC = { ...JSON.parse(readFileSync(join(FIXTURES_DIR, 'run.json'), 'utf8')).body, runId: RUN };
const accessRoutes = () => ({ 'GET /api/sim/me': clone(ME), [`GET /api/sim/runs/${encodeURIComponent(RUN)}`]: clone(RUN_DOC) });

function fixtures() {
  const map = {};
  for (const [path, body] of Object.entries(R)) map[`GET ${path}`] = clone(body);
  return fixtureFetch({ ...accessRoutes(), ...map });
}

function render({ event, query } = {}) {
  const qs = event ? `?event=${encodeURIComponent(event)}` : query ? `?${query}` : '';
  return renderPage('pages/LogsPage.jsx', {
    hash: `#/runs/${encodeURIComponent(RUN)}/logs${qs}`,
    props: { runId: RUN },
    fetch: fixtures(),
  });
}

const rowOf = (r, name) => r.query(`.logs-row[data-event-id="${IDS[name]}"]`);
const BADGES = ['h2', 'tls', 'replica', 'load', 'external', 'error'];
const badgesOf = (root) => BADGES.filter((b) => root.querySelector(`[data-testid=badge-${b}]`));

/** Expected badge set per recorded event (derived from the recorded event fields, asserted below). */
const EXPECTED = {
  replica0: ['replica'],
  replica1: ['replica'],
  replica2: ['replica'],
  h2c: ['h2', 'replica'],
  load: ['replica', 'load'],
  tls: ['tls', 'replica'],
  tlsH2: ['h2', 'tls', 'replica'],
  ingressHandshake: ['tls', 'error'],
  egressTls: ['tls'],
  egressHandshake: ['tls', 'error'],
  externalHttp: ['external'],
  externalTls: ['tls', 'external'],
  externalBlocked: ['external', 'error'],
  externalPrivate: ['external', 'error'],
};

test('fixture: the recorded events carry the M4-C fields', () => {
  assert.equal(one('h2c').http.version, '2');
  assert.equal(one('tlsH2').http.version, '2');
  assert.deepEqual(Object.keys(one('tls').tls).sort(), ['mode', 'sni', 'version']);
  assert.equal(one('tls').tls.mode, 'terminate');
  assert.equal(one('tls').tls.sni, 'localhost');
  assert.deepEqual(new Set(['replica0', 'replica1', 'replica2'].map((n) => one(n).target.replica)), new Set([0, 1, 2]));
  assert.equal(typeof one('replica0').target.host, 'string');
  assert.equal(one('load').load.reportId, REC.loadReportId);
  assert.equal(one('ingressHandshake').error.code, 'tls-handshake-failed');
  assert.equal(one('egressHandshake').error.code, 'tls-handshake-failed');
  assert.equal(one('externalHttp').peer.to, 'external:api.example.test');
  assert.equal(one('externalTls').tls.mode, 'passthrough');
  assert.equal(one('externalBlocked').error.code, 'egress-blocked');
  assert.equal(one('externalPrivate').error.code, 'egress-private-blocked');
  assert.ok(R[ev('?limit=100')].items.length >= Object.keys(IDS).length);
});

test('table: every recorded event shows exactly its badges', async () => {
  const r = await render();
  try {
    await r.waitFor(() => r.queryAll('.logs-row').length >= Object.keys(IDS).length);
    for (const [name, expected] of Object.entries(EXPECTED)) {
      const row = await r.waitFor(() => rowOf(r, name));
      assert.deepEqual(badgesOf(row), expected, `${name}: ${r.textOf(row)}`);
      assert.equal(row.querySelector('[data-testid=replay-badge]'), null);
    }
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('table: badge texts and titles carry replica, SNI, mode, load report and external host', async () => {
  const r = await render();
  try {
    await r.waitFor(() => r.queryAll('.logs-row').length >= Object.keys(IDS).length);
    for (const name of ['replica0', 'replica1', 'replica2']) {
      const b = rowOf(r, name).querySelector('[data-testid=badge-replica]');
      assert.ok(r.textOf(b).includes(String(one(name).target.replica)), r.textOf(b));
      assert.ok(b.getAttribute('title').includes(one(name).target.host));
    }
    const tls = rowOf(r, 'tls').querySelector('[data-testid=badge-tls]');
    assert.ok(r.textOf(tls).includes('localhost'));
    assert.ok(tls.getAttribute('title').includes('terminate') && tls.getAttribute('title').includes(one('tls').tls.version));
    const pass = rowOf(r, 'externalTls').querySelector('[data-testid=badge-tls]');
    assert.ok(pass.getAttribute('title').includes('passthrough'));
    assert.ok(pass.getAttribute('title').includes('api.example.test'));
    assert.ok(rowOf(r, 'load').querySelector('[data-testid=badge-load]').getAttribute('title').includes(REC.loadReportId));
    assert.ok(rowOf(r, 'externalHttp').querySelector('[data-testid=badge-external]').getAttribute('title').includes('api.example.test'));
    assert.equal(rowOf(r, 'externalBlocked').querySelector('[data-testid=badge-error]').getAttribute('data-code'), 'blocked');
    assert.equal(rowOf(r, 'externalPrivate').querySelector('[data-testid=badge-error]').getAttribute('data-code'), 'privateBlocked');
    assert.equal(rowOf(r, 'ingressHandshake').querySelector('[data-testid=badge-error]').getAttribute('data-code'), 'handshake');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('table: kind filter keeps the badges of the tcp connections (handshake failures, external TLS)', async () => {
  const r = await render({ query: 'kind=tcp' });
  try {
    const tcp = R[ev('?kind=tcp&limit=100')].items;
    await r.waitFor(() => r.queryAll('.logs-row').length === tcp.length);
    assert.deepEqual(badgesOf(rowOf(r, 'egressHandshake')), ['tls', 'error']);
    assert.deepEqual(badgesOf(rowOf(r, 'externalTls')), ['tls', 'external']);
    assert.equal(rowOf(r, 'h2c'), null);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

async function openDrawer(r, name) {
  const row = await r.waitFor(() => rowOf(r, name));
  await r.click(row);
  await r.waitFor(() => r.query('.logs-drawer .actions') && r.query('.logs-drawer .actions [data-testid$="-event"]'));
  return r.query('.logs-drawer');
}

test('drawer: HTTP/2 over TLS shows h2, tls and replica badges and the overview fields', async () => {
  const r = await render();
  try {
    const drawer = await openDrawer(r, 'tlsH2');
    assert.deepEqual(
      BADGES.filter((b) => drawer.querySelector(`.actions [data-testid=badge-${b}-event]`)),
      ['h2', 'tls', 'replica'],
    );
    const text = r.textOf(drawer);
    const e = one('tlsH2');
    assert.ok(text.includes('HTTP/2'), text);
    assert.ok(text.includes(e.tls.sni) && text.includes(e.tls.version) && text.includes(e.tls.mode), text);
    assert.ok(text.includes(e.target.host));
    assert.ok(!text.includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('drawer: load, external egress and handshake failure events', async () => {
  const r = await render({ event: IDS.load });
  try {
    await r.waitFor(() => r.query('.logs-drawer [data-testid=badge-load-event]'));
    assert.ok(r.textOf(r.query('.logs-drawer')).includes(REC.loadReportId));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);

  for (const [name, code, text] of [
    ['externalPrivate', 'privateBlocked', 'api.example.test'],
    ['externalBlocked', 'blocked', 'evil.example.org'],
    ['ingressHandshake', 'handshake', 'ERR_SSL_HTTP_REQUEST'],
  ]) {
    const r2 = await render({ event: IDS[name] });
    try {
      const badge = await r2.waitFor(() => r2.query('.logs-drawer [data-testid=badge-error-event]'));
      assert.equal(badge.getAttribute('data-code'), code);
      const drawerText = r2.textOf(r2.query('.logs-drawer'));
      if (name !== 'externalPrivate') assert.ok(drawerText.includes(text), `${name}: ${drawerText}`);
    } finally {
      await r2.unmount();
    }
    assertNoErrors(r2);
  }
});
