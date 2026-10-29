// Team operations acceptance (google mode): compat registry (AC-P1-2), Designer target update watcher (AC-P1-5),
// image GC + storage quota (AC-P1-14) and host memory capacity (AC-P1-15).
// Docker + MongoDB; runs only with AIRSIM_E2E=1.
//
// Every test starts its own team stack (in-process server, own databases, own Designer DB) so that the
// server overrides (designerPollMs, imageGcDays, imageStorageQuota, memoryHeadroom) stay independent.
// Images touched by GC / quota are fresh `docker commit` copies of the golden store-api image with a random
// label, so their image ids are unique to this file: GC never sees an image id shared with the golden refs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { E2E, loadGolden, docker } from './helpers.js';
import { startTeamStack } from './team-helpers.js';
import { loadDesignerFixtures } from '../helpers/designer-fixtures.js';

const t = E2E ? test : test.skip;
const ADMIN = 'admin@team.test';
const ALICE = 'alice@team.test';
const BOB = 'bob@team.test';
const BASE_IMAGE = 'aircode/store-api:3.6.0';
const MiB = 1024 * 1024;
const RAND = randomBytes(4).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Stacks still running (stopped in after() when a test failed before its own finally). */
const stacks = new Set();
/** Local docker refs created by this file (removed in after()). */
const createdRefs = new Set();
let tmp;

after(async () => {
  for (const s of stacks) {
    try { await s.stop(); } catch { /* ignore */ }
  }
  stacks.clear();
  for (const ref of createdRefs) {
    try { docker(['image', 'rm', ref]); } catch { /* already gone */ }
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function tmpDir() {
  if (!tmp) tmp = mkdtempSync(join(tmpdir(), 'airsim-e2e-team-ops-'));
  return tmp;
}

async function startTeam(overrides) {
  const team = await startTeamStack({ admins: [ADMIN], domains: ['team.test'], overrides });
  stacks.add(team);
  return team;
}

async function stopTeam(team) {
  if (!team) return;
  stacks.delete(team);
  await team.stop();
}

async function poll(fn, timeoutMs, what, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${what}`);
}

/** Image id of a local ref, or null when absent. */
function imageId(ref) {
  try {
    return docker(['image', 'inspect', '--format', '{{.Id}}', ref]).trim() || null;
  } catch {
    return null;
  }
}

/** Creates a new local image (unique id) from the golden store-api image via `docker commit`. */
function uniqueImage(ref) {
  const cid = docker(['create', BASE_IMAGE]).trim();
  try {
    createdRefs.add(ref);
    docker(['commit', '--change', `LABEL io.aircode.e2e.nonce=${randomUUID()}`, cid, ref]);
  } finally {
    try { docker(['rm', cid]); } catch { /* ignore */ }
  }
  const id = imageId(ref);
  assert.ok(id, `image ${ref} created`);
  return id;
}

/** gzip of `docker save <ref>` (the body the CLI uploads). */
function savedArchive(ref) {
  const file = join(tmpDir(), `${ref.replace(/[^a-z0-9]+/gi, '_')}.tar`);
  docker(['save', '-o', file, ref]);
  try {
    return gzipSync(readFileSync(file), { level: 1 });
  } finally {
    rmSync(file, { force: true });
  }
}

/** PUT /api/sim/images/upload?tags=<ref> with a bearer token. */
async function upload(team, token, ref, body) {
  const res = await fetch(`${team.stack.adminUrl}/api/sim/images/upload?tags=${encodeURIComponent(ref)}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/gzip' },
    body,
  });
  const text = await res.text();
  let out = text;
  try { out = JSON.parse(text); } catch { /* raw */ }
  return { status: res.status, body: out };
}

/** Run SSE stream collector (bearer auth). */
function watchStream(team, token, runId) {
  const ac = new AbortController();
  const events = [];
  (async () => {
    try {
      const res = await fetch(`${team.stack.adminUrl}/api/sim/runs/${runId}/stream`, {
        headers: { authorization: `Bearer ${token}` }, signal: ac.signal,
      });
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let name = null;
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) name = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          let json = null;
          try { json = JSON.parse(data); } catch { /* keepalive */ }
          if (name) events.push({ event: name, data: json, at: Date.now() });
        }
      }
    } catch { /* aborted */ }
  })();
  return { events, close: () => ac.abort() };
}

const serviceOf = (run, id) => (run.services || []).find((s) => s.serviceId === id);

/** sim-rest without config compat rules (S must come from the server registry). */
function restWithoutCompat() {
  const config = loadGolden('sim-rest');
  delete config.compat;
  return config;
}

// ---------------------------------------------------------------------------------------------
// AC-P1-2 + AC-P1-5 share one stack and one run (registry-resolved store-api, then a Designer update).

let designerTeam = null;
let designerRun = null; // { runId, token, ruleId }

t('AC-P1-2: a registry compat rule resolves S without config compat; overlapping ranges warn', async () => {
  // Fast watcher for AC-P1-5 (contract default 10 s; the AC requires detection within 10 s).
  designerTeam = await startTeam({ designerPollMs: 3000 });
  const alice = await designerTeam.login(ALICE, { tokenName: 'e2e-ops' });
  const bob = await designerTeam.login(BOB, { tokenName: 'e2e-ops' });
  const apiA = designerTeam.as(alice.token);
  const apiB = designerTeam.as(bob.token);
  const config = restWithoutCompat();
  assert.equal(config.compat, undefined);

  // Without config compat and without a registry rule, store-api 3.4.1 (labels: name + version only) has no S.
  const before = await apiA('/api/sim/plans/preview', { method: 'POST', body: { config } });
  assert.equal(before.status, 422, JSON.stringify(before.body));
  assert.equal(before.body.code, 'supported-version-unknown');

  // Registry rule (member-created) -> S = 1.1.0 resolved by compat:<ruleId>.
  const created = await apiA('/api/sim/compat', {
    method: 'POST',
    body: { serverName: 'store-api', releaseRange: '>=3.2.0 <3.6.0', protocol: 'Online Store API', protocolVersion: '1.1.0', note: 'e2e' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const ruleA = created.body.rule;
  assert.match(ruleA._id, /^cr-/);
  assert.equal(ruleA.source, 'registry');
  assert.equal(ruleA.createdBy, ALICE);
  assert.deepEqual(created.body.warnings, []);

  const preview = await apiA('/api/sim/plans/preview', { method: 'POST', body: { config } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const pv = preview.body.services.find((s) => s.serviceId === 'store-api');
  assert.equal(pv.serves[0].S, '1.1.0', JSON.stringify(pv.serves));
  assert.equal(pv.serves[0].T, '2.0.0');
  assert.equal(pv.serves[0].resolvedBy, `compat:${ruleA._id}`);

  // Overlapping range for the same serverName + protocol -> compat-overlap warning naming both rules.
  const overlap = await apiA('/api/sim/compat', {
    method: 'POST',
    body: { serverName: 'store-api', releaseRange: '>=3.0.0 <3.5.0', protocol: 'Online Store API', protocolVersion: '1.0.0' },
  });
  assert.equal(overlap.status, 201, JSON.stringify(overlap.body));
  const ruleB = overlap.body.rule;
  assert.equal(overlap.body.warnings.length, 1, JSON.stringify(overlap.body.warnings));
  assert.equal(overlap.body.warnings[0].code, 'compat-overlap');
  assert.deepEqual([...overlap.body.warnings[0].ruleIds].sort(), [ruleA._id, ruleB._id].sort());
  // A non-overlapping rule of another protocol does not warn.
  const other = await apiA('/api/sim/compat', {
    method: 'POST',
    body: { serverName: 'store-api', releaseRange: '>=3.0.0 <3.5.0', protocol: 'Wallet Ledger RPC', protocolVersion: '1.0.0' },
  });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  assert.deepEqual(other.body.warnings, []);
  // Members may not change rules created by someone else.
  const bobDel = await apiB(`/api/sim/compat/${ruleB._id}`, { method: 'DELETE' });
  assert.equal(bobDel.status, 403, JSON.stringify(bobDel.body));
  const listed = await apiB('/api/sim/compat?serverName=store-api&protocol=Online%20Store%20API');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.items.map((r) => r._id).sort(), [ruleA._id, ruleB._id].sort());
  // Remove the overlap (creator) so that the run below resolves through rule A only.
  const del = await apiA(`/api/sim/compat/${ruleB._id}`, { method: 'DELETE' });
  assert.equal(del.status, 204, JSON.stringify(del.body));

  // A real run without config compat starts and records the registry-resolved S.
  const r = await apiA('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const runId = r.body.runId;
  designerRun = { runId, token: alice.token, ruleId: ruleA._id };
  await designerTeam.waitForStatus(apiA, runId, ['running']);
  const run = (await apiA(`/api/sim/runs/${runId}`)).body;
  const svc = serviceOf(run, 'store-api');
  assert.ok(svc, JSON.stringify(run.services));
  const serve = svc.serves.find((s) => s.protocolId);
  assert.equal(serve.supportedVersion, '1.1.0', JSON.stringify(serve));
  assert.equal(serve.supportedResolvedBy, `compat:${ruleA._id}`);
  assert.equal(serve.targetVersion, '2.0.0');
});

t('AC-P1-5: a new released Designer version raises target-update within 10 s; approving it recompiles (+1)', async () => {
  assert.ok(designerTeam && designerRun, 'the AC-P1-2 run is available');
  const team = designerTeam;
  const { runId, token } = designerRun;
  const api = team.as(token);
  const sse = watchStream(team, token, runId);
  try {
    const run0 = (await api(`/api/sim/runs/${runId}`)).body;
    const svc0 = serviceOf(run0, 'store-api');
    const serve0 = svc0.serves.find((s) => s.protocolId);
    const protocolId = serve0.protocolId;
    const rev0 = svc0.planRevision;
    assert.ok(Number.isInteger(rev0) && rev0 >= 1, JSON.stringify(svc0));
    assert.equal(serve0.targetVersion, '2.0.0');
    assert.ok(!svc0.targetUpdate, 'no update before the new version exists');

    // Let a poll pass with no newer version: no alert.
    await sleep(3500);
    assert.equal(sse.events.filter((e) => e.event === 'alert' && e.data?.kind === 'target-update').length, 0);

    // Insert Online Store API 2.1.0 into the stack's Designer DB exactly like seedDesignerDb() does.
    const fixture = loadDesignerFixtures().find((f) => f.protocolId === protocolId && f.version === '2.0.0');
    assert.ok(fixture, 'Online Store API 2.0.0 fixture');
    const insertedAt = Date.now();
    await team.stack.server.ctx.designerDb.collection('versions').insertOne({
      _id: randomUUID(), protocolId, version: '2.1.0', name: fixture.name, type: fixture.type,
      description: fixture.description, spec: fixture.spec, notes: '', createdAt: new Date(),
    });

    const alert = await poll(() => sse.events.find((e) => e.event === 'alert' && e.data?.kind === 'target-update'),
      15000, 'SSE alert target-update');
    const elapsed = alert.at - insertedAt;
    assert.ok(elapsed <= 10000, `target-update after ${elapsed} ms`);
    assert.equal(alert.data.serviceId, 'store-api');
    assert.equal(alert.data.protocolId, protocolId);
    assert.equal(alert.data.current, '2.0.0');
    assert.equal(alert.data.available, '2.1.0');

    const svc1 = serviceOf((await api(`/api/sim/runs/${runId}`)).body, 'store-api');
    assert.equal(svc1.targetUpdate?.protocolId, protocolId, JSON.stringify(svc1.targetUpdate));
    assert.equal(svc1.targetUpdate.current, '2.0.0');
    assert.equal(svc1.targetUpdate.available, '2.1.0');
    assert.ok(svc1.targetUpdate.detectedAt);
    assert.equal(svc1.planRevision, rev0, 'detection alone does not recompile');

    // Published once per version: the next polls do not repeat it.
    await sleep(3500);
    assert.equal(sse.events.filter((e) => e.event === 'alert' && e.data?.kind === 'target-update').length, 1);

    // Another member may not approve; the owner approves -> revision + 1 with T = 2.1.0.
    const bob = await team.login(BOB, { tokenName: 'e2e-ops-2' });
    const denied = await team.as(bob.token)(`/api/sim/runs/${runId}/services/store-api/plan/recompile`, {
      method: 'POST', body: { targetVersions: { [protocolId]: '2.1.0' } },
    });
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    const approved = await api(`/api/sim/runs/${runId}/services/store-api/plan/recompile`, {
      method: 'POST', body: { targetVersions: { [protocolId]: alert.data.available } },
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.revision, rev0 + 1);
    const proto = approved.body.plan.protocols.find((p) => p.protocolId === protocolId);
    assert.equal(proto.target.version, '2.1.0');
    assert.equal(proto.supported.version, '1.1.0', 'S stays registry-resolved');

    const plan = await api(`/api/sim/runs/${runId}/services/store-api/plan`);
    assert.equal(plan.status, 200, JSON.stringify(plan.body));
    assert.equal(plan.body.revision, rev0 + 1);
    const svc2 = serviceOf((await api(`/api/sim/runs/${runId}`)).body, 'store-api');
    assert.equal(svc2.planRevision, rev0 + 1);
    assert.equal(svc2.serves.find((s) => s.protocolId === protocolId).targetVersion, '2.1.0');
    assert.ok(!svc2.targetUpdate, `targetUpdate cleared: ${JSON.stringify(svc2.targetUpdate)}`);
    await poll(() => sse.events.find((e) => e.event === 'plan.updated' && e.data?.serviceId === 'store-api'
      && e.data?.revision === rev0 + 1), 10000, 'SSE plan.updated');

    // The proxy applies the new revision: traffic through store-web is recorded with it.
    // (stack.call() reads the run without credentials; team mode needs the bearer token for the expose URL.)
    const web = ((await api(`/api/sim/runs/${runId}`)).body.expose || []).find((x) => x.serviceId === 'store-web' && x.port === 3000);
    assert.ok(web?.url, 'store-web expose URL');
    const callUrl = new URL('/call', web.url);
    callUrl.searchParams.set('method', 'GET');
    callUrl.searchParams.set('path', '/v2/products/p-1001');
    let lastCall;
    let lastEvents = [];
    const ev = await poll(async () => {
      lastCall = await fetch(callUrl).then((res) => res.json()).catch((err) => ({ error: err.message }));
      const list = await api(`/api/sim/runs/${runId}/events?service=store-api&limit=500`);
      lastEvents = list.body?.items || [];
      return lastEvents.find((e) => e.planRevision === rev0 + 1);
    }, 30000, `store-api event with plan revision ${rev0 + 1}`, 1000).catch((err) => {
      const seen = lastEvents.slice(0, 5).map((e) => ({ path: e.request?.path, decision: e.decision, planRevision: e.planRevision }));
      throw new Error(`${err.message}; last call=${JSON.stringify(lastCall)}; events=${JSON.stringify(seen)}`);
    });
    assert.equal(ev.planRevision, rev0 + 1);
  } finally {
    sse.close();
    await api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});
    await team.waitForStatus(api, runId, ['stopped', 'failed'], 60000).catch(() => {});
    const team2 = designerTeam;
    designerTeam = null;
    await stopTeam(team2);
  }
});

// ---------------------------------------------------------------------------------------------

t('AC-P1-14: GC removes an unused pushed image, keeps baseline-referenced and unregistered images', async () => {
  const UNUSED = `e2etest/gc-${RAND}:unused`;
  const KEPT = `e2etest/gc-${RAND}:kept`;
  const LOCAL = `e2etest/gc-${RAND}:local`;
  const unusedId = uniqueImage(UNUSED);
  const keptId = uniqueImage(KEPT);
  const localId = uniqueImage(LOCAL); // never pushed: not in sim_images
  assert.equal(new Set([unusedId, keptId, localId]).size, 3, 'unique image ids');
  const baseId = imageId(BASE_IMAGE);

  // "SIM_IMAGE_GC_DAYS=0 style": a ~86 ms retention so the freshly pushed images are already GC candidates.
  // (gc.js maps imageGcDays <= 0 to the 14-day default, so a tiny positive value is used instead of 0.)
  const team = await startTeam({ imageGcDays: 1e-6 });
  try {
    const admin = await team.login(ADMIN, { tokenName: 'e2e-ops' });
    const alice = await team.login(ALICE, { tokenName: 'e2e-ops' });
    const apiA = team.as(alice.token);

    const p1 = await upload(team, alice.token, UNUSED, savedArchive(UNUSED));
    assert.equal(p1.status, 201, JSON.stringify(p1.body));
    assert.equal(p1.body.imageId, unusedId);
    const p2 = await upload(team, alice.token, KEPT, savedArchive(KEPT));
    assert.equal(p2.status, 201, JSON.stringify(p2.body));
    assert.equal(p2.body.imageId, keptId);

    // A baseline revision references KEPT.
    const config = loadGolden('sim-rest', { services: { 'store-api': { image: KEPT } } });
    const bl = await apiA('/api/sim/baselines', { method: 'POST', body: { name: `gc-${RAND}`, config, note: 'gc' } });
    assert.equal(bl.status, 201, JSON.stringify(bl.body));
    const got = await apiA(`/api/sim/baselines/gc-${RAND}`);
    assert.equal(got.body.imageIds?.[KEPT], keptId, JSON.stringify(got.body.imageIds));

    await sleep(300);
    const { removed } = await team.stack.server.ctx.imageGc.runOnce();
    assert.deepEqual(removed, [unusedId]);

    // Docker: the unused image is gone; the referenced, the unregistered and the golden base stay.
    assert.equal(imageId(UNUSED), null, 'unused pushed image removed');
    assert.equal(imageId(KEPT), keptId, 'baseline-referenced image kept');
    assert.equal(imageId(LOCAL), localId, 'unregistered image kept');
    assert.equal(imageId(BASE_IMAGE), baseId, 'golden image untouched');

    // Registry view + audit.
    assert.equal((await apiA(`/api/sim/images/${encodeURIComponent(UNUSED)}`)).status, 404);
    const kept = await apiA(`/api/sim/images/${encodeURIComponent(KEPT)}`);
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.equal(kept.body._id, keptId);
    const audit = await team.as(admin.token)('/api/sim/admin/audit?action=image.gc&limit=100');
    assert.equal(audit.status, 200, JSON.stringify(audit.body));
    const entries = audit.body.items || [];
    assert.equal(entries.length, 1, JSON.stringify(entries));
    assert.equal(entries[0].target?.imageId, unusedId);
    assert.deepEqual(entries[0].target?.refs, [UNUSED]);
    assert.equal(entries[0].detail?.reason, 'unused');

    // Idempotent: nothing else is a candidate.
    assert.deepEqual((await team.stack.server.ctx.imageGc.runOnce()).removed, []);
    assert.equal(imageId(KEPT), keptId);
    assert.equal(imageId(LOCAL), localId);
  } finally {
    await stopTeam(team);
  }
});

t('AC-P1-14: a push over SIM_IMAGE_STORAGE_QUOTA without evictable images is refused with 413', async () => {
  const KEPT = `e2etest/quota-${RAND}:kept`;
  const REJECTED = `e2etest/quota-${RAND}:rejected`;
  const keptId = uniqueImage(KEPT);
  const rejectedId = uniqueImage(REJECTED);
  const keptArchive = savedArchive(KEPT);
  const rejectedArchive = savedArchive(REJECTED);
  const keptSize = Number(docker(['image', 'inspect', '--format', '{{.Size}}', KEPT]).trim());
  assert.ok(keptSize > 0);
  // Room for KEPT only: the second push (KEPT is baseline-referenced, so not evictable) does not fit.
  const quota = Math.max(keptSize, keptArchive.length) + MiB;

  const team = await startTeam({ imageStorageQuota: quota });
  try {
    const alice = await team.login(ALICE, { tokenName: 'e2e-ops' });
    const apiA = team.as(alice.token);
    const p1 = await upload(team, alice.token, KEPT, keptArchive);
    assert.equal(p1.status, 201, JSON.stringify(p1.body));
    assert.equal(p1.body.imageId, keptId);
    const used = p1.body.sizeBytes;
    assert.ok(used > 0 && used + rejectedArchive.length > quota, `used ${used} + ${rejectedArchive.length} > ${quota}`);

    const config = loadGolden('sim-rest', { services: { 'store-api': { image: KEPT } } });
    const bl = await apiA('/api/sim/baselines', { method: 'POST', body: { name: `quota-${RAND}`, config } });
    assert.equal(bl.status, 201, JSON.stringify(bl.body));

    const p2 = await upload(team, alice.token, REJECTED, rejectedArchive);
    assert.equal(p2.status, 413, JSON.stringify(p2.body));
    assert.equal(p2.body.code, 'storage-quota-exceeded');
    assert.equal(p2.body.quota, quota);
    assert.equal(p2.body.used, used);

    // Nothing was evicted or registered.
    assert.equal((await apiA(`/api/sim/images/${encodeURIComponent(REJECTED)}`)).status, 404);
    const kept = await apiA(`/api/sim/images/${encodeURIComponent(KEPT)}`);
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.equal(imageId(KEPT), keptId);
    assert.equal(imageId(REJECTED), rejectedId, 'local image of the refused push untouched');
  } finally {
    await stopTeam(team);
  }
});

// ---------------------------------------------------------------------------------------------

t('AC-P1-15: SIM_MEMORY_HEADROOM limits runs (429 capacity-exceeded) and GET /admin/capacity shows it', async () => {
  const memTotal = Number(docker(['info', '--format', '{{.MemTotal}}']).trim());
  assert.ok(memTotal > 0, 'docker host memory');
  const config = loadGolden('sim-rest');
  // sim-rest: driver 128 MiB + 3 × (proxy 128 MiB + target 256 MiB).
  const requested = 128 * MiB + 3 * (128 + 256) * MiB;

  // 1) Tiny headroom: no run fits at all.
  const tiny = await startTeam({ memoryHeadroom: 1e-6 });
  try {
    const admin = await tiny.login(ADMIN, { tokenName: 'e2e-ops' });
    const alice = await tiny.login(ALICE, { tokenName: 'e2e-ops' });
    const r = await tiny.as(alice.token)('/api/sim/runs', { method: 'POST', body: { config } });
    assert.equal(r.status, 429, JSON.stringify(r.body));
    assert.equal(r.body.code, 'capacity-exceeded');
    assert.equal(r.body.requested, requested);
    assert.equal(r.body.reserved, 0);
    assert.equal(r.body.limit, Math.floor(memTotal * 1e-6));
    const runs = await tiny.as(alice.token)('/api/sim/runs');
    assert.deepEqual(runs.body.items, [], 'no run created');
    const cap = await tiny.as(admin.token)('/api/sim/admin/capacity');
    assert.equal(cap.status, 200, JSON.stringify(cap.body));
    assert.equal(cap.body.memTotal, memTotal);
    assert.equal(cap.body.limit, r.body.limit);
    assert.equal(cap.body.reserved, 0);
    assert.deepEqual(cap.body.runs, []);
    const member = await tiny.as(alice.token)('/api/sim/admin/capacity');
    assert.equal(member.status, 403, JSON.stringify(member.body));
  } finally {
    await stopTeam(tiny);
  }

  // 2) Headroom for one sim-rest run: the second one is refused and the capacity API shows the reservation.
  const headroom = (1.5 * requested) / memTotal;
  const team = await startTeam({ memoryHeadroom: headroom });
  try {
    const admin = await team.login(ADMIN, { tokenName: 'e2e-ops' });
    const alice = await team.login(ALICE, { tokenName: 'e2e-ops' });
    const apiA = team.as(alice.token);
    const limit = Math.floor(memTotal * headroom);
    const first = await apiA('/api/sim/runs', { method: 'POST', body: { config } });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const runId = first.body.runId;

    const second = await apiA('/api/sim/runs', { method: 'POST', body: { config } });
    assert.equal(second.status, 429, JSON.stringify(second.body));
    assert.equal(second.body.code, 'capacity-exceeded');
    assert.equal(second.body.requested, requested);
    assert.equal(second.body.reserved, requested);
    assert.equal(second.body.limit, limit);

    await team.waitForStatus(apiA, runId, ['running', 'degraded']);
    const cap = await team.as(admin.token)('/api/sim/admin/capacity');
    assert.equal(cap.status, 200, JSON.stringify(cap.body));
    assert.equal(cap.body.memTotal, memTotal);
    assert.equal(cap.body.limit, limit);
    assert.equal(cap.body.reserved, requested);
    assert.equal(cap.body.runs.length, 1, JSON.stringify(cap.body.runs));
    assert.equal(cap.body.runs[0].runId, runId);
    assert.equal(cap.body.runs[0].reservationBytes, requested);
    assert.equal(cap.body.runs[0].owner?.email, ALICE);
    assert.ok(['running', 'degraded'].includes(cap.body.runs[0].status));
    assert.ok(cap.body.usage && 'memBytes' in cap.body.usage && 'cpuPercent' in cap.body.usage, JSON.stringify(cap.body.usage));

    // Stopping releases the reservation.
    await apiA(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
    await team.waitForStatus(apiA, runId, ['stopped']);
    const after2 = await team.as(admin.token)('/api/sim/admin/capacity');
    assert.equal(after2.body.reserved, 0, JSON.stringify(after2.body));
    assert.deepEqual(after2.body.runs, []);
  } finally {
    await stopTeam(team);
  }
});
