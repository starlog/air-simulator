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
    'svc.planGap': 'Plan 격차',
    'svc.restart': '재시작',
    'svc.col.protocol': '프로토콜',
    'svc.filter.decision': '결정: 전체',
    'svc.filter.classification': '분류: 전체',
    'svc.dir.client': '클라이언트 → 서버',
    'svc.dir.server': '서버 → 클라이언트',
    'svc.planRevision': 'Plan 리비전',
    'svc.src.metadata': '출처',
    'svc.runtime': '런타임 메타데이터 검증',
    'svc.runtime.none': '런타임 메타데이터가 아직 수신되지 않았습니다.',
    'svc.runtime.ok': '준비 단계 메타데이터와 일치합니다.',
    'svc.runtime.error': '런타임 메타데이터 오류',
    'svc.mismatch.title': '메타데이터 불일치',
    'svc.mismatch.recompiled': '런타임 메타데이터로 Plan을 다시 컴파일했습니다 (리비전 {rev}).',
    'svc.mismatch.failed': '엄격 모드로 서비스가 실패 처리되었습니다 (리비전 {rev}).',
    'svc.mismatch.field': '필드',
    'svc.mismatch.prepared': '준비 시',
    'svc.mismatch.runtime': '런타임',
    'svc.basis.none': '없음',
    'svc.conn': '열린 연결',
    'svc.conn.empty': '열린 연결이 없습니다.',
    'svc.conn.peer': '피어',
    'svc.conn.target': '경로 / 포트',
    'svc.conn.opened': '연결 시각',
    'svc.conn.traffic': '메시지 / 바이트',
    'svc.conn.kind': '종류',
    'svc.conn.actions': '동작',
    'svc.tab.logs': '컨테이너 로그',
    'svc.replicas': '복제본 {ready}/{n}',
    'svc.replicas.title': '복제본 (Target 컨테이너)',
    'svc.replica': '복제본',
    'svc.replica.container': '컨테이너',
    'svc.replica.ip': 'IP',
    'svc.replica.state': '상태',
    'svc.replica.restarts': '재시작',
    'svc.egress': '외부 egress',
    'svc.egress.hosts': '허용된 외부 호스트',
    'svc.tls': 'TLS',
    'svc.tls.title': 'TLS {mode}',
    'svc.clog.container': '컨테이너',
    'svc.clog.target': 'Target',
    'svc.clog.proxy': 'Proxy',
    'svc.clog.tail': '줄 수',
    'svc.clog.follow': '따라가기 (2초마다 갱신)',
    'svc.clog.refresh': '새로고침',
    'svc.clog.empty': '로그가 없습니다.',
    'svc.clog.count': '{n}줄',
    'svc.inject': '메시지 주입',
    'svc.inject.title': '연결 {id}에 서버 메시지 주입 (채널 {channel})',
    'svc.inject.message': '메시지 (서버 → 클라이언트)',
    'svc.inject.none': '이 채널에는 주입할 수 있는 서버 방향 메시지가 없습니다.',
    'svc.inject.payload': 'Payload (JSON, 선택)',
    'svc.inject.payloadInvalid': 'Payload가 올바른 JSON이 아닙니다.',
    'svc.inject.send': '보내기',
    'svc.inject.cancel': '취소',
    'svc.inject.ok': '메시지를 주입했습니다 (이벤트 {id}).',
    'svc.inject.fail': '주입 실패: {reason}',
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
    'svc.planGap': 'Plan gap',
    'svc.restart': 'Restart',
    'svc.col.protocol': 'Protocol',
    'svc.filter.decision': 'Decision: all',
    'svc.filter.classification': 'Classification: all',
    'svc.dir.client': 'client → server',
    'svc.dir.server': 'server → client',
    'svc.planRevision': 'Plan revision',
    'svc.src.metadata': 'Source',
    'svc.runtime': 'Runtime metadata check',
    'svc.runtime.none': 'No runtime metadata received yet.',
    'svc.runtime.ok': 'Matches the metadata prepared before start.',
    'svc.runtime.error': 'Runtime metadata error',
    'svc.mismatch.title': 'Metadata mismatch',
    'svc.mismatch.recompiled': 'The plan was recompiled from the runtime metadata (revision {rev}).',
    'svc.mismatch.failed': 'The service was failed by strict metadata mode (revision {rev}).',
    'svc.mismatch.field': 'Field',
    'svc.mismatch.prepared': 'Prepared',
    'svc.mismatch.runtime': 'Runtime',
    'svc.basis.none': 'none',
    'svc.conn': 'Open connections',
    'svc.conn.empty': 'No open connections.',
    'svc.conn.peer': 'Peer',
    'svc.conn.target': 'Path / port',
    'svc.conn.opened': 'Opened at',
    'svc.conn.traffic': 'Messages / bytes',
    'svc.conn.kind': 'Kind',
    'svc.conn.actions': 'Actions',
    'svc.tab.logs': 'Container logs',
    'svc.replicas': 'Replicas {ready}/{n}',
    'svc.replicas.title': 'Replicas (Target containers)',
    'svc.replica': 'Replica',
    'svc.replica.container': 'Container',
    'svc.replica.ip': 'IP',
    'svc.replica.state': 'State',
    'svc.replica.restarts': 'Restarts',
    'svc.egress': 'External egress',
    'svc.egress.hosts': 'Allowed external hosts',
    'svc.tls': 'TLS',
    'svc.tls.title': 'TLS {mode}',
    'svc.clog.container': 'Container',
    'svc.clog.target': 'Target',
    'svc.clog.proxy': 'Proxy',
    'svc.clog.tail': 'Lines',
    'svc.clog.follow': 'Follow (refresh every 2 s)',
    'svc.clog.refresh': 'Refresh',
    'svc.clog.empty': 'No log lines.',
    'svc.clog.count': '{n} lines',
    'svc.inject': 'Inject message',
    'svc.inject.title': 'Inject a server message into connection {id} (channel {channel})',
    'svc.inject.message': 'Message (server → client)',
    'svc.inject.none': 'This channel has no server-direction message to inject.',
    'svc.inject.payload': 'Payload (JSON, optional)',
    'svc.inject.payloadInvalid': 'The payload is not valid JSON.',
    'svc.inject.send': 'Send',
    'svc.inject.cancel': 'Cancel',
    'svc.inject.ok': 'Message injected (event {id}).',
    'svc.inject.fail': 'Inject failed: {reason}',
  },
};
addMessages(messages);

const enc = encodeURIComponent;
const fmtPct = (v) => `${((v || 0) * 100).toFixed(1)}%`;
const fmtMs = (v) => (Number.isFinite(v) && v > 0 ? `${v >= 100 ? Math.round(v) : v.toFixed(1)} ms` : '—');

const COLS = [
  { key: 'operationKey', label: 'svc.col.operation' },
  { key: 'protocolName', label: 'svc.col.protocol' },
  { key: 'classification', label: 'svc.col.classification' },
  { key: 'decision', label: 'svc.col.decision' },
  { key: 'decidedBy', label: 'svc.col.decidedBy' },
  { key: 'causes', label: 'svc.col.causes' },
  { key: 'calls', label: 'svc.col.calls', num: true },
  { key: 'errorRate', label: 'svc.col.errorRate', num: true },
  { key: 'p95', label: 'svc.col.p95', num: true },
  { key: 'violations', label: 'svc.col.violations', num: true },
];
const GRID = { gridTemplateColumns: 'minmax(220px,3fr) minmax(90px,1fr) 100px 100px 110px minmax(140px,2fr) 70px 80px 80px 70px' };
const WS_SEP = ' › ';

/** Plain text for any server value (never an object as a React child). */
function text(v) {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return '—';
  }
}

/** Replica rows of a service doc (only services with more than one Target have them). */
function replicaRows(svc) {
  return (Array.isArray(svc?.replicas) ? svc.replicas : [])
    .filter((r) => r && typeof r === 'object')
    .map((r, i) => ({
      replica: Number.isInteger(r.replica) ? r.replica : i,
      containerId: text(r.containerId),
      ip: text(r.ip),
      state: text(r.state) || 'unknown',
      restarts: Number(r.restarts) || 0,
    }));
}

/** serves[].tls of the service: the run config is the source (the service doc keeps no `tls` per serve). */
function tlsModeOf(serve, cfgServes) {
  if (typeof serve?.tls === 'string' && serve.tls) return serve.tls;
  const m = cfgServes.find((c) => (c?.protocol === serve?.protocol || c?.protocol === serve?.name) && String(c?.port) === String(serve?.port));
  return typeof m?.tls === 'string' ? m.tls : '';
}

function causeText(c) {
  const s = (c?.summary || []).filter(Boolean).join('; ');
  return c?.count ? `${c.count}${s ? ` · ${s}` : ''}` : '';
}

/** Operation index of the plan: protocolId -> name/type, `${protocolId}\u0000${key}` -> direction. */
function indexPlan(plan) {
  const protocols = new Map();
  const directions = new Map();
  for (const p of plan?.protocols || []) {
    protocols.set(p.protocolId, { name: p.name, type: p.type });
    for (const op of p.operations || []) {
      const dir = op.direction ?? op.match?.direction;
      if (dir) directions.set(`${p.protocolId}\u0000${op.key}`, dir);
    }
  }
  return { protocols, directions };
}

function CoverageTable({ items, plan }) {
  useLang();
  const [filter, setFilter] = useState('');
  const [decision, setDecision] = useState('');
  const [classification, setClassification] = useState('');
  const [sort, setSort] = useState({ key: 'operationKey', dir: 1 });
  const scrollRef = useRef(null);
  const index = useMemo(() => indexPlan(plan), [plan]);

  const all = useMemo(
    () => items.map((r) => ({
      ...r,
      protocolName: index.protocols.get(r.protocolId)?.name ?? '',
      direction: r.direction ?? index.directions.get(`${r.protocolId}\u0000${r.operationKey}`) ?? null,
    })),
    [items, index],
  );
  const decisions = useMemo(() => [...new Set(items.map((r) => r.decision).filter(Boolean))].sort(), [items]);
  const classes = useMemo(() => [...new Set(items.map((r) => r.classification).filter(Boolean))].sort(), [items]);

  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = all.filter((r) => {
      if (decision && r.decision !== decision) return false;
      if (classification && r.classification !== classification) return false;
      if (!q) return true;
      return [r.operationKey, r.protocolName, r.classification, r.decision, r.decidedBy, r.direction, causeText(r.causes)]
        .some((v) => String(v ?? '').toLowerCase().includes(q));
    });
    const val = (r) => (sort.key === 'causes' ? r.causes?.count ?? 0 : r[sort.key]);
    list.sort((a, b) => {
      const x = val(a);
      const y = val(b);
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? ''));
      return c * sort.dir;
    });
    return list;
  }, [all, filter, decision, classification, sort]);

  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => 30, overscan: 12 });

  return (
    <div>
      <div className="toolbar">
        <input className="dash-input" aria-label={t('svc.filter')} value={filter} placeholder={t('svc.filter')} onChange={(e) => setFilter(e.target.value)} />
        <select className="dash-input" aria-label="decision" value={decision} onChange={(e) => setDecision(e.target.value)}>
          <option value="">{t('svc.filter.decision')}</option>
          {decisions.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
        <select className="dash-input" aria-label="classification" value={classification} onChange={(e) => setClassification(e.target.value)}>
          <option value="">{t('svc.filter.classification')}</option>
          {classes.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
        <span className="muted">{rows.length} / {items.length}</span>
      </div>
      {items.length === 0 ? <EmptyState /> : (
        <div className="dash-grid dash-scroll" ref={scrollRef}>
          <div className="gr gh" style={{ ...GRID, minWidth: 1000 }}>
            {COLS.map((c) => (
              <span key={c.key} className={c.num ? 'num' : ''}>
                <button type="button" onClick={() => setSort((s) => ({ key: c.key, dir: s.key === c.key ? -s.dir : 1 }))}>
                  {t(c.label)}{sort.key === c.key ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}
                </button>
              </span>
            ))}
          </div>
          <div style={{ height: virt.getTotalSize(), position: 'relative', minWidth: 1000 }}>
            {virt.getVirtualItems().map((v) => {
              const r = rows[v.index];
              const isWs = r.operationKey.includes(WS_SEP);
              return (
                <div
                  key={`${r.protocolId}:${r.operationKey}`}
                  className="gr cov-row"
                  style={{ ...GRID, minWidth: 1000, position: 'absolute', top: 0, left: 0, right: 0, height: v.size, transform: `translateY(${v.start}px)` }}
                >
                  <span className="mono" title={r.operationKey}>
                    {isWs && r.direction && (
                      <span className="badge" title={t(`svc.dir.${r.direction}`)}>{r.direction === 'client' ? '→' : '←'} {r.direction}</span>
                    )}{' '}
                    {r.operationKey}
                  </span>
                  <span title={r.protocolName}>{r.protocolName}</span>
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

function RuntimeCheck({ svc }) {
  useLang();
  const mm = svc.metadataMismatch;
  const rt = svc.runtimeMetadata;
  return (
    <div className="dash-sec" style={{ gridColumn: '1 / -1' }}>
      <h2>{t('svc.runtime')}</h2>
      {svc.runtimeMetadataError && (
        <div className="error-banner" role="alert">
          <span className="grow">{t('svc.runtime.error')}: {text(svc.runtimeMetadataError)}</span>
        </div>
      )}
      {mm && Array.isArray(mm.fields) && mm.fields.length > 0 ? (
        <div className="error-banner mismatch-box" role="alert" style={{ borderColor: 'var(--warn)', flexDirection: 'column' }}>
          <strong>{t('svc.mismatch.title')}</strong>
          <span>{t(mm.action === 'failed' ? 'svc.mismatch.failed' : 'svc.mismatch.recompiled', { rev: text(mm.planRevision) })}</span>
          <div className="table-wrap" style={{ width: '100%' }}>
            <table className="table">
              <thead>
                <tr><th>{t('svc.mismatch.field')}</th><th>{t('svc.mismatch.prepared')}</th><th>{t('svc.mismatch.runtime')}</th></tr>
              </thead>
              <tbody>
                {mm.fields.map((f, i) => (
                  <tr key={`${text(f.field)}-${i}`}>
                    <td className="mono">{text(f.field)}</td>
                    <td className="mono">{text(f.prepared)}</td>
                    <td className="mono">{text(f.runtime)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : rt ? (
        <p className="muted">{t('svc.runtime.ok')}</p>
      ) : !svc.runtimeMetadataError && <p className="muted">{t('svc.runtime.none')}</p>}
      {rt && (
        <KeyValue
          items={[
            [t('svc.serverName'), <span className="mono">{text(rt.serverName)}</span>],
            [t('svc.releaseVersion'), <span className="mono">{text(rt.releaseVersion ?? rt.version)}</span>],
            [t('svc.protocols'), <span className="mono">{(Array.isArray(rt.protocols) ? rt.protocols : []).map((p) => `${text(p?.name)}@${text(p?.version)}`).join(', ') || '—'}</span>],
          ]}
        />
      )}
    </div>
  );
}

const fmtTime = (v) => {
  const d = v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleString() : '—';
};

function peerText(e) {
  const p = e.peer;
  if (!p) return '—';
  if (typeof p === 'string') return p;
  return text(p.from ?? p.to ?? null);
}

const LOG_POLL_MS = 2000;
const TAILS = [100, 200, 500, 1000];

function ContainerLogs({ runId, serviceId }) {
  useLang();
  const [container, setContainer] = useState('target');
  const [tail, setTail] = useState(200);
  const [follow, setFollow] = useState(true);
  const [state, setState] = useState({ items: [], error: null, loaded: false });
  const [tick, setTick] = useState(0);
  const scrollRef = useRef(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await getJSON(`/runs/${enc(runId)}/services/${enc(serviceId)}/logs`, { tail, container });
        if (alive) setState({ items: Array.isArray(r?.items) ? r.items : [], error: null, loaded: true });
      } catch (error) {
        if (alive) setState((s) => ({ ...s, error, loaded: true }));
      }
    };
    load();
    const timer = follow ? setInterval(load, LOG_POLL_MS) : null;
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
    };
  }, [runId, serviceId, container, tail, follow, tick]);

  const rows = state.items;
  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => 20, overscan: 20 });
  const last = rows.length;
  useEffect(() => {
    if (follow && last > 0) virt.scrollToIndex(last - 1, { align: 'end' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [follow, last, rows[last - 1]?.ts]);

  return (
    <div data-testid="svc-clog">
      <div className="toolbar">
        <label className="muted" htmlFor="svc-clog-container">{t('svc.clog.container')}</label>
        <select id="svc-clog-container" className="dash-input" style={{ minWidth: 0 }} aria-label={t('svc.clog.container')} value={container} onChange={(e) => setContainer(e.target.value)}>
          <option value="target">{t('svc.clog.target')}</option>
          <option value="proxy">{t('svc.clog.proxy')}</option>
        </select>
        <label className="muted" htmlFor="svc-clog-tail">{t('svc.clog.tail')}</label>
        <select id="svc-clog-tail" className="dash-input" style={{ minWidth: 0 }} aria-label={t('svc.clog.tail')} value={tail} onChange={(e) => setTail(Number(e.target.value))}>
          {TAILS.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
        <label>
          <input type="checkbox" aria-label={t('svc.clog.follow')} checked={follow} onChange={(e) => setFollow(e.target.checked)} /> {t('svc.clog.follow')}
        </label>
        <button type="button" className="btn btn-sm" onClick={() => setTick((k) => k + 1)}>{t('svc.clog.refresh')}</button>
        <span className="muted">{t('svc.clog.count', { n: rows.length })}</span>
      </div>
      <ErrorBanner error={state.error} />
      {state.loaded && !state.error && rows.length === 0 && <EmptyState title={t('svc.clog.empty')} />}
      {rows.length > 0 && (
        <div ref={scrollRef} className="dash-grid dash-scroll mono" data-testid="svc-clog-lines" style={{ maxHeight: 480, overflowX: 'hidden' }}>
          <div style={{ height: virt.getTotalSize(), position: 'relative' }}>
            {virt.getVirtualItems().map((v) => {
              const row = rows[v.index];
              return (
                <div
                  key={`${v.index}:${row.ts}`}
                  className="clog-row"
                  data-stream={text(row.stream)}
                  style={{ position: 'absolute', top: 0, left: 0, right: 0, height: v.size, transform: `translateY(${v.start}px)`, display: 'flex', gap: 8, padding: '0 8px', alignItems: 'center' }}
                >
                  <span className="muted" style={{ flex: '0 0 auto' }}>{fmtTime(row.ts)}</span>
                  {Number.isInteger(row.replica) && <span className="badge clog-replica" style={{ flex: '0 0 auto' }}>#{row.replica}</span>}
                  <span title={text(row.line)} style={{ flex: '1 1 0', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'pre' }}>{text(row.line)}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function injectableMessages(plan, channel) {
  const out = [];
  const prefix = `${channel}${WS_SEP}`;
  for (const p of plan?.protocols || []) {
    for (const op of p.operations || []) {
      const dir = op.direction ?? op.match?.direction;
      if (dir === 'server' && typeof op.key === 'string' && op.key.startsWith(prefix)) out.push({ key: op.key, name: op.key.slice(prefix.length) });
    }
  }
  return out;
}

function InjectPanel({ runId, serviceId, conn, onClose, onResult }) {
  useLang();
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState('');
  const [payload, setPayload] = useState('');
  const [busy, setBusy] = useState(false);
  const channel = text(conn.operationKey === undefined ? conn.request?.path : conn.operationKey);
  const connectionId = conn.connectionId ?? conn._id;
  useEffect(() => {
    let alive = true;
    getJSON(`/runs/${enc(runId)}/services/${enc(serviceId)}/plan`)
      .then((p) => alive && setPlan(p))
      .catch((e) => alive && setError(e));
    return () => { alive = false; };
  }, [runId, serviceId]);
  const options = useMemo(() => injectableMessages(plan, channel), [plan, channel]);
  useEffect(() => {
    if (!message && options.length) setMessage(options[0].key);
  }, [options, message]);

  let parsed;
  let payloadError = false;
  if (payload.trim()) {
    try {
      parsed = JSON.parse(payload);
    } catch {
      payloadError = true;
    }
  }
  const send = async () => {
    setBusy(true);
    try {
      const body = { message };
      if (parsed !== undefined) body.payload = parsed;
      const r = await postJSON(`/runs/${enc(runId)}/services/${enc(serviceId)}/ws/${enc(connectionId)}/inject`, body);
      onResult({ ok: true, text: t('svc.inject.ok', { id: text(r?.eventId) }) });
      onClose();
    } catch (e) {
      onResult({ ok: false, text: t('svc.inject.fail', { reason: `${e?.code ? `${e.code}: ` : ''}${e?.message || ''}` }) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="dash-sec" data-testid="svc-inject" style={{ gridColumn: '1 / -1' }}>
      <h3>{t('svc.inject.title', { id: text(connectionId), channel })}</h3>
      <ErrorBanner error={error} />
      {plan && options.length === 0 && <p className="muted">{t('svc.inject.none')}</p>}
      <div className="toolbar">
        <label className="muted" htmlFor="svc-inject-message">{t('svc.inject.message')}</label>
        <select id="svc-inject-message" className="dash-input" aria-label={t('svc.inject.message')} value={message} disabled={options.length === 0} onChange={(e) => setMessage(e.target.value)}>
          {options.map((o) => <option key={o.key} value={o.key}>{o.name}</option>)}
        </select>
      </div>
      <label className="muted" htmlFor="svc-inject-payload">{t('svc.inject.payload')}</label>
      <textarea
        id="svc-inject-payload"
        className="dash-input mono"
        aria-label={t('svc.inject.payload')}
        rows={4}
        style={{ width: '100%', boxSizing: 'border-box' }}
        value={payload}
        onChange={(e) => setPayload(e.target.value)}
      />
      {payloadError && <p className="muted" role="alert" style={{ color: 'var(--danger, #c0392b)' }}>{t('svc.inject.payloadInvalid')}</p>}
      <div className="toolbar">
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || !message || payloadError} onClick={send}>{t('svc.inject.send')}</button>
        <button type="button" className="btn btn-sm" onClick={onClose}>{t('svc.inject.cancel')}</button>
      </div>
    </div>
  );
}

function OpenConnections({ runId, serviceId, refreshKey, canControl = true }) {
  useLang();
  const [state, setState] = useState({ items: [], error: null, loaded: false });
  const [injecting, setInjecting] = useState(null);
  const [toast, setToast] = useState(null);
  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    let alive = true;
    getJSON(`/runs/${enc(runId)}/events`, { serviceId, phase: 'open', limit: 200 })
      .then((r) => alive && setState({ items: (r?.items || []).filter((e) => e.kind === 'ws-connection' || e.kind === 'tcp'), error: null, loaded: true }))
      .catch((error) => alive && setState((s) => ({ ...s, error, loaded: true })));
    return () => { alive = false; };
  }, [runId, serviceId, refreshKey]);
  const rows = state.items;
  return (
    <div className="dash-sec" style={{ gridColumn: '1 / -1' }}>
      <h2>{t('svc.conn')} ({rows.length})</h2>
      <ErrorBanner error={state.error} />
      {state.loaded && !state.error && rows.length === 0 && <EmptyState title={t('svc.conn.empty')} />}
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="table open-connections">
            <thead>
              <tr>
                <th>{t('svc.conn.kind')}</th><th>{t('svc.conn.peer')}</th><th>{t('svc.conn.target')}</th>
                <th>{t('svc.conn.opened')}</th><th>{t('svc.conn.traffic')}</th>{canControl && <th>{t('svc.conn.actions')}</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((e, i) => (
                <tr key={text(e._id ?? e.id ?? i)}>
                  <td>{e.kind === 'tcp' ? 'tcp' : 'ws'}</td>
                  <td>{peerText(e)}</td>
                  <td className="mono">{text(e.request?.path ?? e.operationKey ?? e.tcp?.port)}</td>
                  <td>{fmtTime(e.ts)}</td>
                  <td className="num">
                    {e.kind === 'tcp'
                      ? `${e.tcp?.bytesIn ?? 0} B ↓ / ${e.tcp?.bytesOut ?? 0} B ↑`
                      : `${e.ws?.messagesIn ?? 0} ↓ / ${e.ws?.messagesOut ?? 0} ↑`}
                  </td>
                  {canControl && (
                    <td>
                      {e.kind === 'ws-connection' && (
                        <button type="button" className="btn btn-sm" data-action="inject" onClick={() => setInjecting(e)}>{t('svc.inject')}</button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {injecting && (
        <InjectPanel runId={runId} serviceId={serviceId} conn={injecting} onClose={() => setInjecting(null)} onResult={setToast} />
      )}
      {toast && (
        <div
          className="toast"
          data-testid="svc-toast"
          data-ok={toast.ok ? 'true' : 'false'}
          role={toast.ok ? 'status' : 'alert'}
          style={{ position: 'fixed', right: 16, bottom: 16, maxWidth: 'min(480px, calc(100vw - 32px))', zIndex: 50, padding: '10px 14px', background: 'var(--surface)', color: 'var(--fg)', border: `1px solid ${toast.ok ? 'var(--line)' : 'var(--danger, #c0392b)'}`, borderRadius: 'var(--radius)', boxShadow: '0 2px 8px rgba(0,0,0,.25)', overflowWrap: 'anywhere' }}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
}

function Overview({ svc, runId, connKey, canControl, egress = [], cfgServes = [] }) {
  useLang();
  const md = svc.metadata || {};
  const src = md.sources || {};
  const image = svc.image || {};
  const restarts = svc.restarts ?? svc.docker?.restarts ?? svc.proxy?.restarts ?? 0;
  const replicas = replicaRows(svc);
  const ready = replicas.filter((r) => r.state === 'healthy').length;
  return (
    <div className="dash-cols">
      <div className="dash-sec">
        <h2>{t('svc.container')}</h2>
        <KeyValue
          items={[
            [t('svc.imageRef'), <span className="mono">{text(image.ref)}</span>],
            [t('svc.imageId'), <span className="mono">{text(image.id || md.imageId)}</span>],
            [t('svc.status'), <Pill value={svc.status || 'unknown'}>{svc.status || 'unknown'}</Pill>],
            [t('svc.restarts'), text(restarts)],
            [t('svc.planRevision'), text(svc.planRevision ?? svc.plan?.revision)],
          ]}
        />
        {egress.length > 0 && (
          <p className="svc-egress" data-testid="svc-egress" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', minWidth: 0, overflowWrap: 'anywhere' }}>
            <span className="badge badge-warn dash-egress-badge" title={t('svc.egress.hosts')}>{t('svc.egress')}</span>
            {egress.map((h) => <span key={h} className="badge mono svc-egress-host">{h}</span>)}
          </p>
        )}
        {replicas.length > 1 && (
          <div className="svc-replicas" data-testid="svc-replicas">
            <h3>
              {t('svc.replicas.title')}{' '}
              <span className={`badge${ready < replicas.length ? ' badge-warn' : ''}`}>{t('svc.replicas', { ready, n: replicas.length })}</span>
            </h3>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>{t('svc.replica')}</th><th>{t('svc.replica.container')}</th><th>{t('svc.replica.ip')}</th>
                    <th>{t('svc.replica.state')}</th><th>{t('svc.replica.restarts')}</th>
                  </tr>
                </thead>
                <tbody>
                  {replicas.map((r) => (
                    <tr key={r.replica} data-replica={r.replica} data-state={r.state}>
                      <td>#{r.replica}</td>
                      {/* Short id like `docker ps` so the IP/state/restart columns stay visible; full id on hover. */}
                      <td className="mono" title={r.containerId || ''}>{String(r.containerId || '').slice(0, 12)}</td>
                      <td className="mono">{r.ip}</td>
                      <td><Pill value={r.state}>{r.state}</Pill></td>
                      <td className="num">{r.restarts}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
      <div className="dash-sec">
        <h2>
          {t('svc.metadata')} {md.unverified && <span className="badge badge-warn">{t('svc.unverified')}</span>}
        </h2>
        {svc.metadata ? (
          <KeyValue
            items={[
              [t('svc.serverName'), <>{text(md.serverName)} <SourceBadge source={src.serverName} /></>],
              [t('svc.releaseVersion'), <>{text(md.releaseVersion)} <SourceBadge source={src.releaseVersion} /></>],
              [t('svc.protocols'), <>{(md.protocols || []).map((p) => (typeof p === 'string' ? p : `${p.name || p.protocol}@${p.version ?? p.supportedVersion ?? '?'}`)).join(', ') || '—'} <SourceBadge source={src.protocols} /></>],
              [t('svc.metaEndpoint'), <>{md.metaEndpoint ? <span className="mono">{typeof md.metaEndpoint === 'string' ? md.metaEndpoint : JSON.stringify(md.metaEndpoint)}</span> : '—'} {md.metaEndpoint && <SourceBadge source={src.metaEndpoint || 'endpoint'} />}</>],
            ]}
          />
        ) : <EmptyState />}
      </div>
      <RuntimeCheck svc={svc} />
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
                    <td>
                      {text(s.name || s.protocol)}
                      {tlsModeOf(s, cfgServes) && <> <span className="badge svc-tls-badge" title={t('svc.tls.title', { mode: tlsModeOf(s, cfgServes) })}>{t('svc.tls')} {tlsModeOf(s, cfgServes)}</span></>}
                    </td>
                    <td className="mono">{text(s.supportedVersion)}{s.floorOf ? ` (floor of ${text(s.floorOf)})` : ''}</td>
                    <td className="mono">{text(s.targetVersion)}{s.targetSpecified === false ? ' *' : ''}</td>
                    <td><span className="badge">{s.supportedResolvedBy ? text(s.supportedResolvedBy) : t('svc.basis.none')}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <OpenConnections runId={runId} serviceId={svc.serviceId} refreshKey={connKey} canControl={canControl} />
    </div>
  );
}

/**
 * Service page of a run (#/runs/:runId/services/:serviceId).
 * `embedded` (container topology dialog): no "← 대시보드" back link (the dialog has its own back button); when
 * `onOpenLogs` is given the "로그" button calls it instead of navigating to the logs page.
 */
export default function ServicePage({ runId, serviceId, me, embedded = false, onOpenLogs }) {
  useLang();
  const [tab, setTab] = useState('overview');
  const [svc, setSvc] = useState(null);
  const [coverage, setCoverage] = useState([]);
  const [error, setError] = useState(null);
  const [planKey, setPlanKey] = useState(0);
  const [connKey, setConnKey] = useState(0);
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(false);
  const [owner, setOwner] = useState(null);
  const [runInfo, setRunInfo] = useState({ egress: [], cfgServes: [] });
  // Same rule as the server (auth.canControlRun): admins and the run owner; local mode has no `me` limits.
  const canControl = !me || me.role === 'admin' || (owner?.id !== undefined && owner.id === me.id);

  const loadRun = useCallback(async () => {
    try {
      const run = await getJSON(`/runs/${enc(runId)}`);
      setSvc((run?.services || []).find((s) => s.serviceId === serviceId) || null);
      setOwner(run?.owner ?? null);
      const cfg = (Array.isArray(run?.config?.services) ? run.config.services : []).find((c) => c?.id === serviceId);
      setRunInfo({
        egress: (Array.isArray(run?.externalEgress) ? run.externalEgress : [])
          .filter((e) => e?.serviceId === serviceId)
          .flatMap((e) => (Array.isArray(e.hosts) ? e.hosts : []).filter((h) => typeof h === 'string')),
        cfgServes: Array.isArray(cfg?.serves) ? cfg.serves : [],
      });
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
    const timers = new Set();
    const debounce = (fn) => {
      let timer = null;
      return () => {
        clearTimeout(timer);
        timers.delete(timer);
        timer = setTimeout(fn, 500);
        timers.add(timer);
      };
    };
    const debounceConn = debounce(() => setConnKey((k) => k + 1));
    const close = openStream(runId, {
      'service.status': debounce(loadRun),
      'plan.updated': debounce(() => { loadRun(); loadCoverage(); setPlanKey((k) => k + 1); }),
      alert: debounce(loadRun),
      'metrics.tick': debounce(loadCoverage),
      'event.sample': (sample) => {
        if (sample?.serviceId && sample.serviceId !== serviceId) return;
        debounceConn();
      },
    });
    return () => {
      close();
      for (const timer of timers) clearTimeout(timer);
    };
  }, [runId, serviceId, loadRun, loadCoverage]);

  // The plan tells the direction of WebSocket messages and the protocol names for the coverage table.
  useEffect(() => {
    if (tab !== 'coverage') return undefined;
    let alive = true;
    getJSON(`/runs/${enc(runId)}/services/${enc(serviceId)}/plan`)
      .then((p) => alive && setPlan(p))
      .catch(() => {});
    return () => { alive = false; };
  }, [runId, serviceId, tab, planKey]);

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
    { id: 'logs', label: t('svc.tab.logs') },
    { id: 'conformance', label: t('svc.tab.conformance') },
    { id: 'plan', label: t('svc.tab.plan') },
  ];

  return (
    <section className={`page${embedded ? ' svc-embedded' : ''}`} data-embedded={embedded ? 'true' : undefined}>
      <div className="toolbar">
        {!embedded && <a className="dash-link" href={`#/runs/${enc(runId)}`}>{t('svc.back')}</a>}
        <h1 className="page-title">{serviceId}</h1>
        {svc && <Pill value={svc.status || 'unknown'}>{svc.status || 'unknown'}</Pill>}
        {svc?.virtual && <span className="badge badge-virtual">virtual</span>}
        {replicaRows(svc).length > 1 && (
          <span className={`badge${replicaRows(svc).some((r) => r.state !== 'healthy') ? ' badge-warn' : ''}`} data-testid="svc-replicas-badge">
            {t('svc.replicas', { ready: replicaRows(svc).filter((r) => r.state === 'healthy').length, n: replicaRows(svc).length })}
          </span>
        )}
        {runInfo.egress.length > 0 && <span className="badge badge-warn dash-egress-badge" title={runInfo.egress.join(', ')}>{t('svc.egress')}</span>}
        <span className="spacer" />
        <a className="btn btn-sm" href={`#/runs/${enc(runId)}/services/${enc(serviceId)}/plan`}>{t('svc.planGap')}</a>
        {embedded && onOpenLogs
          ? <button type="button" className="btn btn-sm" data-action="svc-open-logs" onClick={onOpenLogs}>{t('svc.logs')}</button>
          : <a className="btn btn-sm" href={`#/runs/${enc(runId)}/logs?service=${enc(serviceId)}`}>{t('svc.logs')}</a>}
        {canControl && <button type="button" className="btn btn-sm" disabled={busy} onClick={restart}>{t('svc.restart')}</button>}
      </div>
      <ErrorBanner error={error} onRetry={() => { loadRun(); loadCoverage(); }} />
      <Tabs tabs={tabs} active={tab} onChange={setTab} />
      <div style={{ paddingTop: 12 }}>
        {tab === 'overview' && (svc ? <Overview svc={svc} runId={runId} connKey={connKey} canControl={canControl} egress={runInfo.egress} cfgServes={runInfo.cfgServes} /> : !error && <EmptyState title={t('common.loading')} />)}
        {tab === 'coverage' && <CoverageTable items={coverage} plan={plan} />}
        {tab === 'sent' && <SentRequests runId={runId} serviceId={serviceId} />}
        {tab === 'logs' && <ContainerLogs runId={runId} serviceId={serviceId} />}
        {tab === 'conformance' && <ConformanceTab runId={runId} serviceId={serviceId} canControl={canControl} />}
        {tab === 'plan' && <PlanTab runId={runId} serviceId={serviceId} refreshKey={planKey} />}
      </div>
    </section>
  );
}
