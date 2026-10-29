// JSON-RPC ingress handler (FR-5.4): per-call decisions for JSON-RPC protocols.
//
// Skeleton: the whole request is forwarded to the Target unchanged (decision 'bypass',
// decidedBy 'policy', reason 'jsonrpc-not-implemented'). A later task replaces the body
// of handleJsonRpc; keep its name and signature.

/**
 * Handles one HTTP request addressed to a JSON-RPC protocol on a 'protocol' listener.
 * The caller (ingress.js) completes ctx.rec through h.completeExchange once the returned
 * promise settles.
 * @param {object} ctx { req, res, rec, plan, listener, protocol, query, peerFrom, traceId,
 *   body? (Buffer: the request body when ingress already read it to select the protocol) }
 * @param {object} h Listener helpers built by startIngress (forwardHttp, readBody, sendLocal, ...).
 * @returns {Promise<void>}
 */
export async function handleJsonRpc(ctx, h) {
  const { req, res, rec, plan, listener, protocol } = ctx;
  const decision = 'bypass';
  rec.setDecision({
    decision,
    decidedBy: 'policy',
    reason: 'jsonrpc-not-implemented',
    protocol: protocol || undefined,
    classification: 'unknown',
  });
  const base = h.responseHeaders(plan, rec, decision);
  await h.forwardHttp({
    req,
    res,
    rec,
    host: h.targetHost,
    port: listener.targetPort,
    path: req.url,
    headers: h.upstreamRequestHeaders(req.headers, { 'x-air-trace-id': rec.traceId }),
    agent: h.agent,
    timeoutMs: h.upstreamTimeoutOf(plan),
    errorHeaders: base,
    body: ctx.body,
    mapResponseHeaders: (headers) => Object.assign(headers, base),
  });
}
