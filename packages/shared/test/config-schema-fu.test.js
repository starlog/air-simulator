// Follow-up config rules: tcp tls terminate, and external egress ports shadowed by peer serve ports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../src/config-schema.js';

const base = (services, run = { tls: { enabled: true } }) => ({ apiVersion: 'airsim/v1', name: 'demo', run, services });
const store = { id: 'store-api', image: 's:1', serves: [{ protocol: 'http', port: 8080 }] };
const shop = (allow, serves = [{ protocol: 'http', port: 9000 }]) => ({
  id: 'shop', image: 'shop:1', serves, egress: { allow },
});
const errAt = (r, path) => r.errors.find((e) => e.path === path);

test('tls terminate on a tcp serve is rejected, passthrough accepted', () => {
  const mk = (tls) => parseConfig(base([{ id: 'db', image: 'db:1', serves: [{ protocol: 'tcp', port: 5432, tls }] }]));
  const r = mk('terminate');
  assert.equal(r.ok, false);
  assert.match(errAt(r, 'services[0].serves[0].tls').message, /only supported on HTTP-based serves.*passthrough/);
  assert.equal(mk('passthrough').ok, true);
});

test('tls terminate on an http serve is still accepted', () => {
  const r = parseConfig(base([{ id: 'web-a', image: 'a:1', serves: [{ protocol: 'http', port: 80, tls: 'terminate' }] }]));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test('explicit egress port equal to a peer serve port is rejected', () => {
  const r = parseConfig(base([store, shop(['api.example.com:8080'])]));
  assert.equal(r.ok, false);
  const e = errAt(r, 'services[1].egress.allow[0]');
  assert.match(e.message, /port 8080 is also served by store-api/);
});

test('default ports 80/443 overlap with a peer serve port', () => {
  for (const port of [80, 443]) {
    const peer = { id: 'web', image: 'w:1', serves: [{ protocol: 'http', port }] };
    const r = parseConfig(base([peer, shop(['ok.example.com:9099', 'api.example.com'])]));
    assert.equal(r.ok, false);
    assert.ok(errAt(r, 'services[1].egress.allow[1]'));
    assert.equal(errAt(r, 'services[1].egress.allow[0]'), undefined);
    assert.match(errAt(r, 'services[1].egress.allow[1]').message, new RegExp(`port ${port} is also served by web`));
  }
});

test('own serve ports and non-overlapping ports do not count', () => {
  const own = shop(['api.example.com:9000', 'b.example.com:9099']);
  const r = parseConfig(base([store, own]));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
});
