// WebSocket ingress handler (FR-5.4): handshakes on 'protocol' listeners for WebSocket protocols.
//
// Skeleton: today's raw passthrough (pipeUpgrade, decision 'passthrough'). A later task
// replaces the body of handleWsUpgrade; keep its name and signature.

/**
 * Handles an HTTP upgrade (Upgrade: websocket) addressed to a WebSocket protocol.
 * @param {object} ctx { req, socket, head, plan, listener, protocol, query, peerFrom, traceId }
 * @param {object} h Listener helpers built by startIngress (capture, pipeUpgrade, completeExchange, ...).
 * @returns {void}
 */
export function handleWsUpgrade(ctx, h) {
  const { req, socket, head, plan, listener } = ctx;
  const capture = h.captureFor ? h.captureFor(plan) : h.capture;
  const { path, query } = h.splitUrl(req.url);
  const rec = capture.startHttp({
    method: req.method,
    path,
    query,
    headers: req.headers,
    direction: 'ingress',
    kind: 'http',
    traceId: ctx.traceId,
    peer: { from: ctx.peerFrom ?? capture.peerOf(socket.remoteAddress), to: h.serviceIdOf ? h.serviceIdOf(plan) : plan.serviceId ?? null },
  });
  rec.setDecision({ decision: 'passthrough', decidedBy: 'policy', reason: 'upgrade' });
  h.pipeUpgrade({
    req,
    socket,
    head,
    host: h.targetHost,
    port: listener.targetPort,
    rec,
    setHeaders: { 'x-air-trace-id': rec.traceId },
    responseHeaders: h.responseHeaders(plan, rec, 'passthrough'),
    overrideResponseHeaders: true,
    timeoutMs: h.upstreamTimeoutOf(plan),
    sockets: h.sockets,
    metrics: h.metrics,
    onDone: () => h.completeExchange(rec),
  });
}
