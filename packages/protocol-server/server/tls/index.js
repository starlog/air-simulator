// Run CA and leaf certificates (docs/m4-contracts.md §S6). Stub until the server-tls task fills it in.
import { HttpError } from '../errors.js';

/**
 * Creates an in-memory Run CA (node-forge, RSA 2048, valid 2 days). Never stored in Mongo, logs, exports or archives.
 * @returns {{ ca: { certPem: string | null }, issue: (names: string[]) => { certPem: string, keyPem: string },
 *   dispose: () => void }}
 */
export function createRunTls() {
  const ca = { certPem: null };

  /**
   * Issues a leaf certificate signed by the Run CA with the given DNS names as SAN.
   * @param {string[]} names
   * @returns {{ certPem: string, keyPem: string }}
   */
  function issue(names) {
    void names;
    throw new HttpError(501, 'not-implemented', 'run TLS is not implemented yet');
  }

  /** Drops the CA key material. */
  function dispose() {}

  return { ca, issue, dispose };
}
