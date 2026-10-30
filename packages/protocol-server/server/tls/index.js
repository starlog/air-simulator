// Run CA and leaf certificates (docs/m4-contracts.md §S6, §K2). The CA lives in memory only: it is never stored
// in Mongo, logs, exports or archives. Proxies get leaf certificates/keys, Targets only the CA certificate.
import crypto from 'node:crypto';
import net from 'node:net';
import forge from 'node-forge';
import { HttpError } from '../errors.js';

const { pki, md } = forge;

/** Validity of the Run CA and of its leaf certificates. */
export const RUN_TLS_VALIDITY_MS = 2 * 24 * 3600 * 1000;
/** Clock skew allowance (notBefore is set this far in the past). */
const SKEW_MS = 60 * 1000;
const KEY_BITS = 2048;

function serialNumber() {
  const b = crypto.randomBytes(16);
  b[0] &= 0x7f; // positive ASN.1 INTEGER
  return b.toString('hex');
}

/**
 * Normalizes SAN names: strings, trimmed, deduplicated, empty entries dropped.
 * @param {string[]} names
 * @returns {string[]}
 */
function normalizeNames(names) {
  const list = Array.isArray(names) ? names : [names];
  const out = [];
  for (const n of list) {
    const s = typeof n === 'string' ? n.trim() : '';
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * Creates an in-memory Run CA (node-forge, RSA 2048, valid 2 days). Never stored in Mongo, logs, exports or archives.
 * @param {{ runId?: string, now?: () => number }} [options] `runId` only names the CA subject.
 * @returns {{ ca: { certPem: string | null }, issue: (names: string[]) => { certPem: string, keyPem: string },
 *   dispose: () => void }}
 */
export function createRunTls({ runId, now = Date.now } = {}) {
  const created = now();
  const notBefore = new Date(created - SKEW_MS);
  const notAfter = new Date(created + RUN_TLS_VALIDITY_MS);

  let caKey = pki.rsa.generateKeyPair({ bits: KEY_BITS });
  const caCert = pki.createCertificate();
  caCert.publicKey = caKey.publicKey;
  caCert.serialNumber = serialNumber();
  caCert.validity.notBefore = notBefore;
  caCert.validity.notAfter = notAfter;
  const caSubject = [
    { name: 'commonName', value: `air-simulator Run CA${runId ? ` ${runId}` : ''}`.slice(0, 64) },
    { name: 'organizationName', value: 'air-simulator' },
  ];
  caCert.setSubject(caSubject);
  caCert.setIssuer(caSubject);
  caCert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  caCert.sign(caKey.privateKey, md.sha256.create());
  const caKeyId = caCert.generateSubjectKeyIdentifier().getBytes();

  const ca = { certPem: pki.certificateToPem(caCert) };

  /**
   * Issues a leaf certificate signed by the Run CA. Names become the SAN entries: IP literals as IP addresses,
   * everything else as DNS names (the first name is also the subject CN).
   * @param {string[]} names
   * @returns {{ certPem: string, keyPem: string }} keyPem is a PKCS#1 'RSA PRIVATE KEY' PEM (usable by node:tls).
   * @throws {HttpError} 400 tls-names-required when no name is given; 409 tls-ca-unavailable after dispose().
   */
  function issue(names) {
    if (!caKey) throw new HttpError(409, 'tls-ca-unavailable', 'the Run CA was disposed');
    const list = normalizeNames(names);
    if (!list.length) throw new HttpError(400, 'tls-names-required', 'a leaf certificate needs at least one name');
    const keys = pki.rsa.generateKeyPair({ bits: KEY_BITS });
    const cert = pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = serialNumber();
    cert.validity.notBefore = notBefore;
    cert.validity.notAfter = notAfter;
    cert.setSubject([{ name: 'commonName', value: list[0].slice(0, 64) }]);
    cert.setIssuer(caSubject);
    cert.setExtensions([
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: list.map((value) => (net.isIP(value) ? { type: 7, ip: value } : { type: 2, value })) },
      { name: 'authorityKeyIdentifier', keyIdentifier: caKeyId },
    ]);
    cert.sign(caKey.privateKey, md.sha256.create());
    return { certPem: pki.certificateToPem(cert), keyPem: pki.privateKeyToPem(keys.privateKey) };
  }

  /** Drops the CA key material: issue() fails afterwards and ca.certPem becomes null. */
  function dispose() {
    caKey = null;
    ca.certPem = null;
  }

  return { ca, issue, dispose };
}
