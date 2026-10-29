// Secret encryption (config.secretKey, AES-256-GCM 'enc:v1:...') and masking of run configs (M3 §S11).
// Stub created by server-wiring-m3; the secrets feature task replaces the bodies, keeping the export names.

/** Prefix of encrypted values. */
export const ENC_PREFIX = 'enc:v1:';
/** Env keys whose values are treated as secrets. */
export const SECRET_ENV_KEY_RE = /(SECRET|TOKEN|PASSWORD|KEY)/i;
/** Replacement shown to viewers who are neither the owner nor an admin. */
export const MASK = '****';

/**
 * Creates the secrets service.
 * @param {object} ctx Application context (config.secretKey, auth, log).
 * @returns {{
 *   encrypt: (value: string) => string,
 *   decrypt: (value: string) => string,
 *   maskConfig: (config: object, viewer: object|undefined, run: object) => object,
 *   maskRun: (run: object, viewer: object|undefined) => object
 * }}
 *   maskRun returns the API run object with config secrets shown as '****' unless the viewer is the owner or an
 *   admin (then decrypted).
 */
export function createSecrets(ctx) {
  // No-ops until implemented: values pass through unchanged.
  return {
    encrypt(value) {
      return value;
    },
    decrypt(value) {
      return value;
    },
    maskConfig(config, viewer, run) {
      return config;
    },
    maskRun(run, viewer) {
      return run;
    },
  };
}
