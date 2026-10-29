// HTTP error type and express error middleware.

/** Error carrying an HTTP status, a machine-readable code and optional details. */
export class HttpError extends Error {
  /**
   * @param {number} status HTTP status code.
   * @param {string} code Machine-readable error code (e.g. 'not_found').
   * @param {string} [message] Human-readable message.
   * @param {Record<string, unknown>} [details] Extra fields merged into the JSON response.
   */
  constructor(status, code, message, details) {
    super(message || code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details || undefined;
  }
}

/**
 * Express error middleware responding { error, code, ...details }.
 * Unknown errors become 500 'internal_error'; body-parser errors keep their status.
 * @param {any} err
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function errorMiddleware(err, req, res, next) {
  if (res.headersSent) return next(err);
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, code: err.code, ...(err.details || {}) });
    return;
  }
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status < 500 && err?.type) {
    // body-parser / express client errors (e.g. invalid JSON, payload too large)
    res.status(status).json({ error: err.message, code: String(err.type).replace(/\./g, '_') });
    return;
  }
  if (status >= 500 && req?.log?.error) req.log.error({ err }, 'unhandled error');
  res.status(status).json({ error: status >= 500 ? 'Internal Server Error' : String(err?.message || 'Error'), code: status >= 500 ? 'internal_error' : 'error' });
}
