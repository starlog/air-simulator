import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { addMessages, t, useLang } from '../i18n.js';
import { getJSON, postJSON, openStream } from '../api.js';
import { ErrorBanner, EmptyState, Pill } from '../components/ui.jsx';
import './dashboard.css';

export const messages = {
  ko: {
    'dash.rps': '총 RPS',
    'dash.errorRate': '오류율',
    'dash.p95': 'p95 지연',
    'dash.ratio': '결정 비율',
    'dash.dropped': '유실 이벤트',
    'dash.violations': '감사 위반',
    'dash.validationViolations': '스키마 검증 위반 {n}건',
    'dash.bypass': '우회',
    'dash.simulate': '시뮬레이션',
    'dash.reject': '거부',
    'dash.timeline': '상태 이력',
    'dash.expose': '노출 URL',
    'dash.logs': '로그',
    'dash.detail': '상세',
    'dash.restart': '재시작',
    'dash.stop': 'Run 중지',
    'dash.stopConfirm': '이 Run을 중지할까요?',
    'dash.gap': '격차 {n}/{total}',
    'dash.noGap': '격차 없음',
    'dash.calls': '호출',
    'dash.errors': '오류',
    'dash.virtual': '가상',
    'dash.group.infra': '인프라',
    'dash.group.clients': '클라이언트',
    'dash.noServices': '서비스가 없습니다.',
    'dash.live': '실시간',
    'dash.offline': '연결 끊김',
    'dash.expiryWarn': '이 Run은 {time} 후 만료됩니다.',
    'dash.idleWarn': '활동이 없어 {time} 후 자동 중지될 수 있습니다.',
    'dash.extend': '연장',
    'dash.expired': '만료 임박',
  },
  en: {
    'dash.rps': 'Total RPS',
    'dash.errorRate': 'Error rate',
    'dash.p95': 'p95 latency',
    'dash.ratio': 'Decision ratio',
    'dash.dropped': 'Dropped events',
    'dash.violations': 'Audit violations',
    'dash.validationViolations': '{n} schema validation violations',
    'dash.bypass': 'bypass',
    'dash.simulate': 'simulate',
    'dash.reject': 'reject',
    'dash.timeline': 'Status history',
    'dash.expose': 'Exposed URLs',
    'dash.logs': 'Logs',
    'dash.detail': 'Detail',
    'dash.restart': 'Restart',
    'dash.stop': 'Stop run',
    'dash.stopConfirm': 'Stop this run?',
    'dash.gap': 'Gap {n}/{total}',
    'dash.noGap': 'No gap',
    'dash.calls': 'Calls',
    'dash.errors': 'Errors',
    'dash.virtual': 'virtual',
    'dash.group.infra': 'infra',
    'dash.group.clients': 'clients',
    'dash.noServices': 'No services.',
    'dash.live': 'Live',
    'dash.offline': 'Disconnected',
    'dash.expiryWarn': 'This run expires in {time}.',
    'dash.idleWarn': 'Due to inactivity this run may be stopped in {time}.',
    'dash.extend': 'Extend',
    'dash.expired': 'about to expire',
  },
};
addMessages(messages);

const WINDOW_MS = 5 * 60 * 1000;
const FINISHED = new Set(['stopped', 'failed']);
const RATE_WINDOW_S = 30;
const PASSTHROUGH_TYPES = new Set(['http', 'tcp']);

const WARN_MS = 15 * 60 * 1000;
const enc = encodeURIComponent;
const fmtRemaining = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const fmtPct = (v) => `${((v || 0) * 100).toFixed(v > 0 && v < 0.001 ? 2 : 1)}%`;
const fmtMs = (v) => (Number.isFinite(v) && v > 0 ? `${v >= 100 ? Math.round(v) : v.toFixed(1)} ms` : '—');
const fmtTime = (v) => (v ? new Date(v).toLocaleTimeString() : '');

/** Aggregates metric rows (groupBy service,decision) into KPI values and per-service counters. */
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
      const s = (perService[sid] ||= { count: 0, errors: 0 });
      s.count += c;
      s.errors += r.errors || 0;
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

function groupKey(svc, cfg) {
  if (cfg?.ui?.group) return cfg.ui.group;
  const serves = svc.serves || [];
  const designer = serves.find((s) => !PASSTHROUGH_TYPES.has(s.type));
  if (designer) return designer.name || designer.protocol || designer.protocolId || 'clients';
  return serves.length ? 'infra' : 'clients';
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
    for (const d of s.dependsOn) {
      const dep = byId.get(d);
      if (dep) visit(dep);
    }
    out.push(s);
  };
  sorted.forEach(visit);
  return out;
}

function buildGroups(run) {
  const cfgById = new Map((run?.config?.services || []).map((c) => [c.id, c]));
  const list = (run?.services || [])
    .filter((s) => s.serviceId !== 'driver')
    .map((s) => {
      const cfg = cfgById.get(s.serviceId);
      return {
        ...s,
        group: groupKey(s, cfg),
        order: cfg?.ui?.order,
        dependsOn: (cfg?.dependsOn || []).map((d) => d.service),
      };
    })
    .filter((s) => !cfgById.get(s.serviceId)?.ui?.hidden);
  const groups = new Map();
  for (const s of orderServices(list)) {
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group).push(s);
  }
  return [...groups.entries()];
}

function Kpi({ label, value, sub, children }) {
  return (
    <div className="dash-kpi">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {sub && <div className="sub">{sub}</div>}
      {children}
    </div>
  );
}

function ServiceCard({ runId, svc, gap, counters, onRestart, busy, canControl }) {
  const image = svc.image?.ref || svc.imageRef;
  const tag = image ? image.split('/').pop() : null;
  return (
    <article className="dash-card">
      <header>
        <h3>{svc.serviceId}</h3>
        <Pill value={svc.status || 'unknown'}>{svc.status || 'unknown'}</Pill>
        {svc.virtual && <span className="badge badge-virtual">{t('dash.virtual')}</span>}
        {gap && (gap.gaps > 0
          ? <span className="badge badge-warn" title={t('dash.gap', { n: gap.gaps, total: gap.total })}>{t('dash.gap', { n: gap.gaps, total: gap.total })}</span>
          : gap.total > 0 && <span className="badge">{t('dash.noGap')}</span>)}
      </header>
      {tag && <div className="row mono muted" title={image}>{tag}</div>}
      {(svc.serves || []).map((sv, i) => (
        <div className="row" key={`${sv.protocolId || sv.protocol}-${i}`}>
          <span>{sv.name || sv.protocol}</span>
          <span className="mono">{sv.supportedVersion ?? '—'} → {sv.targetVersion ?? '—'}</span>
        </div>
      ))}
      <div className="dash-counters">
        <span>{t('dash.calls')} <b>{counters?.count ?? 0}</b></span>
        <span>{t('dash.errors')} <b>{counters?.errors ?? 0}</b></span>
        {svc.proxy?.dropped > 0 && <span className="badge badge-warn">{t('dash.dropped')} {svc.proxy.dropped}</span>}
      </div>
      <div className="actions">
        <a className="btn btn-sm" href={`#/runs/${enc(runId)}/services/${enc(svc.serviceId)}`}>{t('dash.detail')}</a>
        <a className="btn btn-sm" href={`#/runs/${enc(runId)}/logs?service=${enc(svc.serviceId)}`}>{t('dash.logs')}</a>
        {canControl && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onRestart(svc.serviceId)}>{t('dash.restart')}</button>}
      </div>
    </article>
  );
}

export default function RunDashboardPage({ runId, me }) {
  useLang();
  const [run, setRun] = useState(null);
  // Same rule as the server (auth.canControlRun): admins and the run owner; local mode has no `me` limits.
  const canControl = !me || me.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === me.id);
  const [rows, setRows] = useState([]);
  const [coverage, setCoverage] = useState([]);
  const [error, setError] = useState(null);
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(null);
  const [tickAt, setTickAt] = useState(0);
  const [warnKind, setWarnKind] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const [extending, setExtending] = useState(false);
  const timers = useRef({});
  const runRef = useRef(null);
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
  const loadMetrics = useCallback(async () => {
    try {
      // Active run: the last few minutes. Finished run: its whole lifetime, so the KPIs stay meaningful.
      const r = runRef.current;
      const params = { step: '5s', groupBy: 'service,decision', from: new Date(Date.now() - WINDOW_MS).toISOString() };
      if (r && FINISHED.has(r.status)) {
        const start = r.startedAt || r.createdAt;
        const end = r.stoppedAt || r.updatedAt;
        if (start) params.from = start;
        if (end) params.to = end;
        if (start && end && new Date(end) - new Date(start) > 30 * 60 * 1000) params.step = '1m';
      }
      const m = await getJSON(`/runs/${enc(runId)}/metrics`, params);
      setRows(m?.series || []);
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

  // Debounce refreshes triggered by stream events.
  const later = useCallback((key, fn, ms) => {
    if (timers.current[key]) return;
    timers.current[key] = setTimeout(() => {
      timers.current[key] = null;
      fn();
    }, ms);
  }, []);

  useEffect(() => {
    loadRun();
    loadMetrics();
    loadCoverage();
    const close = openStream(runId, {
      open: () => setLive(true),
      error: () => setLive(false),
      'metrics.tick': () => { setTickAt(Date.now()); later('m', loadMetrics, 1000); },
      'run.status': () => later('r', loadRun, 300),
      'service.status': () => later('r', loadRun, 300),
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
      Object.values(timersRef).forEach((id) => id && clearTimeout(id));
    };
  }, [runId, loadRun, loadMetrics, loadCoverage, later]);

  const summary = useMemo(() => summarizeMetrics(rows, tickAt || Date.now()), [rows, tickAt]);
  const gaps = useMemo(() => {
    const out = {};
    for (const c of coverage) {
      const g = (out[c.serviceId] ||= { total: 0, gaps: 0, violations: 0 });
      g.total += 1;
      if (c.decision !== 'bypass') g.gaps += 1;
      g.violations += c.violations || 0;
    }
    return out;
  }, [coverage]);
  const groups = useMemo(() => buildGroups(run), [run]);

  const dropped = (run?.services || []).reduce((n, s) => n + (s.proxy?.dropped || 0), 0);
  // Audit = network-isolation audit (services stopped in 'violation'); schema-validation
  // violations from coverage are a different thing and are shown as the tile's sub line.
  const auditViolations = (run?.services || []).filter((s) => s.status === 'violation').length;
  const validationViolations = Object.values(gaps).reduce((n, g) => n + g.violations, 0);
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

  const history = run?.statusHistory || [];
  return (
    <section className="page">
      <div className="toolbar">
        <h1 className="page-title">{run?.name || runId}</h1>
        {run && <Pill value={run.status}>{run.status}</Pill>}
        {run?.owner?.email && <span className="muted" title={run.owner.email}>{run.owner.email}</span>}
        {!finished && <span className={`badge${live ? '' : ' badge-warn'}`}>{live ? t('dash.live') : t('dash.offline')}</span>}
        <span className="spacer" />
        <a className="btn btn-sm" href={`#/runs/${enc(runId)}/logs`}>{t('dash.logs')}</a>
        {run && canControl && ['running', 'starting', 'degraded'].includes(run.status) && (
          <button type="button" className="btn btn-sm btn-danger" onClick={stop}>{t('dash.stop')}</button>
        )}
      </div>
      <ErrorBanner error={error} onRetry={() => { loadRun(); loadMetrics(); }} />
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

      <div className="dash-kpis">
        <Kpi label={t('dash.rps')} value={finished ? '—' : summary.rps.toFixed(1)} />
        <Kpi label={t('dash.errorRate')} value={fmtPct(summary.errorRate)} />
        <Kpi label={t('dash.p95')} value={fmtMs(summary.p95)} />
        <Kpi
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
        <Kpi label={t('dash.dropped')} value={dropped} />
        <Kpi label={t('dash.violations')} value={auditViolations} sub={t('dash.validationViolations', { n: validationViolations })} />
      </div>

      {history.length > 0 && (
        <div>
          <strong>{t('dash.timeline')}</strong>
          <ul className="dash-timeline">
            {history.map((h, i) => (
              <li key={i} title={h.reason || ''}>
                <Pill value={h.status}>{h.status}</Pill>
                <span>{fmtTime(h.at)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(run?.expose || []).length > 0 && (
        <div className="dash-expose">
          <strong>{t('dash.expose')}</strong>
          {run.expose.map((e) => (
            <span key={`${e.serviceId}:${e.port}`}>
              {e.serviceId}: <a className="dash-link mono" href={e.url} target="_blank" rel="noreferrer">{e.url}</a>
            </span>
          ))}
        </div>
      )}

      {run && groups.length === 0 && <EmptyState title={t('dash.noServices')} />}
      {groups.map(([name, list]) => (
        <div className="dash-group" key={name}>
          <h2>{name === 'infra' || name === 'clients' ? t(`dash.group.${name}`) : name}</h2>
          <div className="dash-cards">
            {list.map((svc) => (
              <ServiceCard
                key={svc.serviceId}
                runId={runId}
                svc={svc}
                gap={gaps[svc.serviceId]}
                counters={summary.perService[svc.serviceId]}
                onRestart={restart}
                busy={busy === svc.serviceId}
                canControl={canControl}
              />
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}
