// Designer watcher: polls protocols used by running runs for newer Target versions (M3 §S7).
//
// Every config.designerPollMs the watcher lists the running runs, and for every Designer serve of their services
// compares the Target (services.serves[].targetVersion) with the catalog:
//   - released: the highest released version (pre-releases included when the Target was requested as
//     'latest-pre' or is itself a pre-release) newer than T  -> available = '<version>';
//   - draft (protocols[].allowDraft only): the Designer working copy changed since T (a draft T: higher Designer
//     revision; a released T: different spec)                 -> available = 'current' (+ draft { version, revision }).
// Each (run, service, protocol, current, available) is published once as SSE `alert { kind: 'target-update', ... }`
// and stored in services.targetUpdate (the latest one) and services.targetUpdates[] (one per protocol).
// Approving it = POST .../plan/recompile { targetVersions: { '<protocolId>': available } } (runs/recompile.js).
import { compareSemver, parseSemver } from 'protocol-designer/versioning';

const WATCHED_STATUSES = ['running', 'degraded'];
const lower = (s) => String(s ?? '').toLowerCase();

/** Semver comparison that never throws (non-semver strings compare as equal). */
function newer(a, b) {
  if (!parseSemver(a) || !parseSemver(b)) return false;
  return compareSemver(a, b) > 0;
}

const isPre = (v) => (parseSemver(v)?.pre?.length ?? 0) > 0;

/** Whether the run config allows the working copy for this serve record. */
function draftAllowed(run, record) {
  if (record?.allowDraft === true || record?.targetDraft === true) return true;
  return (run?.config?.protocols || []).some((p) => p?.allowDraft === true && (
    p.ref === record?.protocolId || lower(p.ref) === lower(record?.name) || lower(p.ref) === lower(record?.protocol)));
}

/** Whether the Target was requested as 'latest-pre' (record field, else the run config protocols entry). */
function wantsPre(run, record) {
  if (record?.targetRequested) return record.targetRequested === 'latest-pre';
  return (run?.config?.protocols || []).some((p) => p?.version === 'latest-pre' && (
    p.ref === record?.protocolId || lower(p.ref) === lower(record?.name) || lower(p.ref) === lower(record?.protocol)));
}

const alertKey = (runId, serviceId, u) => `${runId}:${serviceId}:${u.protocolId}:${u.current}>${u.available}${u.draft ? `#${u.draft.revision}` : ''}`;

function sameUpdate(a, b) {
  return !!a && !!b && a.protocolId === b.protocolId && a.current === b.current && a.available === b.available
    && (a.draft?.revision ?? null) === (b.draft?.revision ?? null);
}

/**
 * Creates the Designer watcher (interval config.designerPollMs).
 * On a newer version it publishes SSE `alert { kind: 'target-update', serviceId, protocolId, current, available }`
 * and stores services.targetUpdate.
 * @param {object} ctx Application context (catalog, store, hub, config.designerPollMs, log).
 * @returns {{ start: () => Promise<void>, stop: () => Promise<void>, checkOnce: () => Promise<{ alerts: object[] }> }}
 */
export function createDesignerWatch(ctx) {
  const log = ctx?.log || {};
  const published = new Set();
  let timer = null;
  let running = null; // in-flight checkOnce promise
  let stopped = true;

  function publish(runId, data) {
    try {
      ctx.hub?.publish?.(runId, 'alert', data);
    } catch (err) {
      log.warn?.({ err: err?.message }, 'hub publish failed');
    }
  }

  async function listWatchedRuns() {
    const out = [];
    let cursor;
    do {
      const page = await ctx.store.runs.list({ status: WATCHED_STATUSES, limit: 1000, cursor });
      out.push(...(page?.items || []));
      cursor = page?.nextCursor || null;
    } while (cursor);
    return out;
  }

  /** Candidate updates of one serve record (cached catalog lookups per check). */
  async function candidates(run, record, cache) {
    const { catalog } = ctx;
    const out = [];
    const pid = record.protocolId;
    const current = record.targetVersion;
    if (!pid || !current) return out;

    // Released versions.
    const includePre = wantsPre(run, record) || isPre(current);
    const relKey = `${pid}|${includePre}`;
    if (!cache.released.has(relKey)) {
      cache.released.set(relKey, await catalog.latestVersionString(pid, { includePre }).catch((err) => {
        log.warn?.({ protocolId: pid, err: err?.message }, 'designer watch: version lookup failed');
        return null;
      }));
    }
    const latest = cache.released.get(relKey);
    // (A draft Target compares its working copy version: a newer release supersedes the draft too.)
    if (latest && newer(latest, current)) out.push({ protocolId: pid, current, available: latest });

    // Working copy (allowDraft only).
    if (draftAllowed(run, record) && typeof catalog.workingCopyInfo === 'function') {
      if (!cache.drafts.has(pid)) {
        cache.drafts.set(pid, await catalog.workingCopyInfo(pid).catch((err) => {
          log.warn?.({ protocolId: pid, err: err?.message }, 'designer watch: working copy lookup failed');
          return null;
        }));
      }
      const wc = cache.drafts.get(pid);
      if (wc) {
        let changed;
        if (record.targetDraft) {
          const was = record.targetDraftRevision;
          changed = typeof wc.draftRevision === 'number' && typeof was === 'number' ? wc.draftRevision > was : false;
        } else {
          const planHash = cache.planHashes.get(`${run._id}:${record.serviceId}`)?.get(pid);
          changed = !!planHash && planHash !== wc.specHash;
        }
        if (changed) {
          out.push({ protocolId: pid, current, available: 'current', draft: { version: wc.version, revision: wc.draftRevision } });
        }
      }
    }
    return out;
  }

  async function targetHashes(runId, serviceId) {
    const plan = await ctx.store.plans.latest(runId, serviceId);
    const m = new Map();
    for (const p of plan?.protocols || []) if (p?.protocolId && p.target?.specHash) m.set(p.protocolId, p.target.specHash);
    return m;
  }

  async function checkNow() {
    const alerts = [];
    if (!ctx?.store || !ctx?.catalog || typeof ctx.catalog.latestVersionString !== 'function') return { alerts };
    const cache = { released: new Map(), drafts: new Map(), planHashes: new Map() };
    const runs = await listWatchedRuns();
    for (const run of runs) {
      const runId = run._id;
      let services;
      try {
        services = await ctx.store.services.listByRun(runId);
      } catch (err) {
        log.warn?.({ runId, err: err?.message }, 'designer watch: services lookup failed');
        continue;
      }
      for (const service of services) {
        const serves = Array.isArray(service.serves) ? service.serves : [];
        if (!serves.some((r) => r?.protocolId)) continue;
        const serviceId = service.serviceId;
        if (serves.some((r) => r?.protocolId && draftAllowed(run, r) && !r.targetDraft)) {
          cache.planHashes.set(`${runId}:${serviceId}`, await targetHashes(runId, serviceId));
        }
        const stored = Array.isArray(service.targetUpdates) ? service.targetUpdates : service.targetUpdate ? [service.targetUpdate] : [];
        const found = [];
        for (const record of serves) {
          if (!record?.protocolId) continue;
          for (const u of await candidates(run, { ...record, serviceId }, cache)) found.push(u);
        }
        const fresh = found.filter((u) => {
          const key = alertKey(runId, serviceId, u);
          if (published.has(key)) return false;
          if (stored.some((s) => sameUpdate(s, u))) {
            published.add(key); // already published before a restart
            return false;
          }
          return true;
        });
        if (!fresh.length) continue;
        const detectedAt = new Date();
        const entries = fresh.map((u) => ({ ...u, detectedAt }));
        const byProtocol = new Map(stored.filter((s) => s?.protocolId).map((s) => [s.protocolId, s]));
        for (const e of entries) byProtocol.set(e.protocolId, e);
        try {
          await ctx.store.services.upsert(runId, serviceId, {
            targetUpdate: entries[entries.length - 1],
            targetUpdates: [...byProtocol.values()],
          });
        } catch (err) {
          log.warn?.({ runId, serviceId, err: err?.message }, 'designer watch: storing targetUpdate failed');
          continue; // retried on the next poll
        }
        for (const e of entries) {
          published.add(alertKey(runId, serviceId, e));
          const data = {
            kind: 'target-update',
            serviceId,
            protocolId: e.protocolId,
            current: e.current,
            available: e.available,
            ...(e.draft && { draft: e.draft }),
          };
          publish(runId, data);
          alerts.push({ runId, ...data });
          log.info?.({ runId, serviceId, protocolId: e.protocolId, current: e.current, available: e.available }, 'designer watch: target update available');
        }
      }
    }
    return { alerts };
  }

  /** One check; concurrent callers share the in-flight check. */
  function checkOnce() {
    if (running) return running;
    running = checkNow().finally(() => {
      running = null;
    });
    return running;
  }

  function schedule() {
    if (stopped) return;
    const ms = Number(ctx?.config?.designerPollMs);
    timer = setTimeout(async () => {
      timer = null;
      try {
        await checkOnce();
      } catch (err) {
        log.warn?.({ err: err?.message }, 'designer watch: check failed');
      }
      schedule();
    }, ms);
    timer.unref?.();
  }

  return {
    async start() {
      const ms = Number(ctx?.config?.designerPollMs);
      if (!stopped || !ctx?.store || !ctx?.catalog || !Number.isFinite(ms) || ms <= 0) return;
      stopped = false;
      schedule();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (running) await running.catch(() => {});
    },
    checkOnce,
  };
}
