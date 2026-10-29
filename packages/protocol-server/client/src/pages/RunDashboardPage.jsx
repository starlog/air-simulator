import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { addMessages, t, useLang } from '../i18n.js';
import { getJSON, postJSON, openStream } from '../api.js';
import { ErrorBanner, EmptyState, Pill } from '../components/ui.jsx';
import { Topology } from '../components/Topology.jsx';
import { Widget } from '../components/widgets.jsx';
import './dashboard.css';

// Run dashboard (FR-8.2, FR-8-B): built only from the Layout document (GET /runs/:id/layout):
// KPI row (layout.kpis), topology panel, then one section per layout group with service cards
// (or a dense list when layout.mode is 'compact').

export const messages = {
  ko: {
    'dash.rps': '총 RPS',
    'dash.errorRate': '오류율',
    'dash.p95': 'p95 지연',
    'dash.ratio': '결정 비율',
    'dash.ingestLag': '수집 지연',
    'dash.ingestLagSub': '프록시 대기 이벤트',
    'dash.dropped': '유실 이벤트',
    'dash.violations': '감사 위반',
    'dash.validationViolations': '스키마 검증 위반 {n}건',
    'dash.bypass': '우회',
    'dash.simulate': '시뮬레이션',
    'dash.reject': '거부',
    'dash.timeline': '상태 이력',
    'dash.expose': '노출 URL',
    'dash.logs': '로그',
    'dash.group.infra': '인프라',
    'dash.group.clients': '클라이언트',
    'dash.detail': '상세',
    'dash.restart': '재시작',
    'dash.stop': 'Run 중지',
    'dash.stopConfirm': '이 Run을 중지할까요?',
    'dash.gap': '시뮬레이션 {simulate} / 거부 {reject} (전체 {total})',
    'dash.gapShort': '{simulate}/{reject}/{total}',
    'dash.noGap': '격차 없음',
    'dash.calls': '호출',
    'dash.errors': '오류',
    'dash.virtual': '가상',
    'dash.noServices': '서비스가 없습니다.',
    'dash.live': '실시간',
    'dash.offline': '연결 끊김',
    'dash.expiryWarn': '이 Run은 {time} 후 만료됩니다.',
    'dash.idleWarn': '활동이 없어 {time} 후 자동 중지될 수 있습니다.',
    'dash.extend': '연장',
    'dash.expired': '만료 임박',
    'dash.topology': '토폴로지',
    'dash.loading': '레이아웃을 불러오는 중…',
    'dash.col.service': '서비스',
    'dash.col.status': '상태',
    'dash.col.image': '이미지',
    'dash.col.versions': '버전 (S → T)',
    'dash.col.gap': '격차 (시뮬/거부/전체)',
    'dash.col.calls': '호출',
    'dash.col.errorRate': '오류율',
    'dash.col.p95': 'p95',
    'dash.col.links': '바로가기',
    'dash.noTabs': '표시할 위젯이 없습니다.',
  },
  en: {
    'dash.rps': 'Total RPS',
    'dash.errorRate': 'Error rate',
    'dash.p95': 'p95 latency',
    'dash.ratio': 'Decision ratio',
    'dash.ingestLag': 'Ingest lag',
    'dash.ingestLagSub': 'events queued at proxies',
    'dash.dropped': 'Dropped events',
    'dash.violations': 'Audit violations',
    'dash.validationViolations': '{n} schema validation violations',
    'dash.bypass': 'bypass',
    'dash.simulate': 'simulate',
    'dash.reject': 'reject',
    'dash.timeline': 'Status history',
    'dash.expose': 'Exposed URLs',
    'dash.logs': 'Logs',
    'dash.group.infra': 'Infrastructure',
    'dash.group.clients': 'Clients',
    'dash.detail': 'Detail',
    'dash.restart': 'Restart',
    'dash.stop': 'Stop run',
    'dash.stopConfirm': 'Stop this run?',
    'dash.gap': 'simulate {simulate} / reject {reject} of {total}',
    'dash.gapShort': '{simulate}/{reject}/{total}',
    'dash.noGap': 'No gap',
    'dash.calls': 'Calls',
    'dash.errors': 'Errors',
    'dash.virtual': 'virtual',
    'dash.noServices': 'No services.',
    'dash.live': 'Live',
    'dash.offline': 'Disconnected',
    'dash.expiryWarn': 'This run expires in {time}.',
    'dash.idleWarn': 'Due to inactivity this run may be stopped in {time}.',
    'dash.extend': 'Extend',
    'dash.expired': 'about to expire',
    'dash.topology': 'Topology',
    'dash.loading': 'Loading the layout…',
    'dash.col.service': 'Service',
    'dash.col.status': 'Status',
    'dash.col.image': 'Image',
    'dash.col.versions': 'Versions (S → T)',
    'dash.col.gap': 'Gap (sim/rej/total)',
    'dash.col.calls': 'Calls',
    'dash.col.errorRate': 'Error rate',
    'dash.col.p95': 'p95',
    'dash.col.links': 'Links',
    'dash.noTabs': 'No widgets to show.',
  },
};
addMessages(messages);

const WINDOW_MS = 5 * 60 * 1000;
const FINISHED = new Set(['stopped', 'failed']);
const RATE_WINDOW_S = 30;
const DEFAULT_KPIS = ['rps', 'errorRate', 'p95', 'decisionRatio', 'ingestLag', 'dropped', 'auditViolations'];
const OPS_GROUP_BY = 'serviceId,operationKey,decision,statusClass';
const PEERS_GROUP_BY = 'serviceId,peer,direction';
const STEP_SECONDS = { '5s': 5, '1m': 60, '5m': 300 };

const WARN_MS = 15 * 60 * 1000;
const enc = encodeURIComponent;
/** String form of a server value (objects/arrays are never rendered as React children). */
const str = (v) => (v === null || v === undefined || typeof v === 'object' ? '' : String(v));
const arr = (v) => (Array.isArray(v) ? v : []);
const fmtRemaining = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const fmtPct = (v) => `${((v || 0) * 100).toFixed(v > 0 && v < 0.001 ? 2 : 1)}%`;
const fmtMs = (v) => (Number.isFinite(v) && v > 0 ? `${v >= 100 ? Math.round(v) : v.toFixed(1)} ms` : '—');
const fmtTime = (v) => (v ? new Date(v).toLocaleTimeString() : '');
const tagOf = (image) => (image ? image.split('/').pop() : '');

/** Grid columns for a viewport width: 4 at >= 1920px, 3 at >= 1280px, 1 below 768px, else 2. */
export function columnsFor(width) {
  const w = Number(width) || 0;
  if (w >= 1920) return 4;
  if (w >= 1280) return 3;
  if (w >= 768) return 2;
  return 1;
}

/** Columns a card of `size` spans (s = 1, m = 2, l = full row), clamped to the column count. */
export function spanFor(size, cols) {
  const want = size === 'l' ? cols : size === 'm' ? 2 : 1;
  return Math.max(1, Math.min(want, cols));
}

/** Aggregates metric rows (grouped by service and decision, ...) into KPI values and per-service counters. */
export function summarizeMetrics(rows, now = Date.now()) {
  const decisions = { bypass: 0, simulate: 0, reject: 0 };
  const perService = {};
  let count = 0;
  let errors = 0;
  let recent = 0;
  let p95 = 0;
  for (const r of rows || []) {
    const c = r.count || 0;
    const tMs = r.t ? new Date(r.t).getTime() : now;
    count += c;
    errors += r.errors || 0;
    if (tMs >= now - RATE_WINDOW_S * 1000 - 5000) recent += c;
    if (r.p95 > p95) p95 = r.p95;
    const d = r.group?.decision;
    if (d in decisions) decisions[d] += c;
    const sid = r.group?.service ?? r.group?.serviceId;
    if (sid) {
      const s = (perService[sid] ||= { count: 0, errors: 0, p95: 0 });
      s.count += c;
      s.errors += r.errors || 0;
      if (c > 0 && r.p95 > s.p95) s.p95 = r.p95;
    }
  }
  return {
    rps: recent / RATE_WINDOW_S,
    errorRate: count ? errors / count : 0,
    p95,
    decisions,
    decisionTotal: decisions.bypass + decisions.simulate + decisions.reject,
    perService,
  };
}

/** Orders services by ui.order, then so that dependencies come first. */
export function orderServices(list) {
  const byId = new Map(list.map((s) => [s.serviceId, s]));
  const sorted = [...list].sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || a.serviceId.localeCompare(b.serviceId));
  const out = [];
  const seen = new Set();
  const visit = (s) => {
    if (seen.has(s.serviceId)) return;
    seen.add(s.serviceId);
    for (const d of s.dependsOn || []) {
      const dep = byId.get(d);
      if (dep) visit(dep);
    }
    out.push(s);
  };
  sorted.forEach(visit);
  return out;
}

/** Viewport width, updated on resize. */
function useViewportWidth() {
  const read = () => (typeof window !== 'undefined' ? window.innerWidth : 1920);
  const [width, setWidth] = useState(read);
  useEffect(() => {
    const on = () => setWidth(read());
    on();
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return width;
}

/** Groups metric rows by group.serviceId. */
function byService(rows) {
  const out = new Map();
  for (const r of rows) {
    const sid = str(r?.group?.serviceId);
    if (!sid) continue;
    if (!out.has(sid)) out.set(sid, []);
    out.get(sid).push(r);
  }
  return out;
}

function Kpi({ type, label, value, sub, children }) {
  return (
    <div className="dash-kpi" data-kpi={type}>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {sub && <div className="sub">{sub}</div>}
      {children}
    </div>
  );
}

function GapBadge({ gap }) {
  const total = Number(gap?.total) || 0;
  if (!total) return null;
  const simulate = Number(gap?.simulate) || 0;
  const reject = Number(gap?.reject) || 0;
  if (simulate + reject === 0) return <span className="badge dash-gap">{t('dash.noGap')}</span>;
  const text = t('dash.gap', { simulate, reject, total });
  return <span className="badge badge-warn dash-gap" title={text}>{text}</span>;
}

function VersionList({ versions }) {
  return arr(versions).map((v, i) => (
    <div className="row dash-version" key={`${str(v?.protocol)}-${i}`}>
      <span>{str(v?.protocol)}</span>
      <span className="mono">{str(v?.supported) || '—'} → {str(v?.target) || '—'}</span>
    </div>
  ));
}

function ServiceLinks({ runId, serviceId, canControl, busy, onRestart }) {
  return (
    <>
      <a className="btn btn-sm" href={`#/runs/${enc(runId)}/services/${enc(serviceId)}`}>{t('dash.detail')}</a>
      <a className="btn btn-sm" href={`#/runs/${enc(runId)}/logs?service=${enc(serviceId)}`}>{t('dash.logs')}</a>
      {canControl && (
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onRestart(serviceId)}>{t('dash.restart')}</button>
      )}
    </>
  );
}

function ServiceCard({ runId, card, status, span, full, svc, counters, data, onRestart, busy, canControl }) {
  const header = card.header || {};
  const image = str(header.image);
  const tabs = arr(card.tabs);
  const [active, setActive] = useState(() => str(tabs[0]?.key));
  const current = tabs.find((tb) => str(tb.key) === active) || tabs[0] || null;
  const titleOf = (tb, i) => str(tb.title) || str(arr(header.versions)[i]?.protocol) || str(tb.key);
  const dropped = Number(svc?.proxy?.dropped) || 0;
  const color = str(card.color);
  return (
    <article
      className={`dash-card size-${str(card.size) || 's'}${color ? ' has-color' : ''}`}
      data-service={str(card.serviceId)}
      data-size={str(card.size)}
      data-span={full ? 'full' : String(span)}
      style={{ gridColumn: full ? '1 / -1' : `span ${span}`, ...(color ? { borderTopColor: color } : {}) }}
    >
      <header>
        <h3>{str(card.serviceId)}</h3>
        <Pill value={status || 'unknown'}>{status || 'unknown'}</Pill>
        {card.virtual === true && <span className="badge badge-virtual">{t('dash.virtual')}</span>}
        <GapBadge gap={header.gap} />
      </header>
      {image && <div className="row mono muted dash-image" title={image}>{tagOf(image)}</div>}
      <VersionList versions={header.versions} />
      <div className="dash-counters">
        <span>{t('dash.calls')} <b>{counters?.count ?? 0}</b></span>
        <span>{t('dash.errors')} <b>{counters?.errors ?? 0}</b></span>
        {dropped > 0 && <span className="badge badge-warn">{t('dash.dropped')} {dropped}</span>}
      </div>
      {tabs.length > 0 ? (
        <div className="dash-tabs-box">
          <div className="dash-tabs" role="tablist">
            {tabs.map((tb, i) => {
              const key = str(tb.key) || String(i);
              const selected = current === tb;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`dash-tab${selected ? ' active' : ''}`}
                  title={titleOf(tb, i)}
                  onClick={() => setActive(str(tb.key))}
                >
                  {titleOf(tb, i)}
                </button>
              );
            })}
          </div>
          {current && (
            <div className="dash-tab-panel" role="tabpanel" data-tab={str(current.key)}>
              {arr(current.widgets).map((w, i) => (
                <div className="dash-widget" key={`${str(w?.type)}-${i}`} data-widget-type={str(w?.type)}>
                  <Widget type={str(w?.type)} params={w?.params} serviceId={str(card.serviceId)} data={data} />
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="muted dash-notabs">{t('dash.noTabs')}</div>
      )}
      <div className="actions">
        <ServiceLinks runId={runId} serviceId={str(card.serviceId)} canControl={canControl} busy={busy} onRestart={onRestart} />
      </div>
    </article>
  );
}

const COMPACT_ROW_H = 38;
const COMPACT_ROW_H_NARROW = 66;
const COMPACT_GROUP_H = 34;

/** Dense list of every service (layout.mode 'compact'), virtualized. */
function CompactList({ runId, groups, statusOf, perService, canControl, busy, onRestart, narrow }) {
  const items = useMemo(() => {
    const out = [];
    for (const g of groups) {
      out.push({ kind: 'group', group: g });
      for (const card of arr(g.cards)) out.push({ kind: 'svc', card });
    }
    return out;
  }, [groups]);
  const scrollRef = useRef(null);
  const rowH = narrow ? COMPACT_ROW_H_NARROW : COMPACT_ROW_H;
  const virt = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (items[i]?.kind === 'group' ? COMPACT_GROUP_H : rowH),
    overscan: 10,
  });
  useEffect(() => {
    virt.measure();
  }, [rowH, virt]);
  return (
    <div className={`dash-compact${narrow ? ' narrow' : ''}`} data-testid="dash-compact">
      {!narrow && (
        <div className="dash-crow dash-chead" role="row">
          <span>{t('dash.col.service')}</span>
          <span>{t('dash.col.status')}</span>
          <span>{t('dash.col.image')}</span>
          <span>{t('dash.col.versions')}</span>
          <span>{t('dash.col.gap')}</span>
          <span className="num">{t('dash.col.calls')}</span>
          <span className="num">{t('dash.col.errorRate')}</span>
          <span className="num">{t('dash.col.p95')}</span>
          <span>{t('dash.col.links')}</span>
        </div>
      )}
      <div className="dash-compact-scroll" ref={scrollRef}>
        <div style={{ height: virt.getTotalSize(), position: 'relative', width: '100%' }}>
          {virt.getVirtualItems().map((v) => {
            const item = items[v.index];
            const style = { position: 'absolute', top: 0, left: 0, right: 0, height: v.size, transform: `translateY(${v.start}px)` };
            if (item.kind === 'group') {
              return (
                <div key={`g:${str(item.group.id)}`} className="dash-cgroup" data-group={str(item.group.id)} style={style}>
                  <h2>{groupTitle(item.group)}</h2>
                  <span className="muted">{arr(item.group.cards).length}</span>
                </div>
              );
            }
            const { card } = item;
            const sid = str(card.serviceId);
            const header = card.header || {};
            const image = str(header.image);
            const status = statusOf(card);
            const c = perService[sid];
            const versions = arr(header.versions).map((x) => `${str(x?.supported) || '—'} → ${str(x?.target) || '—'}`).join(', ');
            const versionsTitle = arr(header.versions).map((x) => `${str(x?.protocol)}: ${str(x?.supported) || '—'} → ${str(x?.target) || '—'}`).join('\n');
            const gap = header.gap || {};
            const gapText = Number(gap.total) > 0 ? t('dash.gapShort', { simulate: Number(gap.simulate) || 0, reject: Number(gap.reject) || 0, total: Number(gap.total) || 0 }) : '—';
            return (
              <div key={`s:${sid}`} className="dash-crow" role="row" data-service={sid} style={style}>
                <span className="c-name" title={sid}>
                  <b>{sid}</b>
                  {card.virtual === true && <span className="badge badge-virtual">{t('dash.virtual')}</span>}
                </span>
                <span className="c-status"><Pill value={status || 'unknown'}>{status || 'unknown'}</Pill></span>
                <span className="c-image mono muted" title={image}>{tagOf(image) || '—'}</span>
                <span className="c-versions mono" title={versionsTitle}>{versions || '—'}</span>
                <span
                  className={`c-gap${Number(gap.simulate) + Number(gap.reject) > 0 ? ' warn' : ''}`}
                  title={Number(gap.total) > 0 ? t('dash.gap', { simulate: Number(gap.simulate) || 0, reject: Number(gap.reject) || 0, total: Number(gap.total) || 0 }) : ''}
                >
                  {gapText}
                </span>
                <span className="c-calls num" title={t('dash.col.calls')}>{c?.count ?? 0}</span>
                <span className="c-err num" title={t('dash.col.errorRate')}>{fmtPct(c?.count ? c.errors / c.count : 0)}</span>
                <span className="c-p95 num" title={t('dash.col.p95')}>{fmtMs(c?.p95)}</span>
                <span className="c-links">
                  <ServiceLinks runId={runId} serviceId={sid} canControl={canControl} busy={busy === sid} onRestart={onRestart} />
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Built-in layout groups ('infra', 'clients' - FR-8.11) are translated; config and protocol names are shown as is. */
function groupTitle(g) {
  const id = str(g?.id);
  if ((id === 'infra' || id === 'clients') && str(g?.title) === id) return t(`dash.group.${id}`);
  return str(g?.title) || id;
}

export default function RunDashboardPage({ runId, me }) {
  useLang();
  const [run, setRun] = useState(null);
  // Same rule as the server (auth.canControlRun): admins and the run owner; local mode has no `me` limits.
  const canControl = !me || me.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === me.id);
  const [layout, setLayout] = useState(null);
  const [rows, setRows] = useState([]);
  const [peers, setPeers] = useState([]);
  const [step, setStep] = useState('5s');
  const [ticks, setTicks] = useState({});
  const [overrides, setOverrides] = useState({});
  const [coverage, setCoverage] = useState([]);
  const [error, setError] = useState(null);
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(null);
  const [tickAt, setTickAt] = useState(0);
  const [warnKind, setWarnKind] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const [extending, setExtending] = useState(false);
  // null = not toggled yet: open by default, collapsed in compact mode (many services, mostly a long column).
  const [topoOpen, setTopoOpen] = useState(null);
  const width = useViewportWidth();
  const cols = columnsFor(width);
  const timers = useRef({});
  const runRef = useRef(null);
  const disconnected = useRef(false);
  runRef.current = run;
  const finished = !!run && FINISHED.has(run.status);

  const loadRun = useCallback(async () => {
    try {
      setRun(await getJSON(`/runs/${enc(runId)}`));
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, [runId]);
  const loadLayout = useCallback(async () => {
    try {
      const doc = await getJSON(`/runs/${enc(runId)}/layout`);
      setLayout(doc);
      // A layout that already reports the live status replaces the SSE override of that service.
      const statuses = new Map(arr(doc?.groups).flatMap((g) => arr(g?.cards)).map((c) => [str(c?.serviceId), str(c?.header?.status)]));
      setOverrides((prev) => {
        const next = {};
        let changed = false;
        for (const [sid, st] of Object.entries(prev)) {
          if (statuses.get(sid) === st) changed = true;
          else next[sid] = st;
        }
        return changed ? next : prev;
      });
    } catch (e) {
      setError(e);
    }
  }, [runId]);
  const loadMetrics = useCallback(async () => {
    try {
      // Active run: the last few minutes. Finished run: its whole lifetime, so the KPIs stay meaningful.
      const r = runRef.current;
      const params = { step: '5s', from: new Date(Date.now() - WINDOW_MS).toISOString() };
      if (r && FINISHED.has(r.status)) {
        const start = r.startedAt || r.createdAt;
        const end = r.stoppedAt || r.updatedAt;
        if (start) params.from = start;
        if (end) params.to = end;
        if (start && end && new Date(end) - new Date(start) > 30 * 60 * 1000) params.step = '1m';
      }
      const [ops, prs] = await Promise.all([
        getJSON(`/runs/${enc(runId)}/metrics`, { ...params, groupBy: OPS_GROUP_BY }),
        getJSON(`/runs/${enc(runId)}/metrics`, { ...params, groupBy: PEERS_GROUP_BY }),
      ]);
      setRows(arr(ops?.series));
      setPeers(arr(prs?.series));
      setStep(str(ops?.step) || params.step);
    } catch (e) {
      setError(e);
    }
  }, [runId]);
  const loadCoverage = useCallback(async () => {
    try {
      setCoverage((await getJSON(`/runs/${enc(runId)}/coverage`))?.items || []);
    } catch {
      // coverage is optional on the dashboard
    }
  }, [runId]);

  // Throttle refreshes triggered by stream events (one pending refresh per key).
  const later = useCallback((key, fn, ms) => {
    if (timers.current[key]) return;
    timers.current[key] = setTimeout(() => {
      timers.current[key] = null;
      fn();
    }, ms);
  }, []);

  useEffect(() => {
    loadRun();
    loadLayout();
    loadMetrics();
    loadCoverage();
    const close = openStream(runId, {
      open: () => {
        setLive(true);
        if (disconnected.current) {
          // Events may have been missed while disconnected: drop the SSE overrides and reload.
          disconnected.current = false;
          setOverrides({});
          later('r', loadRun, 100);
          later('l', loadLayout, 100);
        }
      },
      error: () => {
        disconnected.current = true;
        setLive(false);
      },
      'metrics.tick': (data) => {
        setTickAt(Date.now());
        const sid = str(data?.serviceId);
        if (sid) setTicks((prev) => ({ ...prev, [sid]: data }));
        later('m', loadMetrics, 1000);
      },
      'run.status': () => later('r', loadRun, 300),
      'service.status': (data) => {
        // Show the new status at once; the layout follows with 'layout.updated'.
        const sid = str(data?.serviceId);
        const st = str(data?.status);
        if (sid && st) setOverrides((prev) => (prev[sid] === st ? prev : { ...prev, [sid]: st }));
        later('r', loadRun, 300);
      },
      'layout.updated': () => later('l', loadLayout, 150),
      'plan.updated': () => later('c', loadCoverage, 500),
      alert: (data) => {
        if (data?.kind === 'ttl-warning' || data?.kind === 'idle-warning') {
          setWarnKind(data.kind);
          if (data.expiresAt) setRun((r) => (r ? { ...r, expiresAt: data.expiresAt } : r));
        }
        later('r', loadRun, 300);
      },
    });
    const timersRef = timers.current;
    return () => {
      close();
      Object.keys(timersRef).forEach((k) => {
        if (timersRef[k]) clearTimeout(timersRef[k]);
        timersRef[k] = null;
      });
    };
  }, [runId, loadRun, loadLayout, loadMetrics, loadCoverage, later]);

  const summary = useMemo(() => summarizeMetrics(rows, tickAt || Date.now()), [rows, tickAt]);
  const validationViolations = useMemo(() => coverage.reduce((n, c) => n + (Number(c?.violations) || 0), 0), [coverage]);
  const opsBy = useMemo(() => byService(rows), [rows]);
  const peersBy = useMemo(() => byService(peers), [peers]);
  const stepSeconds = STEP_SECONDS[step] || 5;
  const svcById = useMemo(() => new Map(arr(run?.services).map((s) => [str(s?.serviceId), s])), [run]);
  const groups = useMemo(() => arr(layout?.groups).filter((g) => g && typeof g === 'object'), [layout]);
  const statusOf = useCallback((card) => overrides[str(card?.serviceId)] || str(card?.header?.status), [overrides]);
  // The topology shows the live statuses too.
  const topoShown = topoOpen ?? layout?.mode !== 'compact';
  const topoLayout = useMemo(() => {
    if (!layout?.topology) return layout;
    const nodes = arr(layout.topology.nodes).map((n) => (overrides[str(n?.serviceId)] ? { ...n, status: overrides[n.serviceId] } : n));
    return { ...layout, topology: { ...layout.topology, nodes } };
  }, [layout, overrides]);

  const services = arr(run?.services);
  const dropped = services.reduce((n, s) => n + (Number(s?.proxy?.dropped) || 0), 0);
  const queued = services.reduce((n, s) => n + (Number(s?.proxy?.queue) || 0), 0);
  // Audit = network-isolation audit (services stopped in 'violation'); schema-validation
  // violations from coverage are a different thing and are shown as the tile's sub line.
  const auditViolations = services.filter((s) => s?.status === 'violation').length;
  const total = summary.decisionTotal || 1;

  const restart = async (sid) => {
    setBusy(sid);
    try {
      await postJSON(`/runs/${enc(runId)}/services/${enc(sid)}/restart`, {});
      await loadRun();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  const stop = async () => {
    if (!window.confirm(t('dash.stopConfirm'))) return;
    try {
      await postJSON(`/runs/${enc(runId)}/stop`, {});
      await loadRun();
    } catch (e) {
      setError(e);
    }
  };

  const expiresMs = run?.expiresAt ? new Date(run.expiresAt).getTime() : null;
  const active = !!run && !finished;
  const nearExpiry = active && expiresMs !== null && expiresMs - now <= WARN_MS;
  const showWarn = active && (nearExpiry || !!warnKind);
  useEffect(() => {
    if (!showWarn) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [showWarn]);
  const extend = async () => {
    setExtending(true);
    try {
      const res = await postJSON(`/runs/${enc(runId)}/extend`, {});
      if (res?.expiresAt) setRun((r) => (r ? { ...r, expiresAt: res.expiresAt } : r));
      setWarnKind(null);
      setNow(Date.now());
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      setExtending(false);
    }
  };
  // A successful extension beyond the warning window clears the banner.
  const warnVisible = showWarn && (nearExpiry || (warnKind && (expiresMs === null || expiresMs - now <= WARN_MS)));

  // Reload KPIs over the full run window once the run has finished.
  useEffect(() => {
    if (finished) loadMetrics();
  }, [finished, loadMetrics]);

  const kpiRenderers = {
    rps: () => <Kpi key="rps" type="rps" label={t('dash.rps')} value={finished ? '—' : summary.rps.toFixed(1)} />,
    errorRate: () => <Kpi key="errorRate" type="errorRate" label={t('dash.errorRate')} value={fmtPct(summary.errorRate)} />,
    p95: () => <Kpi key="p95" type="p95" label={t('dash.p95')} value={fmtMs(summary.p95)} />,
    decisionRatio: () => (
      <Kpi
        key="decisionRatio"
        type="decisionRatio"
        label={t('dash.ratio')}
        value={`${Math.round((summary.decisions.bypass / total) * 100)} / ${Math.round((summary.decisions.simulate / total) * 100)} / ${Math.round((summary.decisions.reject / total) * 100)}`}
        sub={`${t('dash.bypass')} / ${t('dash.simulate')} / ${t('dash.reject')} (%)`}
      >
        <div className="dash-ratio" aria-hidden="true">
          <span className="r-bypass" style={{ width: `${(summary.decisions.bypass / total) * 100}%` }} />
          <span className="r-simulate" style={{ width: `${(summary.decisions.simulate / total) * 100}%` }} />
          <span className="r-reject" style={{ width: `${(summary.decisions.reject / total) * 100}%` }} />
        </div>
      </Kpi>
    ),
    ingestLag: () => <Kpi key="ingestLag" type="ingestLag" label={t('dash.ingestLag')} value={queued} sub={t('dash.ingestLagSub')} />,
    dropped: () => <Kpi key="dropped" type="dropped" label={t('dash.dropped')} value={dropped} />,
    auditViolations: () => (
      <Kpi key="auditViolations" type="auditViolations" label={t('dash.violations')} value={auditViolations} sub={t('dash.validationViolations', { n: validationViolations })} />
    ),
  };
  const kpiTypes = arr(layout?.kpis).map((k) => str(k?.type)).filter((k) => Object.hasOwn(kpiRenderers, k));
  const kpiOrder = [...new Set(kpiTypes.length ? kpiTypes : DEFAULT_KPIS)];

  const history = arr(run?.statusHistory);
  const compact = layout?.mode === 'compact';
  return (
    <section className="page dash-page">
      <div className="toolbar">
        <h1 className="page-title">{str(run?.name) || runId}</h1>
        {run && <Pill value={str(run.status)}>{str(run.status)}</Pill>}
        {str(run?.owner?.email) && <span className="muted" title={run.owner.email}>{run.owner.email}</span>}
        {!finished && <span className={`badge${live ? '' : ' badge-warn'}`}>{live ? t('dash.live') : t('dash.offline')}</span>}
        <span className="spacer" />
        <a className="btn btn-sm" href={`#/runs/${enc(runId)}/logs`}>{t('dash.logs')}</a>
        {run && canControl && ['running', 'starting', 'degraded'].includes(run.status) && (
          <button type="button" className="btn btn-sm btn-danger" onClick={stop}>{t('dash.stop')}</button>
        )}
      </div>
      <ErrorBanner error={error} onRetry={() => { loadRun(); loadLayout(); loadMetrics(); }} />
      {warnVisible && canControl && (
        <div className="error-banner" role="alert" style={{ alignItems: 'center' }}>
          <div className="grow">
            {t(warnKind === 'idle-warning' && !nearExpiry ? 'dash.idleWarn' : 'dash.expiryWarn', {
              time: expiresMs !== null ? fmtRemaining(expiresMs - now) : t('dash.expired'),
            })}
          </div>
          <button type="button" className="btn btn-sm btn-primary" disabled={extending} onClick={extend}>{t('dash.extend')}</button>
        </div>
      )}

      <div className="dash-kpis">{kpiOrder.map((type) => kpiRenderers[type]())}</div>

      {history.length > 0 && (
        <div>
          <strong>{t('dash.timeline')}</strong>
          <ul className="dash-timeline">
            {history.map((h, i) => (
              <li key={i} title={str(h?.reason)}>
                <Pill value={str(h?.status)}>{str(h?.status)}</Pill>
                <span>{fmtTime(h?.at)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {arr(run?.expose).length > 0 && (
        <div className="dash-expose">
          <strong>{t('dash.expose')}</strong>
          {run.expose.map((e) => (
            <span key={`${str(e?.serviceId)}:${str(e?.port)}`}>
              {str(e?.serviceId)}: <a className="dash-link mono" href={str(e?.url)} target="_blank" rel="noreferrer">{str(e?.url)}</a>
            </span>
          ))}
        </div>
      )}

      {layout && (
        <details className="dash-topology" open={topoShown} onToggle={(e) => { if (e.currentTarget.open !== topoShown) setTopoOpen(e.currentTarget.open); }}>
          <summary>{t('dash.topology')}</summary>
          {topoShown && <Topology runId={runId} layout={topoLayout} peers={peers} />}
        </details>
      )}

      {!layout && !error && <div className="muted dash-loading">{t('dash.loading')}</div>}
      {layout && groups.length === 0 && <EmptyState title={t('dash.noServices')} />}

      {layout && compact && groups.length > 0 && (
        <CompactList
          runId={runId}
          groups={groups}
          statusOf={statusOf}
          perService={summary.perService}
          canControl={canControl}
          busy={busy}
          onRestart={restart}
          narrow={width < 1100}
        />
      )}

      {layout && !compact && groups.map((g) => (
        <section className="dash-group" key={str(g.id)} data-group={str(g.id)}>
          <h2>{groupTitle(g)}</h2>
          <div className="dash-cards" data-cols={cols} style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
            {arr(g.cards).map((card) => {
              const sid = str(card?.serviceId);
              const size = str(card?.size);
              return (
                <ServiceCard
                  key={sid}
                  runId={runId}
                  card={card}
                  status={statusOf(card)}
                  span={spanFor(size, cols)}
                  full={size === 'l'}
                  svc={svcById.get(sid)}
                  counters={summary.perService[sid]}
                  data={{ ops: opsBy.get(sid) || [], peers: peersBy.get(sid) || [], live: ticks[sid] || null, stepSeconds }}
                  onRestart={restart}
                  busy={busy === sid}
                  canControl={canControl}
                />
              );
            })}
          </div>
        </section>
      ))}
    </section>
  );
}
