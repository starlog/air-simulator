// Plan compilation API.
import { Router } from 'express';
import { requireValidConfig } from './configs.js';

function summarizeCauses(causes) {
  if (!Array.isArray(causes) || !causes.length) return '';
  return causes
    .map((c) => (typeof c === 'string' ? c : c?.summary || c?.message || c?.code || c?.kind || c?.type || JSON.stringify(c)))
    .join('; ');
}

/** Maps a prepared service to the preview shape. */
export function previewService(s) {
  // Declaration source per protocol ('config' or 'cli' from an overlay --declare).
  const declaredSource = new Map();
  for (const v of s.serves || []) {
    if (!v.declared?.source) continue;
    for (const k of [v.protocol, v.name]) if (k) declaredSource.set(k, v.declared.source);
  }
  const operations = [];
  for (const proto of s.plan?.protocols || []) {
    const source = declaredSource.get(proto.protocolId) ?? declaredSource.get(proto.name);
    for (const op of proto.operations || []) {
      operations.push({
        protocol: proto.name,
        key: op.key,
        classification: op.classification,
        decision: op.decision,
        decidedBy: op.decidedBy,
        ...(op.decidedBy === 'declared' && source ? { declaredSource: source } : {}),
        causes: summarizeCauses(op.causes),
      });
    }
  }
  return {
    serviceId: s.serviceId,
    virtual: !!s.virtual,
    image: s.image ?? null,
    metadata: s.metadata ?? null,
    serves: (s.serves || []).map((v) => ({
      protocol: v.protocol,
      name: v.name,
      type: v.type,
      port: v.port,
      S: v.supportedVersion ?? null,
      T: v.targetVersion ?? null,
      resolvedBy: v.supportedResolvedBy ?? null,
      ...(v.floorOf ? { floorOf: v.floorOf } : {}),
      ...(v.declared ? { declared: v.declared } : {}),
    })),
    operations,
    warnings: s.plan?.warnings || [],
  };
}

/**
 * Creates the plans router. Mounted at /api/sim/plans.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createPlansRouter(ctx) {
  const router = Router({ mergeParams: true });

  router.post('/preview', async (req, res, next) => {
    try {
      const config = requireValidConfig(req.body || {});
      const prep = await ctx.controller.prepare(config, { dryRun: true });
      const globalWarnings = (prep.warnings || []).filter((w) => !w.serviceId);
      const services = (prep.services || []).map((s) => {
        const out = previewService(s);
        const extra = (prep.warnings || []).filter((w) => w.serviceId === s.serviceId);
        // prepare-level warnings already include plan warnings; keep them de-duplicated.
        out.warnings = extra.length ? extra : out.warnings;
        return out;
      });
      res.json({ services, protocols: prep.protocols || [], warnings: globalWarnings });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
