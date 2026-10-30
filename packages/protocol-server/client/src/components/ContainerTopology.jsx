// Container topology view of a run (run dashboard, "컨테이너" toggle of the topology section).
//
// Draws the real Docker layout of a run as an SVG with computed coordinates, in three horizontal lanes:
//   1. external / control (ctl network): the host (exposed URLs) and the Protocol Server (ingest/control);
//   2. sim network: one card per service proxy plus the driver, callers left -> callees right;
//   3. svc networks: under every proxy its own isolated network holding the Target container(s)
//      (replicas stacked as #0, #1, ...), or a dashed "virtual service" box.
// Edges come from the peers metrics (ingress rows, counted at the callee proxy): host -> proxy,
// driver -> proxy and, for a service-to-service call A -> B, the chain A Target -> A proxy (egress),
// A proxy -> B proxy (sim) and B proxy -> B Target(s) (ingress). Expected edges (config consumes, layout
// expectedEdges, expose) that were not observed are dashed grey. Control (ctl) connections are optional.
import { useMemo, useId, useState } from 'react';
import { getLanguage } from '../i18n.js';
import './container-topology.css';

const L = {
  ko: {
    title: '컨테이너 토폴로지',
    empty: '이 Run에는 컨테이너 토폴로지 정보가 없습니다.',
    explain:
      'Target 컨테이너는 자기 svc 네트워크에만 연결되어 있어 모든 호출이 프록시를 거칩니다. 프록시끼리는 sim 네트워크로 통신하고, Protocol Server와는 ctl 네트워크로 연결됩니다.',
    showCtl: '제어 연결 보기',
    laneCtl: '외부 / 제어',
    laneSim: 'sim 네트워크 (서비스 간 통신)',
    laneSvc: 'svc 네트워크 (서비스별 격리망)',
    host: '호스트 (개발자 PC)',
    noExpose: '노출된 URL 없음',
    ps: 'Protocol Server',
    psSub: 'ingest :4310 / control',
    proxy: 'proxy',
    driver: 'Driver',
    driverSub: '부하/시나리오 실행 컨테이너',
    virtualA: '가상 서비스 — Target 없음,',
    virtualB: '프록시가 응답(simulate)',
    restarts: '재시작',
    calls: '호출',
    errors: '오류',
    expected: '예상(미관측)',
    legendObserved: '관측된 호출 (숫자 = 호출 수)',
    legendExpected: '예상되었으나 관측되지 않음',
    legendCtl: 'ctl 연결 (이벤트·하트비트·플랜)',
    legendSim: 'sim 네트워크',
    legendSvc: 'svc 네트워크',
    ingress: '프록시 → Target',
    egress: 'Target → 프록시',
    noSvcNet: 'svc 네트워크 없음',
    container: '컨테이너',
    id: 'ID',
  },
  en: {
    title: 'Container topology',
    empty: 'This run has no container topology.',
    explain:
      'Each Target container is attached only to its own svc network, so every call goes through its proxy. Proxies talk to each other over the sim network and to the Protocol Server over the ctl network.',
    showCtl: 'Show control connections',
    laneCtl: 'External / control',
    laneSim: 'sim network (service-to-service)',
    laneSvc: 'svc networks (isolated per service)',
    host: 'Host (developer PC)',
    noExpose: 'No exposed URLs',
    ps: 'Protocol Server',
    psSub: 'ingest :4310 / control',
    proxy: 'proxy',
    driver: 'Driver',
    driverSub: 'load / scenario container',
    virtualA: 'Virtual service — no Target,',
    virtualB: 'the proxy answers (simulate)',
    restarts: 'restarts',
    calls: 'calls',
    errors: 'errors',
    expected: 'expected (not observed)',
    legendObserved: 'Observed calls (number = calls)',
    legendExpected: 'Expected but not observed',
    legendCtl: 'ctl connection (events, heartbeat, plan)',
    legendSim: 'sim network',
    legendSvc: 'svc network',
    ingress: 'proxy → Target',
    egress: 'Target → proxy',
    noSvcNet: 'no svc network',
    container: 'container',
    id: 'ID',
  },
};

// Geometry (px). One column per service (plus the driver), the proxy card on the sim lane above its svc box.
const MARGIN = 12;
const COL_W = 200;
const CARD_W = 184;
const HOST_W = 300;
const PS_W = 240;
const PS_H = 50;
const LANE_HEAD = 24;
const ARC_H = 58;
const PROXY_H = 92;
const SIM_BOTTOM = 34;
const SVC_HEAD = 40;
const TARGET_H = 74;
const TARGET_GAP = 8;
const TARGET_INSET = 8;
const TARGET_W = CARD_W - 30;
const VIRTUAL_H = 60;
const MONO_CHAR = 6.8;

const arr = (v) => (Array.isArray(v) ? v : []);
const isStr = (v) => typeof v === 'string' && v.length > 0;
const str = (v) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Maps a container / proxy / service status to a CSS modifier. */
/**
 * State of the proxy CONTAINER: `proxy.status` is the proxy's health probe of its Target (e.g. 'starting' for a
 * Target without a health check), so it must not colour the proxy card. Ready proxy = running.
 */
export function proxyState(doc) {
  if (!doc) return '';
  if (doc.proxy?.ready === true) return 'running';
  if (doc.proxy?.ready === false) return 'starting';
  return str(doc.status);
}

export function statusClass(status) {
  const s = String(status ?? 'pending').toLowerCase();
  if (['running', 'ready', 'healthy'].includes(s)) return 'ok';
  if (['failed', 'error', 'unhealthy', 'crashed', 'dead'].includes(s)) return 'bad';
  if (['stopped', 'exited', 'stopping', 'removed', 'finished'].includes(s)) return 'off';
  return 'warn';
}

/** Shortens a string in the middle so it fits `max` characters. */
function fit(s, max) {
  const v = str(s);
  if (v.length <= max) return v;
  if (max <= 3) return v.slice(0, max);
  const head = Math.ceil((max - 1) / 2);
  const tail = max - 1 - head;
  return `${v.slice(0, head)}…${tail ? v.slice(-tail) : ''}`;
}
const charsFor = (px, charW = MONO_CHAR) => Math.max(4, Math.floor(px / charW));
const shortId = (id) => str(id).slice(0, 12);

/** Container / network name without the run prefix (`airsim_<runId>_`). */
function stripRun(name, runId) {
  const v = str(name);
  const prefix = `airsim_${str(runId)}_`;
  return runId && v.startsWith(prefix) ? v.slice(prefix.length) : v;
}

/** { from, to } of a peers row group (the peer may be an object { from, to } or a plain string). */
function edgeOf(group) {
  const peer = group?.peer;
  if (peer && typeof peer === 'object') return { from: str(peer.from), to: str(peer.to ?? group?.serviceId) };
  if (isStr(peer)) return { from: peer, to: str(group?.serviceId) };
  return { from: '', to: str(group?.serviceId) };
}

/** Distinct listener ports of a proxy: { in: [...], out: [...] } (from proxy.listeners, else the topology). */
function listenersOf(doc, topo) {
  const ins = new Set();
  const outs = new Set();
  const listeners = arr(doc?.proxy?.listeners);
  if (listeners.length) {
    for (const l of listeners) {
      if (!Number.isFinite(Number(l?.port))) continue;
      if (l?.direction === 'egress') outs.add(Number(l.port));
      else ins.add(Number(l.port));
    }
  } else {
    for (const l of arr(topo?.ingress)) if (Number.isFinite(Number(l?.port))) ins.add(Number(l.port));
    for (const l of arr(topo?.egress)) if (Number.isFinite(Number(l?.port))) outs.add(Number(l.port));
  }
  const sort = (s) => [...s].sort((a, b) => a - b);
  return { in: sort(ins), out: sort(outs) };
}

/** Target containers of a service: one per replica (topology names/IPs merged with the service doc). */
function targetsOf(topo, doc, image, override) {
  const reps = arr(doc?.replicas);
  const names = arr(topo?.containers?.targets);
  const ips = arr(topo?.networks?.svc?.targetIps);
  const ids = arr(doc?.docker?.targetIds);
  const n = Math.max(reps.length, names.length, ips.length, 1);
  const status = override || doc?.status;
  return Array.from({ length: n }, (_, i) => {
    const rep = reps.find((r) => r?.replica === i) || reps[i] || null;
    return {
      replica: i,
      replicated: n > 1,
      name: str(names[i] ?? (i === 0 ? topo?.containers?.target : '')),
      id: str(rep?.containerId ?? ids[i] ?? (i === 0 ? doc?.docker?.targetId : '')),
      ip: str(rep?.ip ?? ips[i] ?? (i === 0 ? topo?.networks?.svc?.targetIp ?? doc?.docker?.targetIp : '')),
      state: str(n > 1 ? rep?.state ?? status : status ?? rep?.state),
      restarts: num(rep?.restarts ?? doc?.restarts),
      image,
    };
  });
}

/**
 * Builds the drawing model of a run: services in column order, driver, networks and edges.
 * @param {object} run GET /runs/:id
 * @param {object[]|{series: object[]}} peers GET /runs/:id/metrics?groupBy=serviceId,peer,direction (series)
 * @param {object} [layout] GET /runs/:id/layout (expectedEdges)
 * @param {Record<string,string>} [overrides] live service statuses (SSE)
 */
export function buildContainerModel(run, peers, layout, overrides = {}) {
  const topo = run?.topology;
  if (!topo || !Array.isArray(topo.services)) return null;
  const runId = str(run?.runId ?? topo.runId);
  const docs = new Map(arr(run?.services).map((s) => [str(s?.serviceId), s]));
  const cfg = new Map(arr(run?.config?.services).map((s) => [str(s?.id), s]));
  const nets = arr(topo.networks);
  const ctlNet = nets.find((n) => n?.kind === 'ctl') || null;
  const simNet = nets.find((n) => n?.kind === 'sim') || null;
  const svcNets = new Map(nets.filter((n) => n?.kind === 'svc').map((n) => [str(n.serviceId), n]));

  const services = topo.services.filter((t) => isStr(t?.serviceId)).map((t, index) => {
    const id = t.serviceId;
    const doc = docs.get(id) || {};
    const virtual = !!(t.virtual ?? doc.virtual);
    const image = str(doc?.image?.ref || cfg.get(id)?.image);
    const net = svcNets.get(id) || (t.networks?.svc ? { name: t.networks.svc.name } : null);
    return {
      id,
      index,
      virtual,
      status: str(overrides[id] || doc.status),
      proxy: {
        name: str(t.containers?.proxy),
        id: str(doc?.docker?.proxyId),
        simIp: str(t.networks?.sim?.ip ?? doc?.docker?.simIp ?? doc?.proxy?.ips?.sim),
        ctlIp: str(t.networks?.ctl?.ip ?? doc?.docker?.ctlIp ?? doc?.proxy?.ips?.ctl),
        svcIp: str(t.networks?.svc?.proxyIp ?? doc?.proxy?.ips?.svc),
        status: proxyState(doc),
        listeners: listenersOf(doc, t),
      },
      svcNet: net ? { name: str(net.name), subnet: str(net.subnet) } : null,
      targets: virtual ? [] : targetsOf(t, doc, image, overrides[id]),
    };
  });
  const ids = new Set(services.map((s) => s.id));

  const driverDoc = arr(run?.services).find((s) => s?.role === 'driver') || docs.get('driver') || null;
  const driver = topo.driver
    ? {
        name: str(topo.driver.container),
        id: str(driverDoc?.docker?.proxyId),
        simIp: str(topo.driver.sim?.ip ?? driverDoc?.docker?.simIp),
        ctlIp: str(topo.driver.ctl?.ip ?? driverDoc?.docker?.ctlIp),
        status: proxyState(driverDoc),
      }
    : null;

  // Observed edges: ingress rows, counted at the callee proxy.
  const rows = Array.isArray(peers) ? peers : arr(peers?.series);
  const edges = new Map();
  const add = (kind, from, to, observed) => {
    const key = `${kind}\u0000${from}\u0000${to}`;
    let e = edges.get(key);
    if (!e) {
      e = { key, kind, from, to, count: 0, errors: 0, observed: false };
      edges.set(key, e);
    }
    if (observed) e.observed = true;
    return e;
  };
  for (const row of rows) {
    if (!row || row.group?.direction !== 'ingress') continue;
    const { from, to } = edgeOf(row.group);
    if (!ids.has(to) || !isStr(from) || from === to) continue;
    const kind = from === 'host' ? 'host' : from === 'driver' ? (driver ? 'driver' : null) : ids.has(from) ? 'sim' : null;
    if (!kind) continue;
    const count = num(row.count);
    const e = add(kind, from, to, true);
    e.count += count;
    e.errors += Number.isFinite(Number(row.errors)) ? Number(row.errors) : num(row.errorRate) * count;
  }
  // Expected edges: config consumes, the layout's expected edges and the exposed ports.
  for (const [id, c] of cfg) {
    if (!ids.has(id)) continue;
    for (const to of arr(c?.consumes)) {
      const callee = typeof to === 'string' ? to : str(to?.service ?? to?.serviceId);
      if (ids.has(callee) && callee !== id) add('sim', id, callee, false);
    }
  }
  for (const e of arr(layout?.topology?.expectedEdges)) {
    if (ids.has(e?.from) && ids.has(e?.to) && e.from !== e.to) add('sim', e.from, e.to, false);
  }
  const expose = arr(run?.expose).filter((e) => isStr(e?.serviceId));
  for (const e of expose) if (ids.has(e.serviceId)) add('host', 'host', e.serviceId, false);
  for (const e of edges.values()) e.errors = Math.round(e.errors);

  // Column order: callers left -> callees right (longest path over observed + expected edges, cycles broken).
  const list = [...edges.values()];
  const facing = new Set(list.filter((e) => e.kind !== 'sim').map((e) => e.to));
  const exposed = new Set(expose.map((e) => e.serviceId));
  const succ = new Map(services.map((s) => [s.id, new Set()]));
  for (const e of list) if (e.kind === 'sim') succ.get(e.from).add(e.to);
  const indeg = new Map(services.map((s) => [s.id, 0]));
  for (const set of succ.values()) for (const to of set) indeg.set(to, indeg.get(to) + 1);
  const rank = new Map(services.map((s) => [s.id, 0]));
  const remaining = new Set(services.map((s) => s.id));
  const prefer = (a, b) =>
    Number(exposed.has(b.id)) - Number(exposed.has(a.id)) || Number(facing.has(b.id)) - Number(facing.has(a.id)) || a.index - b.index;
  while (remaining.size) {
    let ready = services.filter((s) => remaining.has(s.id) && indeg.get(s.id) === 0);
    if (!ready.length) {
      const left = services.filter((s) => remaining.has(s.id));
      left.sort((a, b) => indeg.get(a.id) - indeg.get(b.id) || prefer(a, b));
      ready = [left[0]];
    }
    for (const s of ready) {
      remaining.delete(s.id);
      for (const to of succ.get(s.id)) {
        if (!remaining.has(to)) continue;
        indeg.set(to, indeg.get(to) - 1);
        rank.set(to, Math.max(rank.get(to), rank.get(s.id) + 1));
      }
    }
  }
  // Services without any edge go last, so arcs between connected services do not jump over them.
  const linked = new Set(list.flatMap((e) => [e.from, e.to]));
  const maxRank = Math.max(0, ...rank.values());
  for (const s of services) if (!linked.has(s.id)) rank.set(s.id, maxRank + 1);
  const ordered = [...services].sort((a, b) => rank.get(a.id) - rank.get(b.id) || prefer(a, b));

  return { runId, ctlNet, simNet, services: ordered, driver, edges: list, expose };
}

/** Computes the coordinates of every box of the model. */
function computeGeometry(model) {
  const cols = model.services.length + (model.driver ? 1 : 0);
  const width = Math.max(MARGIN * 2 + cols * COL_W, MARGIN * 2 + HOST_W + PS_W + 80);
  const hostLines = Math.max(1, model.expose.length);
  const hostH = 30 + 16 * hostLines;
  const lane1 = { top: 0, height: 32 + Math.max(hostH, PS_H) + 18 };
  const host = { x: MARGIN + 8, y: 32, w: HOST_W, h: hostH };
  const ps = { x: width - MARGIN - 8 - PS_W, y: 32, w: PS_W, h: PS_H };
  const lane2 = { top: lane1.height, height: LANE_HEAD + ARC_H + PROXY_H + SIM_BOTTOM };
  const cardTop = lane2.top + LANE_HEAD + ARC_H;
  const lane3top = lane2.top + lane2.height;
  const boxTop = lane3top + 30;
  const colX = (i) => MARGIN + i * COL_W + (COL_W - CARD_W) / 2;
  let col = 0;
  const driver = model.driver ? { x: colX(col++), y: cardTop, w: CARD_W, h: PROXY_H } : null;
  const cols3 = new Map();
  let maxBox = VIRTUAL_H;
  for (const s of model.services) {
    const x = colX(col++);
    const n = s.targets.length;
    const boxH = s.virtual ? VIRTUAL_H : SVC_HEAD + n * (TARGET_H + TARGET_GAP) + 4;
    maxBox = Math.max(maxBox, boxH);
    cols3.set(s.id, {
      x,
      cx: x + CARD_W / 2,
      card: { x, y: cardTop, w: CARD_W, h: PROXY_H },
      box: { x, y: boxTop, w: CARD_W, h: boxH },
      targets: s.targets.map((_, i) => ({ x: x + TARGET_INSET, y: boxTop + SVC_HEAD + i * (TARGET_H + TARGET_GAP), w: TARGET_W, h: TARGET_H })),
    });
  }
  const lane3 = { top: lane3top, height: 30 + maxBox + 16 };
  return { width, height: lane3.top + lane3.height, lane1, lane2, lane3, host, ps, driver, cols: cols3, cardTop };
}

/**
 * 'in :8080 · out :3000 :9000', shortened to `max` characters by replacing trailing ports with '+N'
 * (never cut inside a port number).
 */
function listenerText(listeners, max) {
  const part = (label, ports, k) => (ports.length ? `${label} ${ports.slice(0, k).map((p) => `:${p}`).join(' ')}${k < ports.length ? ` +${ports.length - k}` : ''}` : '');
  const build = (ki, ko) => [part('in', listeners.in, ki), part('out', listeners.out, ko)].filter(Boolean).join(' · ');
  let ki = listeners.in.length;
  let ko = listeners.out.length;
  let text = build(ki, ko);
  while (text.length > max && (ko > 1 || ki > 1)) {
    if (ko > 1 && (ko >= ki || ki <= 1)) ko -= 1;
    else ki -= 1;
    text = build(ki, ko);
  }
  return text;
}

const fmt = (n) => (Math.round(n * 100) / 100).toString();

/** Marker / colour class of an edge. */
function edgeClass(e) {
  if (!e.observed) return 'expected';
  const rate = e.count ? e.errors / e.count : 0;
  return rate >= 0.05 ? 'bad' : rate > 0 ? 'warn' : 'ok';
}

function go(runId, serviceId) {
  globalThis.location.hash = `#/runs/${encodeURIComponent(runId)}/services/${encodeURIComponent(serviceId)}`;
}

function linkProps(runId, serviceId) {
  return {
    role: 'link',
    tabIndex: 0,
    onClick: () => go(runId, serviceId),
    onKeyDown: (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        go(runId, serviceId);
      }
    },
  };
}

/** One edge: path, optional count label, tooltip. */
function Edge({ edge, d, label, marker, kind, extra = {}, tip }) {
  const cls = edgeClass(edge);
  return (
    <g
      className={`ctopo-edge ctopo-edge-${cls}${edge.observed ? ' observed' : ' expected'}`}
      data-kind={kind}
      data-from={edge.from}
      data-to={edge.to}
      data-observed={edge.observed ? 'true' : 'false'}
      data-count={String(edge.count)}
      {...extra}
    >
      <title>{tip}</title>
      <path d={d} fill="none" strokeDasharray={edge.observed ? undefined : '6 4'} markerEnd={`url(#${marker}-${cls})`} />
      {edge.observed && label ? (
        <g className="ctopo-count" transform={`translate(${label.x},${label.y})`}>
          <rect x={-(String(edge.count).length * 3.6 + 6)} y={-9} width={String(edge.count).length * 7.2 + 12} height={17} rx={8} />
          <text textAnchor="middle" y={4}>
            {String(edge.count)}
          </text>
        </g>
      ) : null}
    </g>
  );
}

/**
 * @param {{ runId: string, run: object, peers: object[]|object, layout?: object, statusOverrides?: Record<string,string> }} props
 */
export function ContainerTopology({ runId, run, peers, layout, statusOverrides }) {
  const lang = getLanguage();
  const T = L[lang] || L.ko;
  const [showCtl, setShowCtl] = useState(false);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const marker = `ctopo-arrow-${uid}`;
  const model = useMemo(() => buildContainerModel(run, peers, layout, statusOverrides || {}), [run, peers, layout, statusOverrides]);
  const geo = useMemo(() => (model ? computeGeometry(model) : null), [model]);

  if (!model || !geo) {
    return (
      <div className="ctopo ctopo-empty" data-testid="container-topology">
        {T.empty}
      </div>
    );
  }
  const rid = runId || model.runId;
  const { cols, cardTop } = geo;
  const cardBottom = cardTop + PROXY_H;
  const tipOf = (e, a, b) =>
    e.observed ? `${a} → ${b} · ${T.calls} ${e.count}, ${T.errors} ${e.errors} (${fmt(e.count ? (e.errors / e.count) * 100 : 0)}%)` : `${a} → ${b} · ${T.expected}`;

  // Aggregated chain segments: egress per caller (Target -> its proxy) and ingress per callee (proxy -> Target).
  const simEdges = model.edges.filter((e) => e.kind === 'sim');
  const observedIn = new Map();
  const observedOut = new Map();
  for (const e of model.edges) {
    if (!e.observed) continue;
    const i = observedIn.get(e.to) || { count: 0, errors: 0 };
    i.count += e.count;
    i.errors += e.errors;
    observedIn.set(e.to, i);
    if (e.kind === 'sim') {
      const o = observedOut.get(e.from) || { count: 0, errors: 0 };
      o.count += e.count;
      o.errors += e.errors;
      observedOut.set(e.from, o);
    }
  }

  const arc = (sx, ex, dist, below) => {
    if (below) {
      const cy = cardBottom + Math.min(SIM_BOTTOM - 6, 12 + 5 * dist);
      return { d: `M${sx},${cardBottom} C${sx},${cy} ${ex},${cy} ${ex},${cardBottom + 1}`, label: { x: (sx + ex) / 2, y: 0.25 * cardBottom + 0.75 * cy } };
    }
    const cy = cardTop - Math.min(ARC_H - 6, 16 + 9 * dist);
    return { d: `M${sx},${cardTop} C${sx},${cy} ${ex},${cy} ${ex},${cardTop - 1}`, label: { x: (sx + ex) / 2, y: 0.25 * cardTop + 0.75 * cy } };
  };
  const colIndex = new Map(model.services.map((s, i) => [s.id, i + (model.driver ? 1 : 0)]));
  const exposeOf = new Map();
  for (const e of model.expose) {
    if (!exposeOf.has(e.serviceId)) exposeOf.set(e.serviceId, []);
    exposeOf.get(e.serviceId).push(e);
  }
  const hostTargets = [...new Set(model.edges.filter((e) => e.kind === 'host').map((e) => e.to))];
  const hostX = (k) => geo.host.x + 24 + ((geo.host.w - 48) * (k + 1)) / (hostTargets.length + 1);

  const laneLabel = (title, net) =>
    `${title}${net?.name ? ` · ${net.name}` : ''}${net?.subnet ? ` · ${net.subnet}` : ''}`;

  return (
    <figure className="ctopo" data-testid="container-topology" aria-label={T.title} style={{ minWidth: 0, maxWidth: '100%' }}>
      <div className="ctopo-head">
        <p className="ctopo-explain">{T.explain}</p>
        <label className="ctopo-ctl-toggle">
          <input type="checkbox" data-testid="ctopo-ctl-toggle" checked={showCtl} onChange={(e) => setShowCtl(e.target.checked)} />
          <span>{T.showCtl}</span>
        </label>
      </div>
      <div className="ctopo-legend">
        <span className="lg lg-observed">{T.legendObserved}</span>
        <span className="lg lg-expected">{T.legendExpected}</span>
        <span className="lg lg-ctl">{T.legendCtl}</span>
        <span className="lg-chip lg-chip-sim">{T.legendSim}</span>
        <span className="lg-chip lg-chip-svc">{T.legendSvc}</span>
      </div>
      <div className="ctopo-scroll" data-testid="ctopo-scroll" style={{ overflowX: 'auto', overflowY: 'hidden', maxWidth: '100%' }}>
        {/* No viewBox: user units are pixels (text never shrinks); the lanes stretch to the box width. */}
        <svg className="ctopo-svg" height={geo.height} style={{ width: '100%', minWidth: geo.width }} data-width={geo.width} role="group">
          <defs>
            {['ok', 'warn', 'bad', 'expected'].map((k) => (
              <marker key={k} id={`${marker}-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className={`ctopo-arrow ctopo-arrow-${k}`} />
              </marker>
            ))}
          </defs>

          {/* Lanes */}
          <g className="ctopo-lane ctopo-lane-ctl" data-lane="ctl">
            <rect x={0} y={geo.lane1.top} width="100%" height={geo.lane1.height} />
            <text x={MARGIN} y={geo.lane1.top + 18} className="ctopo-lane-title">
              {laneLabel(T.laneCtl, model.ctlNet)}
            </text>
          </g>
          <g className="ctopo-lane ctopo-lane-sim" data-lane="sim">
            <rect x={0} y={geo.lane2.top} width="100%" height={geo.lane2.height} />
            <text x={MARGIN} y={geo.lane2.top + 18} className="ctopo-lane-title">
              {laneLabel(T.laneSim, model.simNet)}
            </text>
          </g>
          <g className="ctopo-lane ctopo-lane-svc" data-lane="svc">
            <rect x={0} y={geo.lane3.top} width="100%" height={geo.lane3.height} />
            <text x={MARGIN} y={geo.lane3.top + 18} className="ctopo-lane-title">
              {T.laneSvc}
            </text>
          </g>

          {/* Control connections (ctl network): every proxy and the driver to the Protocol Server. */}
          {showCtl
            ? [...(model.driver ? [{ id: 'driver', x: geo.driver.x + CARD_W - 20, ip: model.driver.ctlIp }] : []),
              ...model.services.map((s) => ({ id: s.id, x: cols.get(s.id).x + CARD_W - 20, ip: s.proxy.ctlIp }))].map((c) => {
                const px = geo.ps.x + geo.ps.w / 2;
                const py = geo.ps.y + geo.ps.h;
                return (
                  <path
                    key={`ctl-${c.id}`}
                    className="ctopo-ctl"
                    data-kind="ctl"
                    data-service={c.id}
                    d={`M${c.x},${cardTop} C${c.x},${cardTop - 40} ${px},${py + 40} ${px},${py}`}
                    fill="none"
                    strokeDasharray="3 4"
                  >
                    <title>{`${c.id} ⇄ ${T.ps} (ctl ${c.ip})`}</title>
                  </path>
                );
              })
            : null}

          {/* Host and Protocol Server */}
          <g className="ctopo-box ctopo-host" data-testid="ctopo-host" transform={`translate(${geo.host.x},${geo.host.y})`}>
            <rect width={geo.host.w} height={geo.host.h} rx={6} />
            <text x={10} y={18} className="ctopo-title">
              {T.host}
            </text>
            {model.expose.length ? (
              model.expose.map((e, i) => (
                <text key={`${e.serviceId}:${e.port}:${i}`} x={10} y={36 + 16 * i} className="ctopo-mono" data-expose={e.serviceId}>
                  {fit(`${e.serviceId} → ${str(e.url)}`, charsFor(geo.host.w - 20))}
                  <title>{`${e.serviceId}:${str(e.port)} → ${str(e.url)}`}</title>
                </text>
              ))
            ) : (
              <text x={10} y={36} className="ctopo-muted">
                {T.noExpose}
              </text>
            )}
          </g>
          <g className="ctopo-box ctopo-ps" data-testid="ctopo-ps" transform={`translate(${geo.ps.x},${geo.ps.y})`}>
            <rect width={geo.ps.w} height={geo.ps.h} rx={6} />
            <text x={10} y={20} className="ctopo-title">
              {T.ps}
            </text>
            <text x={10} y={38} className="ctopo-muted">
              {T.psSub}
            </text>
          </g>

          {/* svc networks */}
          {model.services.map((s) => {
            const c = cols.get(s.id);
            if (s.virtual) {
              return (
                <g key={`svc-${s.id}`} className="ctopo-virtual" data-service={s.id} transform={`translate(${c.box.x},${c.box.y})`}>
                  <rect width={c.box.w} height={c.box.h} rx={6} strokeDasharray="5 4" />
                  <text x={10} y={24} className="ctopo-muted">
                    {T.virtualA}
                  </text>
                  <text x={10} y={42} className="ctopo-muted">
                    {T.virtualB}
                  </text>
                </g>
              );
            }
            return (
              <g key={`svc-${s.id}`} className="ctopo-svcnet" data-service={s.id} data-network={s.svcNet?.name || ''} transform={`translate(${c.box.x},${c.box.y})`}>
                <title>{`${s.svcNet?.name || T.noSvcNet}${s.svcNet?.subnet ? ` · ${s.svcNet.subnet}` : ''}${s.proxy.svcIp ? ` · proxy ${s.proxy.svcIp}` : ''}`}</title>
                <rect width={c.box.w} height={c.box.h} rx={8} />
                <text x={8} y={15} className="ctopo-mono ctopo-svcnet-name">
                  {fit(stripRun(s.svcNet?.name, model.runId) || T.noSvcNet, charsFor(CARD_W - 56))}
                </text>
                <text x={8} y={30} className="ctopo-mono ctopo-muted">
                  {fit(s.svcNet?.subnet || '', charsFor(CARD_W - 56))}
                </text>
              </g>
            );
          })}

          {/* Driver card */}
          {model.driver ? (
            <g
              className={`ctopo-card ctopo-driver ctopo-st-${statusClass(model.driver.status)}`}
              data-testid="ctopo-driver"
              data-container={model.driver.name}
              transform={`translate(${geo.driver.x},${geo.driver.y})`}
            >
              <title>{`${model.driver.name}\n${T.id} ${shortId(model.driver.id)}`}</title>
              <rect width={CARD_W} height={PROXY_H} rx={6} />
              <circle className="ctopo-dot" cx={12} cy={14} r={4.5} />
              <text x={22} y={18} className="ctopo-title">
                {T.driver}
              </text>
              <text x={10} y={35} className="ctopo-mono">{`sim ${model.driver.simIp}`}</text>
              <text x={10} y={50} className="ctopo-mono ctopo-muted">{`ctl ${model.driver.ctlIp}`}</text>
              <text x={10} y={70} className="ctopo-muted">
                {fit(T.driverSub, 24)}
              </text>
            </g>
          ) : null}

          {/* Proxy cards */}
          {model.services.map((s) => {
            const c = cols.get(s.id);
            const lis = listenerText(s.proxy.listeners, Infinity);
            return (
              <g
                key={`proxy-${s.id}`}
                className={`ctopo-card ctopo-proxy ctopo-st-${statusClass(s.proxy.status)}${s.virtual ? ' virtual' : ''}`}
                data-service={s.id}
                data-container={s.proxy.name}
                transform={`translate(${c.card.x},${c.card.y})`}
                {...linkProps(rid, s.id)}
              >
                <title>{`${s.proxy.name}\n${T.id} ${shortId(s.proxy.id)}\nsim ${s.proxy.simIp} · ctl ${s.proxy.ctlIp}${s.proxy.svcIp ? ` · svc ${s.proxy.svcIp}` : ''}\n${lis}`}</title>
                <rect width={CARD_W} height={PROXY_H} rx={6} />
                <circle className="ctopo-dot" cx={12} cy={14} r={4.5} />
                <text x={22} y={18} className="ctopo-title">
                  {fit(`${s.id} ${T.proxy}`, 22)}
                </text>
                <text x={10} y={35} className="ctopo-mono">{`sim ${s.proxy.simIp}`}</text>
                <text x={10} y={50} className="ctopo-mono ctopo-muted">{`ctl ${s.proxy.ctlIp}`}</text>
                {s.proxy.svcIp ? <text x={10} y={65} className="ctopo-mono ctopo-muted">{`svc ${s.proxy.svcIp}`}</text> : null}
                <text x={10} y={82} className="ctopo-mono ctopo-listeners">
                  {listenerText(s.proxy.listeners, charsFor(CARD_W - 20))}
                </text>
              </g>
            );
          })}

          {/* Target cards */}
          {model.services.flatMap((s) => {
            const c = cols.get(s.id);
            return s.targets.map((tg, i) => {
              const box = c.targets[i];
              const st = statusClass(tg.state);
              const label = `${tg.replicated ? `#${tg.replica} ` : ''}${stripRun(tg.name, model.runId) || s.id}`;
              const pillW = Math.max(40, str(tg.state).length * 6.6 + 14);
              return (
                <g
                  key={`target-${s.id}-${i}`}
                  className={`ctopo-card ctopo-target ctopo-st-${st}`}
                  data-service={s.id}
                  data-replica={String(tg.replica)}
                  data-container={tg.name}
                  transform={`translate(${box.x},${box.y})`}
                  {...linkProps(rid, s.id)}
                >
                  <title>{`${tg.name}\n${T.id} ${shortId(tg.id)}\n${tg.image}\nIP ${tg.ip}`}</title>
                  <rect width={box.w} height={box.h} rx={6} />
                  <text x={8} y={16} className="ctopo-mono ctopo-target-name">
                    {fit(label, charsFor(box.w - 16))}
                  </text>
                  <text x={8} y={31} className="ctopo-mono ctopo-muted">
                    {fit(tg.image, charsFor(box.w - 16))}
                  </text>
                  <text x={8} y={46} className="ctopo-mono">{`IP ${tg.ip}`}</text>
                  <g className={`ctopo-pill ctopo-pill-${st}`} transform="translate(8,53)">
                    <rect width={pillW} height={16} rx={8} />
                    <text x={pillW / 2} y={12} textAnchor="middle">
                      {tg.state}
                    </text>
                  </g>
                  <text x={pillW + 14} y={65} className="ctopo-muted">{`${T.restarts} ${tg.restarts}`}</text>
                </g>
              );
            });
          })}

          {/* Expected service-to-service edges first (under the observed ones). */}
          {[...simEdges].sort((a, b) => Number(a.observed) - Number(b.observed)).map((e) => {
            const i = colIndex.get(e.from);
            const j = colIndex.get(e.to);
            const fx = cols.get(e.from).cx;
            const tx = cols.get(e.to).cx;
            const below = j < i;
            const { d, label } = below ? arc(fx - 36, tx + 36, i - j, true) : arc(fx + 36, tx - 36, j - i, false);
            return <Edge key={e.key} edge={e} d={d} label={label} marker={marker} kind="sim" tip={tipOf(e, `${e.from} ${T.proxy}`, `${e.to} ${T.proxy}`)} />;
          })}

          {/* Driver -> callee proxies */}
          {model.driver
            ? model.edges.filter((e) => e.kind === 'driver').map((e) => {
                const j = colIndex.get(e.to);
                const { d, label } = arc(geo.driver.x + CARD_W / 2 + 36, cols.get(e.to).cx - 36, j, false);
                return <Edge key={e.key} edge={e} d={d} label={label} marker={marker} kind="driver" tip={tipOf(e, T.driver, `${e.to} ${T.proxy}`)} />;
              })
            : null}

          {/* Host -> exposed proxies */}
          {model.edges.filter((e) => e.kind === 'host').map((e) => {
            const k = hostTargets.indexOf(e.to);
            const sx = hostX(k);
            const sy = geo.host.y + geo.host.h;
            const tx = cols.get(e.to).cx;
            const d = `M${sx},${sy} C${sx},${sy + 40} ${tx},${cardTop - 40} ${tx},${cardTop - 1}`;
            const label = { x: (sx + tx) / 2, y: (sy + cardTop) / 2 };
            const urls = (exposeOf.get(e.to) || []).map((x) => str(x.url)).join(', ');
            return <Edge key={e.key} edge={e} d={d} label={label} marker={marker} kind="host" tip={`${tipOf(e, T.host, `${e.to} ${T.proxy}`)}${urls ? ` · ${urls}` : ''}`} />;
          })}

          {/* Chain segments inside the svc networks: A Target -> A proxy (egress), B proxy -> B Target(s) (ingress). */}
          {model.services.flatMap((s) => {
            if (s.virtual || !s.targets.length) return [];
            const c = cols.get(s.id);
            const out = [];
            const midY = (cardBottom + c.box.y) / 2;
            const eg = observedOut.get(s.id);
            if (eg && eg.count > 0) {
              const x = c.x + CARD_W - 40;
              const e = { key: `egress-${s.id}`, from: s.id, to: s.id, count: eg.count, errors: eg.errors, observed: true };
              out.push(
                <Edge
                  key={e.key}
                  edge={e}
                  kind="egress"
                  extra={{ 'data-service': s.id }}
                  d={`M${x},${c.targets[0].y} L${x},${cardBottom + 1}`}
                  label={{ x, y: midY - 10 }}
                  marker={marker}
                  tip={`${T.egress}: ${tipOf(e, s.id, `${s.id} ${T.proxy}`)}`}
                />,
              );
            }
            const ing = observedIn.get(s.id);
            if (ing && ing.count > 0) {
              const gx = c.x + CARD_W - 11;
              s.targets.forEach((tg, i) => {
                const tb = c.targets[i];
                const e = { key: `ingress-${s.id}-${i}`, from: s.id, to: s.id, count: ing.count, errors: ing.errors, observed: true };
                out.push(
                  <Edge
                    key={e.key}
                    edge={e}
                    kind="ingress"
                    extra={{ 'data-service': s.id, 'data-replica': String(tg.replica) }}
                    d={`M${gx},${cardBottom} L${gx},${tb.y + tb.h / 2} L${tb.x + tb.w + 1},${tb.y + tb.h / 2}`}
                    label={i === 0 ? { x: gx, y: midY + 10 } : null}
                    marker={marker}
                    tip={`${T.ingress}: ${tipOf(e, `${s.id} ${T.proxy}`, tg.replicated ? `${s.id} #${tg.replica}` : s.id)}`}
                  />,
                );
              });
            }
            return out;
          })}
        </svg>
      </div>
    </figure>
  );
}

export default ContainerTopology;
