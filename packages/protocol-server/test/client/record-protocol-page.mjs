#!/usr/bin/env node
// Records the catalog responses the protocol page (pages/ProtocolPage.jsx) is drawn from, one protocol of each type, from
// a RUNNING AIR Simulator whose Protocol Designer has the market demo protocols (examples/market-demo):
//   GET /api/sim/catalog/protocols/:id/versions
//   GET /api/sim/catalog/protocols/:id/versions/:version
// Usage: node packages/protocol-server/test/client/record-protocol-page.mjs [--base http://localhost:4300]
// Output: fixtures/protocol-page.json { _recorded: { at, by, base, protocols }, responses: { "<METHOD path>": { status, body } } }
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = process.argv.indexOf('--base');
const base = (at > 0 ? process.argv[at + 1] : process.env.AIRSIM_URL || 'http://localhost:4300').replace(/\/+$/, '');
const NAMES = ['Gateway API', 'Market Payment RPC', 'Courier Realtime'];

const responses = {};
async function call(path) {
  const res = await fetch(`${base}${path}`);
  const body = await res.json();
  responses[`GET ${path}`] = { status: res.status, body };
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return body;
}

const protocols = {};
const list = await call('/api/sim/catalog/protocols');
delete responses['GET /api/sim/catalog/protocols'];
for (const name of NAMES) {
  const p = list.find((x) => x.name === name);
  if (!p) throw new Error(`protocol ${name} not found: register examples/market-demo first`);
  protocols[name] = p._id;
  const versions = await call(`/api/sim/catalog/protocols/${p._id}/versions`);
  for (const v of versions) await call(`/api/sim/catalog/protocols/${p._id}/versions/${v.version}`);
}
const out = fileURLToPath(new URL('./fixtures/protocol-page.json', import.meta.url));
writeFileSync(out, `${JSON.stringify({ _recorded: { at: new Date().toISOString(), by: 'test/client/record-protocol-page.mjs', base, protocols }, responses }, null, 1)}\n`);
console.log(`${out}: ${Object.keys(responses).length} responses`);
