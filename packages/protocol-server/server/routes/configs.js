// Simulation config validation and storage.
import { Router } from 'express';
import YAML from 'yaml';
import { parseConfig } from '@airsim/shared/config-schema';
import { substituteVars, applyOverlay } from '@airsim/shared/overlay';
import { HttpError } from '../errors.js';

/**
 * Resolves a config request value (object or YAML/JSON text) to a validated, normalized config.
 * @param {{ config?: unknown, set?: object, vars?: Record<string, string> }} body Request body.
 * @param {Record<string, string | undefined>} [env] Variables for ${VAR} substitution.
 * @returns {{ ok: boolean, errors: Array<{ path: string, message: string }>, warnings: Array<{ code: string, path: string, message: string }>, config: object | null }}
 */
export function resolveConfigInput(body, env = process.env) {
  let raw = body?.config;
  if (raw === undefined || raw === null || raw === '') {
    return { ok: false, errors: [{ path: 'config', message: 'config is required' }], config: null };
  }
  if (typeof raw === 'string') {
    const sub = substituteVars(raw, { ...env, ...(body.vars || {}) });
    if (sub.missing.length) {
      return {
        ok: false,
        errors: sub.missing.map((n) => ({ path: '', message: `undefined variable "${n}" (use \${${n}:-default})` })),
        config: null,
      };
    }
    try {
      raw = YAML.parse(sub.text);
    } catch (err) {
      return { ok: false, errors: [{ path: '', message: `YAML parse error: ${err.message}` }], config: null };
    }
  }
  if (body.set && typeof body.set === 'object' && raw && typeof raw === 'object') {
    const ov = applyOverlay(raw, body.set);
    if (ov.errors?.length) return { ok: false, errors: ov.errors, config: null };
    raw = ov.config;
  }
  const res = parseConfig(raw);
  return { ok: res.ok, errors: res.errors, warnings: res.warnings ?? [], config: res.ok ? res.config : null };
}

/** Like resolveConfigInput but throws HttpError 400 config-invalid on failure; returns { config, warnings }. */
export function requireValidConfigResult(body) {
  const res = resolveConfigInput(body);
  if (!res.ok) {
    throw new HttpError(400, 'config-invalid', 'Simulation config is invalid', { errors: res.errors });
  }
  return { config: res.config, warnings: res.warnings };
}

/** Like resolveConfigInput but throws HttpError 400 config-invalid on failure. */
export function requireValidConfig(body) {
  return requireValidConfigResult(body).config;
}

/**
 * Creates the configs router. Mounted at /api/sim/configs.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createConfigsRouter(ctx) {
  const router = Router({ mergeParams: true });

  router.post('/validate', (req, res) => {
    const { ok, errors, warnings, config } = resolveConfigInput(req.body || {});
    res.json({ ok, errors, warnings, config });
  });

  return router;
}
