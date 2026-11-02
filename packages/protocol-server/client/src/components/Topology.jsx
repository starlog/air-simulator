// Topology view (FR-8.15): services of a run as an SVG graph laid out with dagre (left to right),
// one compound cluster per layout group, observed edges from the peers metrics and expected edges
// (consumes) from the layout; expected edges that were not observed are dashed. A link's colour is the protocol kind
// of its callee (protocolStyle.js), its pill shows the kind's tag, the call count and the error rate.
import { useMemo, useRef, useState } from 'react';
import { graphlib, layout as dagreLayout } from '@dagrejs/dagre';
import { getLanguage } from '../i18n.js';
import {
  KIND_IDS,
  PILL_H,
  errorRateText,
  kindOfService,
  kindTag,
  pillWidth,
  protocolLegend,
  protocolText,
  protocolsOfService,
} from './protocolStyle.js';
import { useZoom, ZoomControls } from './TopologyZoom.jsx';
import './topology.css';

const L = {
  ko: {
    empty: '표시할 서비스가 없습니다.',
    virtual: '가상',
    title: '서비스 토폴로지',
    observed: '관측됨',
    expected: '예상(미관측)',
    errors: '오류율',
    calls: '호출',
    errorCount: '오류',
    legendProtocols: '프로토콜 범례',
    legendHint: '이 프로토콜의 연결을 강조합니다',
    legendObserved: '관측된 호출',
    legendExpected: '예상되었으나 관측되지 않음',
    rps: 'RPS',
    infra: '인프라',
    clients: '클라이언트',
  },
  en: {
    empty: 'No services to display.',
    virtual: 'virtual',
    title: 'Service topology',
    observed: 'observed',
    expected: 'expected (not observed)',
    errors: 'error rate',
    calls: 'calls',
    errorCount: 'errors',
    legendProtocols: 'Protocol legend',
    legendHint: 'Highlights the links of this protocol',
    legendObserved: 'Observed calls',
    legendExpected: 'Expected but not observed',
    rps: 'RPS',
    infra: 'Infrastructure',
    clients: 'Clients',
  },
};

const EXTERNAL = new Set(['host', 'driver', 'unknown', '']);
const NODE_H = 36;
const MIN_W = 96;
const CHAR_W = 7.2;
const DEFAULT_STEP_SEC = 5;

const isStr = (v) => typeof v === 'string' && v.length > 0;

/** Maps a service status to a CSS modifier. */
function statusClass(status) {
  const s = String(status ?? 'pending').toLowerCase();
  if (['running', 'ready', 'healthy'].includes(s)) return 'ok';
  if (['failed', 'error', 'unhealthy', 'crashed'].includes(s)) return 'bad';
  if (['stopped', 'exited', 'stopping', 'removed', 'finished'].includes(s)) return 'off';
  return 'warn';
}

/** { from, to } of a peers row group (the peer may be an object { from, to } or a plain string). */
function edgeOf(group) {
  const peer = group?.peer;
  const serviceId = group?.serviceId;
  if (peer && typeof peer === 'object') return { from: peer.from, to: peer.to ?? serviceId };
  if (isStr(peer)) return { from: peer, to: serviceId };
  return { from: null, to: serviceId };
}

/**
 * Count pill of a link: tag + count (+ the error rate, in red) on a solid background, centered on (x, y).
 * `className` identifies the pill in its view; `id` lets a <use> draw it again in a layer above the lines.
 */
export function ProtoPill({ kind, count, errorRate = 0, x, y, className = '', id, tip, ...rest }) {
  const w = pillWidth(kind, count, errorRate);
  const err = errorRate > 0;
  return (
    <g
      id={id}
      className={`proto-pill proto-${kind}${err ? ' proto-pill-err' : ''}${className ? ` ${className}` : ''}`}
      data-proto={kind}
      data-pill-w={w}
      transform={`translate(${x},${y})`}
      {...rest}
    >
      {tip ? <title>{tip}</title> : null}
      <rect x={-w / 2} y={-PILL_H / 2} width={w} height={PILL_H} rx={8} />
      <text textAnchor="middle" y={4}>
        <tspan className="proto-pill-tag">{kindTag(kind)}</tspan>
        {` ${count}`}
        {err ? <tspan className="proto-pill-rate">{` · ${errorRateText(errorRate)}`}</tspan> : null}
      </text>
    </g>
  );
}

/** Legend row of the protocol kinds present in the run; hover / focus reports the kind to highlight. */
export function ProtoLegend({ entries, focus, onFocus, T }) {
  if (!entries.length) return null;
  return (
    <div className="proto-legend" data-testid="proto-legend" role="group" aria-label={T.legendProtocols}>
      {entries.map((x) => (
        <button
          key={x.kind}
          type="button"
          className={`proto-legend-item proto-${x.kind}`}
          data-proto={x.kind}
          aria-pressed={focus === x.kind}
          title={T.legendHint}
          onMouseEnter={() => onFocus(x.kind)}
          onMouseLeave={() => onFocus(null)}
          onFocus={() => onFocus(x.kind)}
          onBlur={() => onFocus(null)}
        >
          <span className="proto-legend-line" aria-hidden="true" />
          <span>{x.text}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * Aggregates ingress peer rows into observed edges between known nodes.
 * @returns {Map<string, { from: string, to: string, count: number, errors: number, rps: number, errorRate: number }>}
 */
/** Built-in layout groups ('infra', 'clients' - FR-8.11) are translated like the dashboard does. */
function clusterTitle(title, id, T) {
  return (id === 'infra' || id === 'clients') && title === id ? T[id] : title;
}

export function observedEdges(peers, nodeIds) {
  const rows = Array.isArray(peers) ? peers : Array.isArray(peers?.series) ? peers.series : [];
  const stamps = new Set();
  const acc = new Map();
  for (const row of rows) {
    if (!row || row.group?.direction !== 'ingress') continue;
    stamps.add(String(row.t ?? row.ts ?? ''));
    const { from, to } = edgeOf(row.group);
    if (!isStr(from) || !isStr(to) || EXTERNAL.has(from) || from === to) continue;
    if (!nodeIds.has(from) || !nodeIds.has(to)) continue;
    const key = `${from}\u0000${to}`;
    const e = acc.get(key) || { from, to, count: 0, errors: 0 };
    e.count += Number(row.count) || 0;
    e.errors += Number(row.errors) || (Number(row.errorRate) || 0) * (Number(row.count) || 0);
    acc.set(key, e);
  }
  const seconds = Math.max(1, stamps.size) * DEFAULT_STEP_SEC;
  for (const e of acc.values()) {
    e.rps = e.count / seconds;
    e.errorRate = e.count ? e.errors / e.count : 0;
  }
  return acc;
}

/** Computes the dagre layout. */
function computeLayout(nodes, groups, edges) {
  const g = new graphlib.Graph({ compound: true, multigraph: false });
  g.setGraph({ rankdir: 'LR', nodesep: 24, ranksep: 70, marginx: 12, marginy: 12 });
  g.setDefaultEdgeLabel(() => ({}));
  const groupIds = new Map();
  for (const n of nodes) {
    if (!groupIds.has(n.group)) groupIds.set(n.group, `\u0001group:${n.group}`);
  }
  for (const [name, id] of groupIds) g.setNode(id, { label: name, clusterLabelPos: 'top' });
  for (const n of nodes) {
    g.setNode(n.serviceId, { width: Math.max(MIN_W, n.serviceId.length * CHAR_W + 28), height: NODE_H });
    g.setParent(n.serviceId, groupIds.get(n.group));
  }
  // An observed link reserves room for its pill: dagre places the label so it overlaps no node and no other label.
  for (const e of edges) {
    if (e.observed) g.setEdge(e.from, e.to, { width: pillWidth(e.proto, e.count, e.errorRate) + 8, height: PILL_H + 4, labelpos: 'c' });
    else g.setEdge(e.from, e.to);
  }
  dagreLayout(g);
  const graph = g.graph();
  return {
    width: Math.max(graph.width || 0, 1),
    height: Math.max(graph.height || 0, 1),
    nodes: nodes.map((n) => ({ ...n, ...g.node(n.serviceId) })),
    clusters: [...groupIds].map(([name, id]) => ({ name, ...g.node(id) })),
    points: (e) => g.edge(e.from, e.to)?.points || [],
    labelAt: (e) => {
      const l = g.edge(e.from, e.to);
      return Number.isFinite(l?.x) && Number.isFinite(l?.y) ? { x: l.x, y: l.y } : null;
    },
  };
}

function pathOf(points) {
  if (!points.length) return '';
  const [first, ...rest] = points;
  if (rest.length < 2) return `M${first.x},${first.y}${rest.map((p) => ` L${p.x},${p.y}`).join('')}`;
  let d = `M${first.x},${first.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const mid = { x: (points[i].x + points[i + 1].x) / 2, y: (points[i].y + points[i + 1].y) / 2 };
    d += ` Q${points[i].x},${points[i].y} ${i === points.length - 2 ? points[i + 1].x : mid.x},${i === points.length - 2 ? points[i + 1].y : mid.y}`;
  }
  return d;
}

const strokeOf = (rps) => Math.round((1.5 + Math.min(6, Math.log2(1 + rps) * 1.5)) * 10) / 10;
const fmt = (n) => (Math.round(n * 100) / 100).toString();

function go(runId, serviceId) {
  globalThis.location.hash = `#/runs/${encodeURIComponent(runId)}/services/${encodeURIComponent(serviceId)}`;
}

/**
 * @param {{ runId: string, run?: object, layout: object, peers: object }} props
 *   run: GET /runs/:id (protocol types of the callees); layout: GET /runs/:id/layout;
 *   peers: GET /runs/:id/metrics?groupBy=serviceId,peer,direction.
 */
export function Topology({ runId, run, layout, peers }) {
  const lang = getLanguage();
  const T = L[lang] || L.ko;
  const topo = layout?.topology;
  const nodes = useMemo(() => (Array.isArray(topo?.nodes) ? topo.nodes.filter((n) => isStr(n?.serviceId)) : []), [topo]);
  const expected = useMemo(() => (Array.isArray(topo?.expectedEdges) ? topo.expectedEdges : []), [topo]);
  const groups = layout?.groups;
  const [focusKind, setFocusKind] = useState(null);

  const model = useMemo(() => {
    const ids = new Set(nodes.map((n) => n.serviceId));
    const observed = observedEdges(peers, ids);
    const edges = new Map();
    for (const [key, e] of observed) edges.set(key, { ...e, observed: true });
    for (const e of expected) {
      if (!ids.has(e.from) || !ids.has(e.to) || e.from === e.to) continue;
      const key = `${e.from}\u0000${e.to}`;
      if (!edges.has(key)) edges.set(key, { from: e.from, to: e.to, observed: false, count: 0, rps: 0, errorRate: 0 });
    }
    const list = [...edges.values()].map((e) => ({ ...e, proto: kindOfService(run, e.to, layout) }));
    const titles = new Map((Array.isArray(groups) ? groups : []).map((gr) => [gr.id, isStr(gr.title) ? gr.title : String(gr.id)]));
    const placed = nodes.map((n) => ({ ...n, group: String(n.group ?? '') }));
    const lay = placed.length ? computeLayout(placed, groups, list) : null;
    return { edges: list, lay, titles };
  }, [nodes, expected, peers, groups, run, layout]);
  // This view draws no host edges: list only the kinds that have a line here (e.g. no HTTP for a host-only web app).
  const legend = useMemo(() => {
    const drawn = new Set(model.edges.map((e) => e.proto));
    return protocolLegend(run, layout, lang).filter((x) => drawn.has(x.kind));
  }, [run, layout, lang, model.edges]);

  // Fits its box until a zoom button is used; while it fits, zooming goes on from the size it is drawn at.
  const svgRef = useRef(null);
  const { zoom, scrollRef, controls: zoomControls } = useZoom(null, () => {
    const box = svgRef.current?.getBoundingClientRect();
    return box && model.lay ? Math.min(box.width / model.lay.width, box.height / model.lay.height) : 1;
  });

  if (!model.lay) {
    return (
      <div className="topology topology-empty" data-testid="topology">
        {T.empty}
      </div>
    );
  }
  const { lay, edges, titles } = model;
  const tipOf = (e) => {
    const proto = protocolText(protocolsOfService(run, e.to, layout), e.proto, lang);
    const stats = e.observed
      ? `${T.observed}, ${T.calls} ${e.count}, ${T.errorCount} ${Math.round(e.errors)}, ${T.errors} ${fmt(e.errorRate * 100)}%, ${T.rps} ${fmt(e.rps)}`
      : T.expected;
    return `${e.from} → ${e.to} · ${proto} · ${stats}`;
  };

  return (
    <figure className="topology" data-testid="topology" aria-label={T.title}>
      <ZoomControls controls={zoomControls} />
      <div className="topology-scroll" ref={scrollRef} data-testid="topology-scroll">
      <svg
        ref={svgRef}
        className="topology-svg"
        viewBox={`0 0 ${lay.width} ${lay.height}`}
        preserveAspectRatio="xMidYMin meet"
        style={zoom === null
          ? { aspectRatio: `${lay.width} / ${lay.height}`, maxHeight: Math.max(240, Math.min(lay.height, 900)) }
          : { width: lay.width * zoom, height: lay.height * zoom, maxWidth: 'none', margin: '0 auto' }}
        role="group"
      >
        <defs>
          {KIND_IDS.map((k) => (
            <marker key={k} id={`topo-arrow-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" className={`topo-arrow proto-arrow proto-${k}`} />
            </marker>
          ))}
        </defs>
        {lay.clusters.map((c) => (
          <g key={c.name} className="topo-cluster" data-group={c.name}>
            <rect x={c.x - c.width / 2} y={c.y - c.height / 2} width={c.width} height={c.height} rx="8" />
            <text x={c.x - c.width / 2 + 10} y={c.y - c.height / 2 + 16} className="topo-cluster-title">
              {clusterTitle(titles.get(c.name) || c.name, c.name, T)}
            </text>
          </g>
        ))}
        {edges.map((e) => {
          const d = pathOf(lay.points(e));
          const focusCls = focusKind ? (focusKind === e.proto ? ' proto-hl' : ' proto-dim') : '';
          return (
            <path
              key={`${e.from}>${e.to}`}
              d={d}
              className={`topo-edge proto-${e.proto}${e.observed ? ' observed' : ' topo-edge-expected expected dashed'}${focusCls}`}
              data-from={e.from}
              data-to={e.to}
              data-proto={e.proto}
              data-observed={e.observed ? 'true' : 'false'}
              strokeWidth={e.observed ? strokeOf(e.rps) : 1.5}
              strokeDasharray={e.observed ? undefined : '6 4'}
              markerEnd={`url(#topo-arrow-${e.proto})`}
              fill="none"
            >
              <title>{tipOf(e)}</title>
            </path>
          );
        })}
        {/* The pills, above every line. */}
        {edges.map((e) => {
          const at = e.observed ? lay.labelAt(e) : null;
          if (!at) return null;
          return (
            <ProtoPill
              key={`pill-${e.from}>${e.to}`}
              className={`topo-count${focusKind && focusKind !== e.proto ? ' proto-dim' : ''}`}
              data-from={e.from}
              data-to={e.to}
              kind={e.proto}
              count={e.count}
              errorRate={e.errorRate}
              x={Math.round(at.x * 10) / 10}
              y={Math.round(at.y * 10) / 10}
              tip={tipOf(e)}
            />
          );
        })}
        {lay.nodes.map((n) => (
          <g
            key={n.serviceId}
            className={`topo-node topo-node-${statusClass(n.status)}${n.virtual ? ' virtual' : ''}`}
            data-service={n.serviceId}
            transform={`translate(${n.x - n.width / 2},${n.y - n.height / 2})`}
            role="link"
            tabIndex={0}
            onClick={() => go(runId, n.serviceId)}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                go(runId, n.serviceId);
              }
            }}
          >
            <title>{`${n.serviceId} (${String(n.status ?? '')})`}</title>
            <rect width={n.width} height={n.height} rx="6" />
            <circle className="topo-status" cx="12" cy={n.height / 2} r="4.5" />
            <text x="24" y={n.height / 2 + 4.5} className="topo-label">
              {n.serviceId}
            </text>
            {n.virtual ? (
              <g className="topo-badge" transform={`translate(${n.width - 8},-8)`}>
                <rect x={-(T.virtual.length * 7 + 10)} width={T.virtual.length * 7 + 10} height="16" rx="8" />
                <text x={-(T.virtual.length * 7 + 10) / 2 - 0} y="11.5" textAnchor="middle">
                  {T.virtual}
                </text>
              </g>
            ) : null}
          </g>
        ))}
      </svg>
      </div>
      <figcaption className="topology-legend">
        <ProtoLegend entries={legend} focus={focusKind} onFocus={setFocusKind} T={T} />
        <span className="lg lg-observed">{T.legendObserved}</span>
        <span className="lg lg-expected">{T.legendExpected}</span>
      </figcaption>
    </figure>
  );
}

export default Topology;
