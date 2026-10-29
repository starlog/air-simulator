// AC-8: image labels say 1.1.0 but the metadata endpoint answers 2.0.0 -> plan revision 2 over the Control channel.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { E2E, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
let stack;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Minimal SSE collector: parses `event:`/`data:` frames from the run stream. */
function openSse(url) {
  const events = [];
  const ac = new AbortController();
  (async () => {
    try {
      const res = await fetch(url, { signal: ac.signal });
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let name = 'message';
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) name = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          try { events.push({ name, data: JSON.parse(data) }); } catch { /* ignore */ }
        }
      }
    } catch { /* aborted */ }
  })();
  return { events, close: () => ac.abort() };
}

async function poll(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${what}`);
}

before(async () => {
  if (E2E) stack = await startStack();
});

after(async () => {
  if (stack) await stack.stop();
});

t('AC-8: metadata mismatch recompiles the plan to revision 2 and requests carry it', async () => {
  const config = loadGolden('meta-mismatch', { services: { 'store-api': { expose: [{ port: 8080 }] } } });
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const runId = r.body.runId;
  const sse = openSse(`${stack.adminUrl}/api/sim/runs/${runId}/stream`);
  try {
    await stack.waitForStatus(runId, ['running']);
    const plan = await poll(async () => {
      const p = await stack.api(`/api/sim/runs/${runId}/services/store-api/plan`);
      return p.status === 200 && p.body.revision === 2 ? p.body : null;
    }, 60000, 'plan revision 2');
    assert.equal(plan.revision, 2);

    await poll(() => sse.events.find((e) => e.name === 'plan.updated'
      && e.data.serviceId === 'store-api' && e.data.revision === 2), 20000, 'SSE plan.updated');
    const alert = await poll(() => sse.events.find((e) => e.name === 'alert'
      && e.data.kind === 'metadata-mismatch'), 20000, 'SSE alert');
    assert.equal(alert.data.serviceId, 'store-api');

    const run = (await stack.api(`/api/sim/runs/${runId}`)).body;
    const svc = run.services.find((s) => s.serviceId === 'store-api' || s._id === 'store-api' || s.id === 'store-api');
    assert.ok(svc, JSON.stringify(run.services));
    assert.equal(svc.metadataMismatch.action, 'recompiled');
    assert.equal(svc.metadataMismatch.planRevision, 2);
    assert.ok(svc.runtimeMetadata, 'runtimeMetadata exposed');

    const base = await stack.expose(runId, 'store-api', 8080);
    const send = async (method, path, body) => {
      const res = await fetch(new URL(path, base), {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      await res.text();
      return res;
    };
    const reqs = [
      ['GET', '/v2/products/p1'],
      ['POST', '/v2/orders/o1/payments', { amount: 1, method: 'card' }],
      ['GET', '/v2/categories'],
    ];
    for (const [m, p, b] of reqs) {
      const res = await send(m, p, b);
      assert.equal(res.headers.get('x-air-decision'), 'bypass', `${m} ${p} -> ${res.status}`);
    }
    for (const [, p] of reqs) {
      const ev = await poll(async () => {
        const list = await stack.api(`/api/sim/runs/${runId}/events?limit=500`);
        return (list.body.items || []).find((e) => e.request?.path === p && e.decision === 'bypass');
      }, 30000, `event for ${p}`);
      assert.equal(ev.planRevision, 2, p);
    }
  } finally {
    sse.close();
    await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
  }
});

t('AC-8: strictMetadata fails the service with reason metadata-mismatch', async () => {
  const config = loadGolden('meta-mismatch', { services: { 'store-api': { strictMetadata: true } } });
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const runId = r.body.runId;
  try {
    const svc = await poll(async () => {
      const run = (await stack.api(`/api/sim/runs/${runId}`)).body;
      const s = (run.services || []).find((x) => x.serviceId === 'store-api' || x._id === 'store-api' || x.id === 'store-api');
      return s?.status === 'failed' ? s : null;
    }, 90000, 'service failed');
    assert.equal(svc.statusReason, 'metadata-mismatch');
  } finally {
    await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
  }
});
