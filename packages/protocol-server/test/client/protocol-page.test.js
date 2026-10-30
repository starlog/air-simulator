// Protocol version page (pages/ProtocolPage.jsx) and the links to it in the container view's link dialog.
// Catalog responses are the real recorded ones (fixtures/protocol-page.json: the market demo's Gateway API, Market Payment
// RPC and Courier Realtime); the dialog is drawn from the recorded delivery demo (fixtures/topology-delivery.json).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderComponent, renderPage } from './harness.js';

const PAGE = 'pages/ProtocolPage.jsx';
const fx = loadFixture('protocol-page');
const IDS = fx._recorded.protocols;
const base = (name) => `/api/sim/catalog/protocols/${IDS[name]}/versions`;
const routes = () => Object.fromEntries(Object.entries(fx.responses).map(([k, v]) => [k, () => ({ status: v.status, body: clone(v.body) })]));
const open = (name, version, extra = {}) => renderPage(PAGE, {
  props: { protocolRef: IDS[name], version },
  fetch: fixtureFetch({ ...routes(), ...extra }),
});
const texts = (r, sel) => r.queryAll(sel).map((el) => r.textOf(el));
const body = (name, version) => fx.responses[`GET ${base(name)}/${version}`].body;

test('fixture: one recorded protocol of each type, with both released versions', () => {
  assert.equal(body('Gateway API', '1.1.0').type, 'rest');
  assert.equal(body('Market Payment RPC', '1.1.0').type, 'jsonrpc');
  assert.equal(body('Courier Realtime', '1.1.0').type, 'websocket');
  for (const name of Object.keys(IDS)) assert.deepEqual(fx.responses[`GET ${base(name)}`].body.map((v) => v.version), ['1.1.0', '1.0.0']);
});

test('REST: name, type, version, servers, every endpoint with parameters, body and responses, every model', async () => {
  const spec = body('Gateway API', '1.1.0').spec;
  const r = await open('Gateway API', '1.1.0');
  try {
    await r.waitFor(() => r.query('[data-testid="protocol-page"]'));
    assert.equal(r.textOf(r.query('.page-title')), 'Gateway API');
    assert.ok(r.textOf(r.query('.pr-head')).includes('REST'));
    assert.equal(r.textOf(r.query('[data-testid="pr-version"]')), '1.1.0');
    assert.ok(r.text().includes(spec.servers[0].url));
    const endpoints = texts(r, '[data-testid="pr-endpoint"] > summary');
    assert.equal(endpoints.length, spec.endpoints.length);
    for (const ep of spec.endpoints) assert.ok(endpoints.some((t) => t.includes(ep.method) && t.includes(ep.path) && t.includes(ep.summary)), ep.path);
    // What 1.1.0 added is there, with what the proxy simulates from.
    const added = r.queryAll('[data-testid="pr-endpoint"]').find((el) => r.textOf(el).includes('/recommendations'));
    assert.ok(added);
    assert.ok(r.textOf(added).includes('Recommendation'));
    const checkout = r.queryAll('[data-testid="pr-endpoint"]').find((el) => r.textOf(el.querySelector('summary')).includes('/checkout'));
    assert.ok(r.textOf(checkout).includes('CheckoutInput'));
    assert.ok(r.textOf(checkout).includes('201'));
    const eta = r.queryAll('[data-testid="pr-endpoint"]').find((el) => r.textOf(el).includes('/eta'));
    assert.ok(r.textOf(eta).includes('dispatchId'));
    const models = texts(r, '[data-testid="pr-model"] h3');
    assert.deepEqual(models, spec.models.map((m) => m.name));
    const product = r.query('[id="pr-model-Product"]');
    assert.ok(r.textOf(product).includes('price'));
    assert.ok(r.textOf(product).includes('e.g. 12000'));
    assert.ok(r.textOf(r.query('[id="pr-model-Checkout"]')).includes('confirmed'), 'enum values');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('JSON-RPC: methods with params, result and the model; the version it asks for', async () => {
  const spec = body('Market Payment RPC', '1.1.0').spec;
  const r = await open('Market Payment RPC', '1.1.0');
  try {
    await r.waitFor(() => r.query('[data-testid="pr-method"]'));
    assert.ok(r.textOf(r.query('.pr-head')).includes('JSON-RPC'));
    assert.equal(r.queryAll('[data-testid="pr-method"]').length, spec.methods.length);
    const refund = r.queryAll('[data-testid="pr-method"]').find((el) => r.textOf(el).includes('payment.refund'));
    assert.ok(refund, '1.1.0 has the refund');
    assert.ok(r.textOf(refund).includes('paymentId'));
    assert.ok(r.textOf(refund).includes('RpcRefund'));
    assert.ok(r.text().includes('by-name'));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  const old = await open('Market Payment RPC', '1.0.0');
  try {
    await old.waitFor(() => old.query('[data-testid="pr-method"]'));
    assert.equal(old.textOf(old.query('[data-testid="pr-version"]')), '1.0.0');
    assert.ok(!old.queryAll('[data-testid="pr-method"]').some((el) => old.textOf(el).includes('payment.refund')), '1.0.0 has no refund');
    assertNoErrors(old);
  } finally {
    await old.unmount();
  }
});

test('WebSocket: channels, messages with their direction, reply and payload', async () => {
  const r = await open('Courier Realtime', '1.1.0');
  try {
    await r.waitFor(() => r.query('[data-testid="pr-channel"]'));
    assert.ok(r.textOf(r.query('[data-testid="pr-channel"] h3')).includes('/fleets/{fleetId}'));
    const msg = (name) => r.queryAll('[data-testid="pr-message"]').find((el) => r.textOf(el.querySelector('summary')).includes(name));
    assert.ok(r.textOf(msg('assign').querySelector('summary')).includes('클라이언트 → 서버'));
    assert.ok(r.textOf(msg('assign')).includes('assigned'), 'reply');
    assert.ok(r.textOf(msg('etaUpdated').querySelector('summary')).includes('서버 → 클라이언트'));
    assert.ok(r.textOf(msg('etaUpdated')).includes('minutes'));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('versions: the others are links, the release note of this one shows, the raw spec is available', async () => {
  const r = await open('Gateway API', '1.1.0');
  try {
    await r.waitFor(() => r.query('[data-testid="pr-versions"] a'));
    assert.equal(r.textOf(r.query('[data-testid="pr-versions"] [aria-current="page"]')), '1.1.0');
    assert.deepEqual(r.queryAll('[data-testid="pr-versions"] a').map((a) => a.getAttribute('href')), [`#/protocols/${IDS['Gateway API']}/versions/1.0.0`]);
    assert.ok(r.textOf(r.query('[data-testid="pr-notes"]')).includes('Adds GET /recommendations'));
    assert.deepEqual(JSON.parse(r.query('[data-testid="pr-raw"]').textContent), body('Gateway API', '1.1.0').spec);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('a version that does not exist says so; another failure shows the error', async () => {
  const notFound = await renderPage(PAGE, {
    props: { protocolRef: IDS['Gateway API'], version: '9.9.9' },
    strict: false,
    fetch: fixtureFetch({ ...routes(), [`GET ${base('Gateway API')}/9.9.9`]: () => ({ status: 404, body: { error: 'no such version', code: 'not_found' } }) }),
  });
  try {
    await notFound.waitFor(() => notFound.text().includes('찾을 수 없습니다'));
  } finally {
    await notFound.unmount();
  }
  const failed = await renderPage(PAGE, {
    props: { protocolRef: IDS['Gateway API'], version: '1.1.0' },
    strict: false,
    fetch: fixtureFetch({ ...routes(), [`GET ${base('Gateway API')}/1.1.0`]: () => ({ status: 503, body: { error: 'catalog unavailable' } }) }),
  });
  try {
    await failed.waitFor(() => failed.query('[role="alert"]'));
    assert.ok(failed.text().includes('catalog unavailable'));
  } finally {
    await failed.unmount();
  }
});

// ---- The dialog of the container view ----

const delivery = loadFixture('topology-delivery');
const rec = (suffix) => clone(delivery.responses[Object.keys(delivery.responses).find((k) => k.endsWith(suffix))].body);
const RUN_ID = delivery._recorded.runId;
const dialogOf = async (from, to, change) => {
  const s = { run: rec(RUN_ID), layout: rec('/layout'), peers: rec('direction').series };
  change?.(s);
  const r = await renderComponent('components/ContainerTopology.jsx', 'ContainerTopology', { runId: RUN_ID, run: s.run, layout: s.layout, peers: s.peers }, { fetch: fixtureFetch({}) });
  const edge = r.queryAll('.ctopo-edge').find((e) => e.getAttribute('data-from') === from && e.getAttribute('data-to') === to);
  await r.act(async () => edge.dispatchEvent(new r.window.MouseEvent('click', { bubbles: true })));
  return { r, s, row: r.query('[data-testid="ctopo-dialog"] [data-field="protocol"] dd') };
};

test('link dialog: the protocol row has both versions, each opening its protocol page in a new tab', async () => {
  const { r, s, row } = await dialogOf('order-api', 'payment-rpc');
  try {
    const id = s.run.protocols.find((p) => p.name === 'Payment RPC').protocolId;
    assert.equal(r.textOf(row), 'Payment RPC (JSON-RPC) 1.0.0 → 1.1.0');
    const links = [...row.querySelectorAll('[data-testid="ctopo-protocol-version"]')];
    assert.deepEqual(links.map((a) => a.textContent), ['1.0.0', '1.1.0']);
    assert.deepEqual(links.map((a) => a.getAttribute('href')), [`#/protocols/${id}/versions/1.0.0`, `#/protocols/${id}/versions/1.1.0`]);
    for (const a of links) {
      assert.equal(a.getAttribute('target'), '_blank');
      assert.ok(a.getAttribute('rel').includes('noopener'));
    }
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('link dialog: one link when server and target agree; the name is the catalog ref without a protocol id; plain text without versions', async () => {
  const same = await dialogOf('ops-console', 'order-api', (s) => {
    s.layout.groups.flatMap((g) => g.cards).find((c) => c.serviceId === 'order-api').header.versions = [{ protocol: 'Order API', supported: '1.1.0', target: '1.1.0' }];
    s.run.protocols = s.run.protocols.filter((p) => p.name !== 'Order API');
  });
  try {
    assert.equal(same.r.textOf(same.row), 'Order API (REST) 1.1.0');
    const links = [...same.row.querySelectorAll('a')];
    assert.equal(links.length, 1);
    assert.equal(links[0].getAttribute('href'), `#/protocols/${encodeURIComponent('Order API')}/versions/1.1.0`);
  } finally {
    await same.r.unmount();
  }
  const plain = await dialogOf('ops-console', 'order-api', (s) => {
    s.layout.groups.flatMap((g) => g.cards).find((c) => c.serviceId === 'order-api').header.versions = [];
  });
  try {
    assert.equal(plain.r.textOf(plain.row), 'Order API (REST)');
    assert.equal(plain.row.querySelector('a'), null);
  } finally {
    await plain.r.unmount();
  }
});
