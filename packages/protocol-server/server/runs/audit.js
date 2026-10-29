// Bypass audit (PRD §4.3 rule 11, FR-4.4): a Target may only be attached to its own Service network,
// must not publish ports and must not use the host network mode.

/** Default audit interval while a Run is running. */
export const AUDIT_INTERVAL_MS = 30000;

function hasBindings(map) {
  return Object.values(map || {}).some((b) => Array.isArray(b) && b.some((x) => x && (x.HostPort || x.HostIp)));
}

/**
 * Audits one Target container.
 * @param {object} inspect docker container inspect result.
 * @param {string} expectedNetwork name of the Target's Service network.
 * @returns {Array<{ code: string, message: string, networks?: string[] }>} violations (empty when compliant).
 */
export function auditTarget(inspect, expectedNetwork) {
  const violations = [];
  const hc = inspect?.HostConfig || {};
  const mode = String(hc.NetworkMode || '');
  if (mode === 'host') {
    violations.push({ code: 'host-network', message: 'target uses the host network mode' });
  } else if (mode.startsWith('container:')) {
    violations.push({ code: 'shared-network-namespace', message: `target shares the network namespace of ${mode.slice(10)}` });
  }
  const networks = Object.keys(inspect?.NetworkSettings?.Networks || {});
  const extra = networks.filter((n) => n !== expectedNetwork);
  if (extra.length) {
    violations.push({ code: 'unexpected-network', message: `target is attached to other networks: ${extra.join(', ')}`, networks: extra });
  }
  if (mode !== 'host' && !networks.includes(expectedNetwork)) {
    violations.push({ code: 'missing-network', message: `target is not attached to its service network ${expectedNetwork}` });
  }
  if (hasBindings(hc.PortBindings) || hasBindings(inspect?.NetworkSettings?.Ports) || hc.PublishAllPorts) {
    violations.push({ code: 'published-ports', message: 'target publishes ports on the host' });
  }
  return violations;
}

/**
 * Runs `fn` every `intervalMs` (never overlapping; the timer does not keep the process alive).
 * @param {() => Promise<void>|void} fn
 * @param {number} [intervalMs]
 * @param {{ warn?: Function }} [log]
 * @returns {{ stop: () => void, tick: () => Promise<void> }}
 */
export function startAuditLoop(fn, intervalMs = AUDIT_INTERVAL_MS, log) {
  let running = null;
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    if (running) return running;
    running = (async () => {
      try {
        await fn();
      } catch (err) {
        log?.warn?.({ err: err?.message }, 'audit tick failed');
      } finally {
        running = null;
      }
    })();
    return running;
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
