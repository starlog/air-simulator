import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { addMessages, t, useLang } from '../i18n.js';
import { getJSON, postJSON, openStream } from '../api.js';
import { ErrorBanner, EmptyState, JsonView, KeyValue, Pill, Tabs } from '../components/ui.jsx';
import './dashboard.css';

export const messages = {
  ko: {
    'svc.back': '← 대시보드',
    'svc.tab.overview': '개요',
    'svc.tab.coverage': '커버리지',
    'svc.tab.sent': '보낸 요청',
    'svc.tab.conformance': '적합성',
    'svc.tab.plan': 'Plan',
    'svc.container': '컨테이너',
    'svc.imageRef': '이미지',
    'svc.imageId': '고정 이미지 ID',
    'svc.status': '상태',
    'svc.restarts': '재시작 횟수',
    'svc.metadata': '메타데이터',
    'svc.serverName': '서버 이름',
    'svc.releaseVersion': '릴리스 버전',
    'svc.protocols': '프로토콜',
    'svc.metaEndpoint': '메타 엔드포인트',
    'svc.unverified': '미검증',
    'svc.resolution': 'S / T 결정',
    'svc.protocol': '프로토콜',
    'svc.supported': 'S',
    'svc.target': 'T',
    'svc.resolvedBy': '결정 근거',
    'svc.filter': '필터 (operation, 분류, 결정)',
    'svc.col.operation': 'Operation',
    'svc.col.classification': '분류',
    'svc.col.decision': '결정',
    'svc.col.decidedBy': '결정 요인',
    'svc.col.causes': '원인',
    'svc.col.calls': '호출',
    'svc.col.errorRate': '오류율',
    'svc.col.p95': 'p95',
    'svc.col.violations': '위반',
    'svc.sent.hint': '이 서비스가 호출자로서 보낸 요청 중 검증 위반이 있는 건 (대상 operation별)',
    'svc.sent.target': '대상',
    'svc.sent.count': '건수',
    'svc.sent.last': '최근',
    'svc.sent.sample': '위반 내용',
    'svc.sent.truncated': '일부만 표시됩니다.',
    'svc.sent.empty': '검증 위반 요청이 없습니다.',
    'svc.conf.run': '적합성 테스트 실행',
    'svc.conf.started': '적합성 테스트를 시작했습니다.',
    'svc.conf.empty': '보고서가 없습니다.',
    'svc.conf.report': '보고서 {id}',
    'svc.plan': '최신 Plan (원본)',
    'svc.noPlan': 'Plan이 없습니다.',
    'svc.logs': '로그',
    'svc.restart': '재시작',
  },
  en: {
    'svc.back': '← Dashboard',
    'svc.tab.overview': 'Overview',
    'svc.tab.coverage': 'Coverage',
    'svc.tab.sent': 'Sent requests',
    'svc.tab.conformance': 'Conformance',
    'svc.tab.plan': 'Plan',
    'svc.container': 'Container',
    'svc.imageRef': 'Image',
    'svc.imageId': 'Pinned image ID',
    'svc.status': 'Status',
    'svc.restarts': 'Restarts',
    'svc.metadata': 'Metadata',
    'svc.serverName': 'Server name',
    'svc.releaseVersion': 'Release version',
    'svc.protocols': 'Protocols',
    'svc.metaEndpoint': 'Meta endpoint',
    'svc.unverified': 'unverified',
    'svc.resolution': 'S / T resolution',
    'svc.protocol': 'Protocol',
    'svc.supported': 'S',
    'svc.target': 'T',
    'svc.resolvedBy': 'Resolved by',
    'svc.filter': 'Filter (operation, classification, decision)',
    'svc.col.operation': 'Operation',
    'svc.col.classification': 'Classification',
    'svc.col.decision': 'Decision',
    'svc.col.decidedBy': 'Decided by',
    'svc.col.causes': 'Causes',
    'svc.col.calls': 'Calls',
    'svc.col.errorRate': 'Error rate',
    'svc.col.p95': 'p95',
    'svc.col.violations': 'Violations',
    'svc.sent.hint': 'Requests this service sent as a caller that failed request validation, by target operation',
    'svc.sent.target': 'Target',
    'svc.sent.count': 'Count',
    'svc.sent.last': 'Last',
    'svc.sent.sample': 'Violation',
    'svc.sent.truncated': 'Only a subset is shown.',
    'svc.sent.empty': 'No requests with validation violations.',
    'svc.conf.run': 'Run conformance test',
    'svc.conf.started': 'Conformance test started.',
    'svc.conf.empty': 'No reports.',
    'svc.conf.report': 'Report {id}',
    'svc.plan': 'Latest plan (raw)',
    'svc.noPlan': 'No plan.',
    'svc.logs': 'Logs',
    'svc.restart': 'Restart',
  },
};
addMessages(messages);

const enc = encodeURIComponent;
const fmtPct = (v) => `${((v || 0) * 100).toFixed(1)}%`;
const fmtMs = (v) => (Number.isFinite(v) && v > 0 ? `${v >= 100 ? Math.round(v) : v.toFixed(1)} ms` : '—');

const COLS = [
  { key: 'operationKey', label: 'svc.col.operation', num: false },
  { key: 'classification', label: 'svc.col.classification' },
  { key: 'decision', label: 'svc.col.decision' },
  { key: 'decidedBy', label: 'svc.col.decidedBy' },
  { key: 'causes', label: 'svc.col.causes' },
  { key: 'calls', label: 'svc.col.calls', num: true },
  { key: 'errorRate', label: 'svc.col.errorRate', num: true },
  { key: 'p95', label: 'svc.col.p95', num: true },
  { key: 'violations', label: 'svc.col.violations', num: true },
];
const GRID = { gridTemplateColumns: 'minmax(220px,3fr) 100px 100px 110px minmax(160px,2fr) 70px 80px 80px 70px' };

function causeText(c) {
  const s = (c?.summary || []).filter(Boolean).join('; ');
  return c?.count ? `${c.count}${s ? ` · ${s}` : ''}` : '';
}

function CoverageTable({ items }) {
  useLang();
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState({ key: 'operationKey', dir: 1 });
  const scrollRef = useRef(null);

  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = q
      ? items.filter((r) => [r.operationKey, r.classification, r.decision, r.decidedBy].some((v) => String(v ?? '').toLowerCase().includes(q)))
      : [...items];
    const val = (r) => (sort.key === 'causes' ? r.causes?.count ?? 0 : r[sort.key]);
    list.sort((a, b) => {
      const x = val(a);
      const y = val(b);
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? ''));
      return c * sort.dir;
    });
    return list;
  }, [items, filter, sort]);

  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => 30, overscan: 12 });

  return (
    <div>
      <div className="toolbar">
        <input className="dash-input" value={filter} placeholder={t('svc.filter')} onChange={(e) => setFilter(e.target.value)} />
        <span className="muted">{rows.length} / {items.length}</span>
      </div>
      {items.length === 0 ? <EmptyState /> : (
        <div className="dash-grid dash-scroll" ref={scrollRef}>
          <div className="gr gh" style={GRID}>
            {COLS.map((c) => (
              <span key={c.key} className={c.num ? 'num' : ''}>
                <button type="button" onClick={() => setSort((s) => ({ key: c.key, dir: s.key === c.key ? -s.dir : 1 }))}>
                  {t(c.label)}{sort.key === c.key ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}
                </button>
              </span>
            ))}
          </div>
          <div style={{ height: virt.getTotalSize(), position: 'relative', minWidth: 900 }}>
            {virt.getVirtualItems().map((v) => {
              const r = rows[v.index];
              return (
                <div
                  key={`${r.protocolId}:${r.operationKey}`}
                  className="gr"
                  style={{ ...GRID, position: 'absolute', top: 0, left: 0, right: 0, height: v.size, transform: `translateY(${v.start}px)` }}
                >
                  <span className="mono" title={r.operationKey}>{r.operationKey}</span>
                  <span><Pill value={r.classification ?? 'unknown'}>{r.classification ?? 'unknown'}</Pill></span>
                  <span><Pill value={r.decision ?? 'unknown'}>{r.decision ?? '—'}</Pill></span>
                  <span>{r.decidedBy ?? '—'}</span>
                  <span title={causeText(r.causes)}>{causeText(r.causes)}</span>
                  <span className="num">{r.calls}</span>
                  <span className="num">{fmtPct(r.errorRate)}</span>
                  <span className="num">{fmtMs(r.p95)}</span>
                  <span className="num">{r.violations || 0}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function violationText(e) {
  const v = (e.validation || []).find((x) => !x.skipped) || {};
  const err = (v.errors || [])[0];
  return err?.message || err?.path || v.message || v.summary || '';
}

function SentRequests({ runId, serviceId }) {
  useLang();
  const [state, setState] = useState({ loading: true, items: [], truncated: false, error: null });
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await getJSON(`/runs/${enc(runId)}/events`, { peer: serviceId, violations: 'true', limit: 500 });
        if (alive) setState({ loading: false, items: r?.items || [], truncated: !!r?.nextCursor, error: null });
      } catch (error) {
        if (alive) setState({ loading: false, items: [], truncated: false, error });
      }
    })();
    return () => { alive = false; };
  }, [runId, serviceId]);

  const groups = useMemo(() => {
    const map = new Map();
    for (const e of state.items) {
      // Only requests this service sent as the caller.
      if (e.peer?.from && e.peer.from !== serviceId) continue;
      const target = e.peer?.to || e.serviceId;
      if (!target || target === serviceId) continue;
      const key = `${target}\u0000${e.operationKey}`;
      const g = map.get(key) || { target, op: e.operationKey, count: 0, last: null, sample: '' };
      g.count += 1;
      if (!g.last || e.ts > g.last) g.last = e.ts;
      if (!g.sample) g.sample = violationText(e);
      map.set(key, g);
    }
    return [...map.values()].sort((a, b) => b.count - a.count);
  }, [state.items, serviceId]);

  return (
    <div>
      <p className="muted">{t('svc.sent.hint')}</p>
      <ErrorBanner error={state.error} />
      {state.truncated && <p className="muted">{t('svc.sent.truncated')}</p>}
      {!state.loading && !state.error && groups.length === 0 && <EmptyState title={t('svc.sent.empty')} />}
      {groups.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t('svc.sent.target')}</th>
                <th>{t('svc.col.operation')}</th>
                <th>{t('svc.sent.count')}</th>
                <th>{t('svc.sent.last')}</th>
                <th>{t('svc.sent.sample')}</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <tr key={`${g.target}:${g.op}`}>
                  <td>{g.target}</td>
                  <td className="mono">{g.op}</td>
                  <td>{g.count}</td>
                  <td>{g.last ? new Date(g.last).toLocaleString() : ''}</td>
                  <td>{g.sample}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function SourceBadge({ source }) {
  return source ? <span className="badge badge-src">{source}</span> : null;
}

function reportId(r) {
  return r.reportId ?? r._id ?? r.id;
}

function reportMatches(r, serviceId) {
  const s = r.service ?? r.serviceId ?? r.services;
  if (s === undefined || s === null) return true;
  return Array.isArray(s) ? s.includes(serviceId) : s === serviceId;
}

function ConformanceTab({ runId, serviceId, canControl = true }) {
  useLang();
  const [reports, setReports] = useState([]);
  const [error, setError] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      setReports((await getJSON(`/runs/${enc(runId)}/conformance`))?.items || []);
    } catch (e) {
      setError(e);
    }
  }, [runId]);
  useEffect(() => { load(); }, [load]);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await postJSON(`/runs/${enc(runId)}/conformance`, { service: serviceId });
      setNote(t('svc.conf.started'));
      await load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const mine = reports.filter((r) => reportMatches(r, serviceId));
  return (
    <div>
      <div className="toolbar">
        {canControl && <button type="button" className="btn btn-primary" disabled={busy} onClick={start}>{t('svc.conf.run')}</button>}
        {note && <span className="muted">{note}</span>}
      </div>
      <ErrorBanner error={error} />
      {mine.length === 0 ? <EmptyState title={t('svc.conf.empty')} /> : (
        <ul>
          {mine.map((r) => (
            <li key={reportId(r)}>
              <a className="dash-link" href={`#/runs/${enc(runId)}/conformance/${enc(reportId(r))}`}>
                {t('svc.conf.report', { id: reportId(r) })}
              </a>{' '}
              {r.status && <Pill value={r.status}>{r.status}</Pill>}{' '}
              <span className="muted">{r.createdAt || r.startedAt ? new Date(r.createdAt || r.startedAt).toLocaleString() : ''}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PlanTab({ runId, serviceId, refreshKey }) {
  useLang();
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let alive = true;
    getJSON(`/runs/${enc(runId)}/services/${enc(serviceId)}/plan`)
      .then((p) => alive && setPlan(p))
      .catch((e) => alive && setError(e));
    return () => { alive = false; };
  }, [runId, serviceId, refreshKey]);
  return (
    <div>
      <h2 className="dash-sec">{t('svc.plan')}</h2>
      <ErrorBanner error={error} />
      {plan ? <JsonView value={plan} defaultOpen={1} /> : !error && <EmptyState title={t('svc.noPlan')} />}
    </div>
  );
}

function Overview({ svc }) {
  useLang();
  const md = svc.metadata || {};
  const src = md.sources || {};
  const image = svc.image || {};
  const restarts = svc.restarts ?? svc.docker?.restarts ?? svc.proxy?.restarts ?? 0;
  return (
    <div className="dash-cols">
      <div className="dash-sec">
        <h2>{t('svc.container')}</h2>
        <KeyValue
          items={[
            [t('svc.imageRef'), <span className="mono">{image.ref || '—'}</span>],
            [t('svc.imageId'), <span className="mono">{image.id || md.imageId || '—'}</span>],
            [t('svc.status'), <Pill value={svc.status || 'unknown'}>{svc.status || 'unknown'}</Pill>],
            [t('svc.restarts'), restarts],
          ]}
        />
      </div>
      <div className="dash-sec">
        <h2>
          {t('svc.metadata')} {md.unverified && <span className="badge badge-warn">{t('svc.unverified')}</span>}
        </h2>
        {svc.metadata ? (
          <KeyValue
            items={[
              [t('svc.serverName'), <>{md.serverName} <SourceBadge source={src.serverName} /></>],
              [t('svc.releaseVersion'), <>{md.releaseVersion} <SourceBadge source={src.releaseVersion} /></>],
              [t('svc.protocols'), <>{(md.protocols || []).map((p) => (typeof p === 'string' ? p : `${p.name || p.protocol}@${p.version ?? p.supportedVersion ?? '?'}`)).join(', ') || '—'} <SourceBadge source={src.protocols} /></>],
              [t('svc.metaEndpoint'), <>{md.metaEndpoint ? <span className="mono">{typeof md.metaEndpoint === 'string' ? md.metaEndpoint : JSON.stringify(md.metaEndpoint)}</span> : '—'} {md.metaEndpoint && <SourceBadge source="endpoint" />}</>],
            ]}
          />
        ) : <EmptyState />}
      </div>
      <div className="dash-sec" style={{ gridColumn: '1 / -1' }}>
        <h2>{t('svc.resolution')}</h2>
        {(svc.serves || []).length === 0 ? <EmptyState /> : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('svc.protocol')}</th><th>{t('svc.supported')}</th><th>{t('svc.target')}</th><th>{t('svc.resolvedBy')}</th>
                </tr>
              </thead>
              <tbody>
                {svc.serves.map((s, i) => (
                  <tr key={`${s.protocolId || s.protocol}-${i}`}>
                    <td>{s.name || s.protocol}</td>
                    <td className="mono">{s.supportedVersion ?? '—'}{s.floorOf ? ` (floor of ${s.floorOf})` : ''}</td>
                    <td className="mono">{s.targetVersion ?? '—'}{s.targetSpecified === false ? ' *' : ''}</td>
                    <td><span className="badge">{s.supportedResolvedBy ?? '—'}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export default function ServicePage({ runId, serviceId, me }) {
  useLang();
  const [tab, setTab] = useState('overview');
  const [svc, setSvc] = useState(null);
  const [coverage, setCoverage] = useState([]);
  const [error, setError] = useState(null);
  const [planKey, setPlanKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [owner, setOwner] = useState(null);
  // Same rule as the server (auth.canControlRun): admins and the run owner; local mode has no `me` limits.
  const canControl = !me || me.role === 'admin' || (owner?.id !== undefined && owner.id === me.id);

  const loadRun = useCallback(async () => {
    try {
      const run = await getJSON(`/runs/${enc(runId)}`);
      setSvc((run?.services || []).find((s) => s.serviceId === serviceId) || null);
      setOwner(run?.owner ?? null);
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, [runId, serviceId]);
  const loadCoverage = useCallback(async () => {
    try {
      const c = await getJSON(`/runs/${enc(runId)}/coverage`);
      setCoverage((c?.items || []).filter((i) => i.serviceId === serviceId));
    } catch (e) {
      setError(e);
    }
  }, [runId, serviceId]);

  useEffect(() => {
    loadRun();
    loadCoverage();
    let timer = null;
    const debounce = (fn) => () => {
      clearTimeout(timer);
      timer = setTimeout(fn, 500);
    };
    const close = openStream(runId, {
      'service.status': debounce(loadRun),
      'plan.updated': debounce(() => { loadCoverage(); setPlanKey((k) => k + 1); }),
      'metrics.tick': debounce(loadCoverage),
    });
    return () => {
      close();
      clearTimeout(timer);
    };
  }, [runId, serviceId, loadRun, loadCoverage]);

  const restart = async () => {
    setBusy(true);
    try {
      await postJSON(`/runs/${enc(runId)}/services/${enc(serviceId)}/restart`, {});
      await loadRun();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const tabs = [
    { id: 'overview', label: t('svc.tab.overview') },
    { id: 'coverage', label: t('svc.tab.coverage') },
    { id: 'sent', label: t('svc.tab.sent') },
    { id: 'conformance', label: t('svc.tab.conformance') },
    { id: 'plan', label: t('svc.tab.plan') },
  ];

  return (
    <section className="page">
      <div className="toolbar">
        <a className="dash-link" href={`#/runs/${enc(runId)}`}>{t('svc.back')}</a>
        <h1 className="page-title">{serviceId}</h1>
        {svc && <Pill value={svc.status || 'unknown'}>{svc.status || 'unknown'}</Pill>}
        {svc?.virtual && <span className="badge badge-virtual">virtual</span>}
        <span className="spacer" />
        <a className="btn btn-sm" href={`#/runs/${enc(runId)}/logs?service=${enc(serviceId)}`}>{t('svc.logs')}</a>
        {canControl && <button type="button" className="btn btn-sm" disabled={busy} onClick={restart}>{t('svc.restart')}</button>}
      </div>
      <ErrorBanner error={error} onRetry={() => { loadRun(); loadCoverage(); }} />
      <Tabs tabs={tabs} active={tab} onChange={setTab} />
      <div style={{ paddingTop: 12 }}>
        {tab === 'overview' && (svc ? <Overview svc={svc} /> : !error && <EmptyState title={t('common.loading')} />)}
        {tab === 'coverage' && <CoverageTable items={coverage} />}
        {tab === 'sent' && <SentRequests runId={runId} serviceId={serviceId} />}
        {tab === 'conformance' && <ConformanceTab runId={runId} serviceId={serviceId} canControl={canControl} />}
        {tab === 'plan' && <PlanTab runId={runId} serviceId={serviceId} refreshKey={planKey} />}
      </div>
    </section>
  );
}
