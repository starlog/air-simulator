import { useLang } from '../i18n.js';
import './widgets.css';

// Dashboard card widgets (FR-8.13). Every widget gets `data` = { ops, peers, live, stepSeconds }:
//   ops   rows of GET /metrics?groupBy=serviceId,operationKey,decision,statusClass (filtered to the service)
//   peers rows of GET /metrics?groupBy=serviceId,peer,direction
//   live  latest SSE metrics.tick of the service ({ ..., gauges: { wsConnections } })
// Pure SVG/CSS; only strings and numbers are rendered as React children.

const L = {
  ko: {
    empty: '데이터가 없습니다.',
    unknown: '알 수 없는 위젯',
    calls: '호출',
    p95: 'p95',
    errRate: '오류율',
    operation: '오퍼레이션',
    path: '경로',
    method: '메서드',
    rpcError: 'RPC 오류',
    ok: '정상',
    open: '열린 연결',
    closed: '종료',
    failed: '실패',
    perSec: '/초',
    messages: '메시지',
    message: '메시지 유형',
    channel: '채널',
    connections: '연결',
    bytesIn: '수신',
    bytesOut: '송신',
    target: '대상',
    rps: 'RPS',
    errors: '오류',
    total: '합계',
    ingress: '수신(ingress)',
    egress: '송신(egress)',
    bypass: '바이패스',
    simulate: '시뮬레이트',
    reject: '거부',
    adapt: '변환',
    passthrough: '패스스루',
    pinnedEmpty: '고정된 오퍼레이션이 없습니다.',
  },
  en: {
    empty: 'No data.',
    unknown: 'Unknown widget',
    calls: 'Calls',
    p95: 'p95',
    errRate: 'Error rate',
    operation: 'Operation',
    path: 'Path',
    method: 'Method',
    rpcError: 'RPC error',
    ok: 'OK',
    open: 'Open connections',
    closed: 'Closed',
    failed: 'Failed',
    perSec: '/s',
    messages: 'Messages',
    message: 'Message type',
    channel: 'Channel',
    connections: 'Connections',
    bytesIn: 'In',
    bytesOut: 'Out',
    target: 'Target',
    rps: 'RPS',
    errors: 'Errors',
    total: 'Total',
    ingress: 'Ingress',
    egress: 'Egress',
    bypass: 'Bypass',
    simulate: 'Simulate',
    reject: 'Reject',
    adapt: 'Adapt',
    passthrough: 'Passthrough',
    pinnedEmpty: 'No pinned operations.',
  },
};

function useL() {
  const lang = useLang();
  return L[lang] || L.ko;
}

const SEP = ' › ';

// ---------------------------------------------------------------------------------------------
// Formatting and aggregation helpers

/** Compact number: 1234 -> 1.2k, 1500000 -> 1.5M, 0.25 -> 0.25. */
export function fmtNum(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '–';
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${trim(v / 1e9)}G`;
  if (abs >= 1e6) return `${trim(v / 1e6)}M`;
  if (abs >= 1e3) return `${trim(v / 1e3)}k`;
  if (abs >= 100 || Number.isInteger(v)) return String(Math.round(v));
  return trim(v, abs >= 10 ? 1 : 2);
}
function trim(v, digits = 1) {
  return String(Number(v.toFixed(digits)));
}
export function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 3) return `${trim(v / 1024 ** 3)} GB`;
  if (v >= 1024 ** 2) return `${trim(v / 1024 ** 2)} MB`;
  if (v >= 1024) return `${trim(v / 1024)} KB`;
  return `${Math.round(v)} B`;
}
const fmtMs = (n) => (Number.isFinite(Number(n)) && n !== null && n !== undefined ? `${fmtNum(n)} ms` : '–');
const fmtPct = (r) => `${trim((Number(r) || 0) * 100, 1)}%`;

const str = (v) => (v === null || v === undefined ? '' : typeof v === 'object' ? '' : String(v));
const rowsOf = (list) => (Array.isArray(list) ? list.filter((r) => r && typeof r === 'object') : []);
const keyOf = (row) => str(row.group?.operationKey);
const isWsKey = (k) => k.includes(SEP);
const isRpcKey = (k) => k !== '' && !k.includes(' ') && !k.startsWith('/');
const isRestKey = (k) => /^[A-Z]+ \//.test(k);
const isRpcErrorClass = (c) => c === 'rpc-error';

/** Groups rows by key(row) and sums count/errors/bytes; p95 is the max over the rows. */
function aggregate(rows, keyFn) {
  const map = new Map();
  for (const row of rows) {
    const k = keyFn(row);
    if (k === null || k === undefined) continue;
    let a = map.get(k);
    if (!a) {
      a = { key: k, count: 0, errors: 0, bytesIn: 0, bytesOut: 0, p95: null, rpcErrors: 0, rows: [] };
      map.set(k, a);
    }
    const count = Number(row.count) || 0;
    a.count += count;
    a.errors += Number(row.errors) || 0;
    a.bytesIn += Number(row.bytesIn) || 0;
    a.bytesOut += Number(row.bytesOut) || 0;
    if (isRpcErrorClass(row.group?.statusClass)) a.rpcErrors += count;
    if (Number.isFinite(row.p95) && count > 0) a.p95 = a.p95 === null ? row.p95 : Math.max(a.p95, row.p95);
    a.rows.push(row);
  }
  return [...map.values()];
}
const byCount = (a, b) => b.count - a.count || String(a.key).localeCompare(String(b.key));
const errRate = (a) => (a.count ? a.errors / a.count : 0);

function peerLabel(peer) {
  if (peer && typeof peer === 'object') return [str(peer.from), str(peer.to)].filter(Boolean).join(' → ');
  return str(peer);
}

function Empty({ text }) {
  const l = useL();
  return <div className="wg-empty">{text || l.empty}</div>;
}

function Table({ head, rows }) {
  return (
    <div className="wg-table-wrap">
      <table className="wg-table">
        <thead>
          <tr>
            {head.map((h, i) => (
              <th key={h} className={i === 0 ? 'wg-l' : 'wg-r'}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((cells, i) => (
            <tr key={`${i}-${str(cells[0])}`}>
              {cells.map((c, j) => (
                <td key={j} className={j === 0 ? 'wg-l wg-key' : 'wg-r'} title={j === 0 ? str(c) : undefined}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Bar({ value, max, tone }) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return (
    <span className="wg-bar">
      <span className={`wg-bar-fill wg-tone-${tone || 'accent'}`} style={{ width: `${pct}%` }} />
    </span>
  );
}

// ---------------------------------------------------------------------------------------------
// Widgets

const CLASS_TONE = {
  '1xx': 'muted', '2xx': 'ok', '3xx': 'accent', '4xx': 'warn', '5xx': 'bad', ok: 'ok', 'rpc-error': 'bad', 'proxy-error': 'bad',
  'parse-error': 'warn', 'ws-normal': 'ok', 'ws-abnormal': 'bad', 'tcp-error': 'bad', error: 'bad',
};

function StatusCodes({ data }) {
  const l = useL();
  const agg = aggregate(rowsOf(data?.ops), (r) => str(r.group?.statusClass) || null).sort((a, b) => a.key.localeCompare(b.key));
  const total = agg.reduce((s, a) => s + a.count, 0);
  if (!total) return <Empty />;
  const max = Math.max(...agg.map((a) => a.count));
  return (
    <div className="wg-bars" data-widget="statusCodes">
      {agg.map((a) => (
        <div className="wg-bar-row" key={a.key}>
          <span className="wg-bar-label">{a.key}</span>
          <Bar value={a.count} max={max} tone={CLASS_TONE[a.key]} />
          <span className="wg-bar-value">{fmtNum(a.count)}</span>
          <span className="wg-bar-sub">{fmtPct(a.count / total)}</span>
        </div>
      ))}
      <div className="wg-foot">
        {l.total} {fmtNum(total)}
      </div>
    </div>
  );
}

function opsTable(rows, l, limit, keyHead) {
  const agg = aggregate(rows, (r) => keyOf(r) || null).sort(byCount).slice(0, limit);
  if (!agg.length) return <Empty />;
  return (
    <Table
      head={[keyHead, l.calls, l.p95, l.errRate]}
      rows={agg.map((a) => [a.key, fmtNum(a.count), fmtMs(a.p95), fmtPct(errRate(a))])}
    />
  );
}

function TopOperations({ data, params }) {
  const l = useL();
  const rows = rowsOf(data?.ops).filter((r) => !isWsKey(keyOf(r)));
  return <div data-widget="topOperations">{opsTable(rows, l, Number(params?.limit) || 8, l.operation)}</div>;
}

function TopPaths({ data, params }) {
  const l = useL();
  // http passthrough paths: rows with an operationKey that is neither JSON-RPC nor a WS message
  const rows = rowsOf(data?.ops).filter((r) => {
    const k = keyOf(r);
    return k && !isWsKey(k) && (isRestKey(k) || k.startsWith('/') || r.group?.decision === 'passthrough');
  });
  return <div data-widget="topPaths">{opsTable(rows, l, Number(params?.limit) || 8, l.path)}</div>;
}

const DECISIONS = ['bypass', 'simulate', 'reject', 'adapt', 'passthrough'];

function arcPath(cx, cy, r0, r1, a0, a1) {
  const p = (r, a) => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  const large = a1 - a0 > Math.PI ? 1 : 0;
  const [x0, y0] = p(r1, a0);
  const [x1, y1] = p(r1, a1);
  const [x2, y2] = p(r0, a1);
  const [x3, y3] = p(r0, a0);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)} A${r1} ${r1} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)} L${x2.toFixed(2)} ${y2.toFixed(2)} A${r0} ${r0} 0 ${large} 0 ${x3.toFixed(2)} ${y3.toFixed(2)} Z`;
}

function Donut({ slices, centerLabel }) {
  const total = slices.reduce((s, x) => s + x.value, 0);
  const cx = 50;
  const cy = 50;
  let angle = -Math.PI / 2;
  return (
    <svg className="wg-donut" viewBox="0 0 100 100" role="img" aria-label={centerLabel}>
      {slices.map((s) => {
        const sweep = (s.value / total) * Math.PI * 2;
        // a single full slice cannot be drawn as one arc
        const a1 = angle + Math.min(sweep, Math.PI * 2 - 0.0001);
        const d = arcPath(cx, cy, 30, 46, angle, a1);
        angle += sweep;
        return <path key={s.key} d={d} className={`wg-slice wg-fill-${s.tone}`} />;
      })}
      <text x="50" y="50" className="wg-donut-text" textAnchor="middle" dominantBaseline="central">
        {centerLabel}
      </text>
    </svg>
  );
}

function Legend({ slices, total }) {
  return (
    <ul className="wg-legend">
      {slices.map((s) => (
        <li key={s.key}>
          <span className={`wg-dot wg-bg-${s.tone}`} />
          <span className="wg-legend-label">{s.label}</span>
          <span className="wg-legend-value">
            {fmtNum(s.value)} · {fmtPct(s.value / total)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function DecisionDonut({ data }) {
  const l = useL();
  const agg = aggregate(rowsOf(data?.ops), (r) => str(r.group?.decision) || null);
  const slices = [...DECISIONS, ...agg.map((a) => a.key).filter((k) => !DECISIONS.includes(k))]
    .map((k) => ({ key: k, label: l[k] || k, value: agg.find((a) => a.key === k)?.count || 0, tone: DECISIONS.includes(k) ? k : 'muted' }))
    .filter((s) => s.value > 0);
  const total = slices.reduce((s, x) => s + x.value, 0);
  if (!total) return <Empty />;
  return (
    <div className="wg-donut-box" data-widget="decisionDonut">
      <Donut slices={slices} centerLabel={fmtNum(total)} />
      <Legend slices={slices} total={total} />
    </div>
  );
}

function RpcMethods({ data, params }) {
  const l = useL();
  const rows = rowsOf(data?.ops).filter((r) => isRpcKey(keyOf(r)));
  const agg = aggregate(rows, (r) => keyOf(r)).sort(byCount).slice(0, Number(params?.limit) || 10);
  if (!agg.length) return <Empty />;
  return (
    <div data-widget="rpcMethods">
      <Table
        head={[l.method, l.calls, l.rpcError, l.p95]}
        rows={agg.map((a) => [a.key, fmtNum(a.count), fmtPct(a.count ? a.rpcErrors / a.count : 0), fmtMs(a.p95)])}
      />
    </div>
  );
}

function RpcErrors({ data }) {
  const l = useL();
  const rows = rowsOf(data?.ops).filter((r) => isRpcKey(keyOf(r)));
  const err = rows.filter((r) => isRpcErrorClass(r.group?.statusClass)).reduce((s, r) => s + (Number(r.count) || 0), 0);
  const all = rows.reduce((s, r) => s + (Number(r.count) || 0), 0);
  if (!all) return <Empty />;
  const slices = [
    { key: 'ok', label: l.ok, value: all - err, tone: 'ok' },
    { key: 'rpc-error', label: l.rpcError, value: err, tone: 'bad' },
  ].filter((s) => s.value > 0);
  return (
    <div className="wg-donut-box" data-widget="rpcErrors">
      <Donut slices={slices} centerLabel={fmtPct(err / all)} />
      <Legend slices={slices} total={all} />
    </div>
  );
}

const wsRows = (data) => rowsOf(data?.ops).filter((r) => isWsKey(keyOf(r)));
// statusClass of closed ws-connection events (@airsim/shared/events statusClass): 1000/1001 normal, anything else abnormal.
const WS_CLOSED = new Set(['ws-normal', 'ws-abnormal']);

function WsConnections({ data }) {
  const l = useL();
  const gauge = data?.live?.gauges?.wsConnections;
  const hasGauge = Number.isFinite(Number(gauge)) && gauge !== null && gauge !== undefined;
  // closed connections: ws-connection rows (channel address keys without a message part)
  const conn = aggregate(
    rowsOf(data?.ops).filter((r) => keyOf(r).startsWith('/') && !isWsKey(keyOf(r)) && WS_CLOSED.has(str(r.group?.statusClass))),
    (r) => keyOf(r),
  ).sort(byCount);
  const closed = conn.reduce((s, a) => s + a.count, 0);
  const failed = conn.reduce((s, a) => s + a.errors, 0);
  if (!hasGauge && !conn.length && !wsRows(data).length) return <Empty />;
  return (
    <div data-widget="wsConnections">
      <div className="wg-stats">
        <div className="wg-stat">
          <div className="wg-stat-value wg-gauge">{hasGauge ? fmtNum(gauge) : '–'}</div>
          <div className="wg-stat-label">{l.open}</div>
        </div>
        <div className="wg-stat">
          <div className="wg-stat-value">{fmtNum(closed)}</div>
          <div className="wg-stat-label">{l.closed}</div>
        </div>
        <div className="wg-stat">
          <div className="wg-stat-value">{fmtNum(failed)}</div>
          <div className="wg-stat-label">{l.failed}</div>
        </div>
      </div>
      {conn.length > 0 && <Table head={[l.channel, l.closed, l.failed]} rows={conn.slice(0, 6).map((a) => [a.key, fmtNum(a.count), fmtNum(a.errors)])} />}
    </div>
  );
}

function WsRates({ data }) {
  const l = useL();
  const ws = wsRows(data);
  const step = Number(data?.stepSeconds) || 5;
  const msgs = ws.reduce((s, r) => s + (Number(r.count) || 0), 0);
  if (!msgs) return <Empty />;
  // rate of the newest bucket when rows carry a bucket time, else the average over the recorded buckets
  const buckets = new Map();
  for (const r of ws) buckets.set(str(r.t), (buckets.get(str(r.t)) || 0) + (Number(r.count) || 0));
  const times = [...buckets.keys()].sort();
  const latest = buckets.get(times[times.length - 1]) || 0;
  const rate = (n) => `${fmtNum(n / step)}${l.perSec}`;
  // per-direction split: ws rows carry the sender in group.direction when grouped by it; peers rows split by peer/direction
  const dirs = new Map();
  for (const r of rowsOf(data?.peers)) {
    const d = str(r.group?.direction);
    if (!d) continue;
    const label = `${l[d] || d} ${peerLabel(r.group?.peer)}`.trim();
    dirs.set(label, (dirs.get(label) || 0) + (Number(r.count) || 0));
  }
  return (
    <div data-widget="wsRates">
      <div className="wg-stats">
        <div className="wg-stat">
          <div className="wg-stat-value">{rate(latest)}</div>
          <div className="wg-stat-label">{l.messages}</div>
        </div>
        <div className="wg-stat">
          <div className="wg-stat-value">{fmtNum(msgs)}</div>
          <div className="wg-stat-label">{l.total}</div>
        </div>
      </div>
      {dirs.size > 0 && <Table head={[l.channel, l.messages]} rows={[...dirs.entries()].map(([k, v]) => [k, rate(v)])} />}
    </div>
  );
}

/** The message name first: table cells cut the end of the text, and the channel is the same on most rows. */
function wsMessageLabel(key) {
  const at = key.indexOf(SEP);
  return at < 0 ? key : `${key.slice(at + SEP.length)} · ${key.slice(0, at)}`;
}

function WsMessages({ data, params }) {
  const l = useL();
  const agg = aggregate(wsRows(data), (r) => keyOf(r)).sort(byCount).slice(0, Number(params?.limit) || 10);
  if (!agg.length) return <Empty />;
  return (
    <div data-widget="wsMessages">
      <Table head={[l.message, l.calls, l.errRate]} rows={agg.map((a) => [wsMessageLabel(a.key), fmtNum(a.count), fmtPct(errRate(a))])} />
    </div>
  );
}

function TcpConnections({ data }) {
  const l = useL();
  const agg = aggregate(rowsOf(data?.peers), (r) => {
    const label = peerLabel(r.group?.peer);
    return label ? `${label}|${str(r.group?.direction)}` : null;
  }).sort(byCount);
  if (!agg.length) return <Empty />;
  return (
    <div data-widget="tcpConnections">
      <Table
        head={[l.target, l.connections, l.bytesIn, l.bytesOut]}
        rows={agg.map((a) => {
          const [label, dir] = a.key.split('|');
          return [dir ? `${label} (${l[dir] || dir})` : label, fmtNum(a.count), fmtBytes(a.bytesIn), fmtBytes(a.bytesOut)];
        })}
      />
    </div>
  );
}

function EgressTargets({ data }) {
  const l = useL();
  const step = Number(data?.stepSeconds) || 5;
  const rows = rowsOf(data?.peers).filter((r) => r.group?.direction === 'egress');
  const agg = aggregate(rows, (r) => peerLabel(r.group?.peer) || null).sort(byCount);
  if (!agg.length) return <Empty />;
  return (
    <div data-widget="egressTargets">
      <Table
        head={[l.target, l.rps, l.calls, l.errors]}
        rows={agg.map((a) => {
          const buckets = new Set(a.rows.map((r) => str(r.t))).size || 1;
          return [a.key, fmtNum(a.count / (step * buckets)), fmtNum(a.count), fmtNum(a.errors)];
        })}
      />
    </div>
  );
}

function PinnedOperations({ data, params }) {
  const l = useL();
  const wanted = Array.isArray(params?.operations) ? params.operations.map(str).filter(Boolean) : [];
  if (!wanted.length) return <Empty text={l.pinnedEmpty} />;
  const agg = aggregate(rowsOf(data?.ops), (r) => keyOf(r) || null);
  const rows = wanted.map((k) => {
    const a = agg.find((x) => x.key === k);
    return a ? [k, fmtNum(a.count), fmtMs(a.p95), fmtPct(errRate(a))] : [k, '0', '–', fmtPct(0)];
  });
  return (
    <div data-widget="pinnedOperations">
      <Table head={[l.operation, l.calls, l.p95, l.errRate]} rows={rows} />
    </div>
  );
}

export const WIDGETS = {
  statusCodes: StatusCodes,
  topOperations: TopOperations,
  topPaths: TopPaths,
  decisionDonut: DecisionDonut,
  rpcMethods: RpcMethods,
  rpcErrors: RpcErrors,
  wsConnections: WsConnections,
  wsRates: WsRates,
  wsMessages: WsMessages,
  tcpConnections: TcpConnections,
  egressTargets: EgressTargets,
  pinnedOperations: PinnedOperations,
};

/** Renders the registered widget of `type`, or a placeholder for unknown types. */
export function Widget({ type, params, serviceId, data }) {
  const l = useL();
  const Component = Object.hasOwn(WIDGETS, type) ? WIDGETS[type] : null;
  if (!Component) {
    return (
      <div className="wg wg-unknown" data-widget="unknown">
        {l.unknown}: {str(type)}
      </div>
    );
  }
  // rows may be unfiltered: keep only the service's rows when a serviceId is given
  let scoped = data || {};
  if (serviceId) {
    const mine = (rows) => (Array.isArray(rows) ? rows.filter((r) => !r?.group?.serviceId || r.group.serviceId === serviceId) : rows);
    scoped = { ...scoped, ops: mine(scoped.ops), peers: mine(scoped.peers) };
  }
  return (
    <div className="wg" data-service={str(serviceId)}>
      <Component params={params || {}} data={scoped} />
    </div>
  );
}

export default Widget;
