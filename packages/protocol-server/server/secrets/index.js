// Secret encryption (config.secretKey, AES-256-GCM 'enc:v1:...') and masking of run configs (M3 §S11).
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import YAML from 'yaml';

/** Prefix of encrypted values. */
export const ENC_PREFIX = 'enc:v1:';
/** Env keys whose values are treated as secrets. */
export const SECRET_ENV_KEY_RE = /(SECRET|TOKEN|PASSWORD|KEY)/i;
/** Replacement shown to viewers who are neither the owner nor an admin. */
export const MASK = '****';

const IV_LEN = 12;
const TAG_LEN = 16;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Maps every secret env entry of a config: all `secretEnv` values and `env` values whose key looks secret.
 * Returns a copy; the input is untouched.
 * @param {object} config
 * @param {(value: any) => any} fn
 * @returns {object}
 */
function mapSecretEntries(config, fn) {
  if (!isObj(config) || !Array.isArray(config.services)) return config;
  return {
    ...config,
    services: config.services.map((s) => {
      if (!isObj(s)) return s;
      const out = { ...s };
      if (isObj(s.secretEnv)) out.secretEnv = Object.fromEntries(Object.entries(s.secretEnv).map(([k, v]) => [k, fn(v)]));
      if (isObj(s.env)) {
        out.env = Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, SECRET_ENV_KEY_RE.test(k) ? fn(v) : v]));
      }
      return out;
    }),
  };
}

/**
 * Masks secret env values of baseline YAML text. Text without secrets is returned unchanged; values that are
 * ${VAR} placeholders are not secrets and stay visible.
 * @param {string} text Baseline config YAML.
 * @returns {string}
 */
export function maskConfigText(text) {
  if (typeof text !== 'string' || !text) return text;
  let tree;
  try {
    tree = YAML.parse(text);
  } catch {
    return text;
  }
  let changed = false;
  const mask = (v) => {
    if (v === null || v === undefined || v === '' || (typeof v === 'string' && v.includes('${'))) return v;
    if (v === MASK) return v;
    changed = true;
    return MASK;
  };
  const masked = mapSecretEntries(tree, mask);
  return changed ? YAML.stringify(masked) : text;
}

/**
 * Creates the secrets service.
 * @param {object} ctx Application context (config.secretKey, auth, log).
 * @returns {{
 *   encrypt: (value: string) => string,
 *   decrypt: (value: string) => string,
 *   encryptConfig: (config: object) => object,
 *   maskConfig: (config: object, viewer: object|undefined, run: object) => object,
 *   maskConfigText: (text: string) => string,
 *   maskRun: (run: object, viewer: object|undefined) => object
 * }}
 *   maskRun returns the API run object with config secrets shown as '****' unless the viewer is the owner or an
 *   admin (then decrypted). decrypt passes values without the 'enc:v1:' prefix through unchanged.
 */
export function createSecrets(ctx) {
  const hex = ctx?.config?.secretKey;
  const key = typeof hex === 'string' && /^[0-9a-fA-F]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : randomBytes(32);

  function encrypt(value) {
    const text = String(value ?? '');
    if (text.startsWith(ENC_PREFIX)) return text;
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return ENC_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  }

  function decrypt(value) {
    if (typeof value !== 'string' || !value.startsWith(ENC_PREFIX)) return value;
    const buf = Buffer.from(value.slice(ENC_PREFIX.length), 'base64');
    if (buf.length < IV_LEN + TAG_LEN) throw new Error('invalid encrypted value');
    const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, IV_LEN));
    decipher.setAuthTag(buf.subarray(IV_LEN, IV_LEN + TAG_LEN));
    return Buffer.concat([decipher.update(buf.subarray(IV_LEN + TAG_LEN)), decipher.final()]).toString('utf8');
  }

  /** Owner (or maintainer of a service-token owner) and admins see real values. */
  function canReveal(viewer, run) {
    if (!viewer) return false;
    if (typeof ctx?.auth?.canControlRun === 'function') return !!ctx.auth.canControlRun(viewer, run);
    return viewer.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === viewer.id);
  }

  function encryptConfig(config) {
    return mapSecretEntries(config, (v) => (v === null || v === undefined || typeof v === 'object' ? v : encrypt(v)));
  }

  function maskConfig(config, viewer, run) {
    if (canReveal(viewer, run)) {
      return mapSecretEntries(config, (v) => {
        try {
          return decrypt(v);
        } catch {
          return MASK;
        }
      });
    }
    return mapSecretEntries(config, (v) => (v === null || v === undefined || v === '' ? v : MASK));
  }

  function maskRun(run, viewer) {
    if (!run || !isObj(run.config)) return run;
    return { ...run, config: maskConfig(run.config, viewer, run) };
  }

  return { encrypt, decrypt, encryptConfig, maskConfig, maskConfigText, maskRun };
}
