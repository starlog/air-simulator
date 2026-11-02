import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { addMessages, t, useLang } from '../i18n.js';
import { getJSON, postJSON, del, openStream } from '../api.js';
import { Pill, EmptyState, ErrorBanner, Tabs, Toolbar } from '../components/ui.jsx';
import { RunConfigHelp } from '../components/RunConfigHelp.jsx';
import './runs.css';

export const messages = {
  ko: {
    'runs.col.name': '이름', 'runs.col.status': '상태', 'runs.col.started': '시작', 'runs.col.stopped': '종료',
    'runs.col.services': '서비스', 'runs.col.targets': '대상 프로토콜 버전', 'runs.col.events': '이벤트',
    'runs.col.errorRate': '오류율', 'runs.col.cleanup': '정리 결과', 'runs.col.actions': '작업',
    'runs.open': '열기', 'runs.stop': '중지', 'runs.delete': '삭제', 'runs.rerun': '다시 실행', 'runs.confirmDelete': '삭제할까요?',
    'runs.yes': '예', 'runs.no': '아니오', 'runs.refresh': '새로고침',
    'runs.new': '새 실행', 'runs.validate': '검증', 'runs.preview': '계획 미리보기', 'runs.start': '시작', 'runs.clear': '지우기', 'runs.load': '설정 불러오기', 'runs.loaded': '{id}의 설정을 불러왔습니다. 주석과 기본값과 같은 항목은 빠져 있습니다.', 'runs.revert': '이전 내용으로 되돌리기', 'runs.loadedMasked': '가려진 값이 있습니다(비밀값 ****, 파일 내용). 실제 값으로 바꾼 뒤 시작하세요.', 'runs.help': '작성 방법',
    'runs.valid': '구성이 유효합니다.', 'runs.invalid': '구성에 오류가 있습니다.',
    'runs.warnings': '경고', 'runs.noWarnings': '경고 없음', 'runs.plan': '계획',
    'runs.op.key': '오퍼레이션', 'runs.op.class': '분류', 'runs.op.decision': '결정', 'runs.op.by': '결정 근거',
    'runs.busy': '처리 중…', 'runs.editorLabel': 'YAML 구성',
    'runs.hint': '상대 파일 참조(compatFile, files.from, 로컬 extends)는 서버에서 거부됩니다.',
    'runs.mine': '내 Run', 'runs.all': '전체', 'runs.col.owner': '소유자', 'runs.col.expires': '만료',
    'runs.expired': '만료됨', 'runs.forbidden': '이 Run을 제어할 권한이 없습니다.',
  },
  en: {
    'runs.col.name': 'Name', 'runs.col.status': 'Status', 'runs.col.started': 'Started', 'runs.col.stopped': 'Stopped',
    'runs.col.services': 'Services', 'runs.col.targets': 'Target protocol versions', 'runs.col.events': 'Events',
    'runs.col.errorRate': 'Error rate', 'runs.col.cleanup': 'Cleanup', 'runs.col.actions': 'Actions',
    'runs.open': 'Open', 'runs.stop': 'Stop', 'runs.delete': 'Delete', 'runs.rerun': 'Run again', 'runs.confirmDelete': 'Delete?',
    'runs.yes': 'Yes', 'runs.no': 'No', 'runs.refresh': 'Refresh',
    'runs.new': 'New Run', 'runs.validate': 'Validate', 'runs.preview': 'Preview plan', 'runs.start': 'Start', 'runs.clear': 'Clear', 'runs.load': 'Load config', 'runs.loaded': 'Loaded the config of {id}. Comments and values equal to the defaults are left out.', 'runs.revert': 'Back to the previous text', 'runs.loadedMasked': 'Some values are hidden (secrets as ****, file contents). Replace them before you start.', 'runs.help': 'How to write this',
    'runs.valid': 'The configuration is valid.', 'runs.invalid': 'The configuration has errors.',
    'runs.warnings': 'Warnings', 'runs.noWarnings': 'No warnings', 'runs.plan': 'Plan',
    'runs.op.key': 'Operation', 'runs.op.class': 'Classification', 'runs.op.decision': 'Decision', 'runs.op.by': 'Decided by',
    'runs.busy': 'Working…', 'runs.editorLabel': 'YAML configuration',
    'runs.hint': 'Relative file references (compatFile, files.from, local extends) are rejected by the server.',
    'runs.mine': 'My runs', 'runs.all': 'All', 'runs.col.owner': 'Owner', 'runs.col.expires': 'Expires',
    'runs.expired': 'Expired', 'runs.forbidden': 'You are not allowed to control this run.',
  },
};
addMessages(messages);

const EXAMPLE_YAML = `# Golden example (examples/golden-store/sim-rest.yaml) with compat inlined.
# Build images first: npm run build:proxy && bash examples/golden-store/fixtures/build.sh
apiVersion: airsim/v1
name: store-v2-rest
protocols:
  - ref: Online Store API
    version: 2.0.0
compat:
  - serverName: store-api
    releaseRange: ">=3.2.0 <3.6.0"
    protocol: Online Store API
    protocolVersion: 1.1.0
  - serverName: store-api
    releaseRange: ">=3.6.0-0"
    protocol: Online Store API
    protocolVersion: 2.0.0
conformance:
  fixtures:
    - operation: "POST /orders/*"
      request:
        path: /orders
        headers:
          Idempotency-Key: golden-0001
        body:
          items:
            - productId: p-1001
              quantity: 1
  auth:
    headers:
      Authorization: "Bearer test-token"
services:
  - id: store-api
    image: aircode/store-api:3.4.1
    serves:
      - protocol: Online Store API
        port: 8080
        systemPaths: [/health]
    healthcheck:
      http: { port: 8080, path: /health }
    dependsOn:
      - { service: store-db, condition: healthy }
    env:
      DB_URL: mongodb://store-db:27017/store
    simulation:
      stubs:
        - operation: "POST /orders/{orderId}/payments"
          respond:
            status: 201
            body:
              status: succeeded
  - id: store-db
    image: mongo:7
    serves:
      - protocol: tcp
        port: 27017
    healthcheck:
      tcp: { port: 27017 }
    metadataOverride: true
    metadata:
      serverName: mongo
      releaseVersion: 7.0.0
  - id: store-web
    image: aircode/store-web:5.0.0-rc.2
    serves:
      - protocol: http
        port: 3000
    expose:
      - port: 3000
    consumes: [store-api]
`;

function fmtTime(v) {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
}

const GRID = 'minmax(140px, 2fr) 90px minmax(120px, 1.2fr) 110px 150px 150px 70px 210px 70px 80px 110px 310px';
const GRID_STYLE = { gridTemplateColumns: GRID, minWidth: 1580 };
const FILTER_KEY = 'airsim.runs.owner';

function loadFilter() {
  try {
    const v = window.localStorage.getItem(FILTER_KEY);
    return v === 'all' || v === 'me' ? v : null;
  } catch { return null; }
}
function saveFilter(v) {
  try { window.localStorage.setItem(FILTER_KEY, v); } catch { /* ignore */ }
}

function fmtRelative(v, now = Date.now()) {
  if (!v) return '—';
  const ms = new Date(v).getTime() - now;
  if (Number.isNaN(ms)) return String(v);
  if (ms <= 0) return t('runs.expired');
  const m = Math.round(ms / 60000);
  if (m < 60) return `${Math.max(m, 1)}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

function runId(r) { return r.id ?? r.runId ?? r._id; }

/** Target protocol versions of a run, one entry per protocol (a cell shows one per line). */
function targetsOf(r) {
  const v = r.targetVersions ?? r.targets ?? r.targetProtocolVersions ?? r.protocolVersion ?? r.targetVersion;
  if (!v) return ['—'];
  if (Array.isArray(v)) return v.length ? v.map(String) : ['—'];
  if (typeof v === 'object') return Object.entries(v).map(([k, x]) => `${k}@${x}`);
  return [String(v)];
}

/** Rows are absolutely positioned by the virtualizer: the height must account for every protocol line. */
const ROW_MIN_H = 44;
const ROW_PAD_H = 14;
const TARGET_LINE_H = 19;
function rowHeight(r) {
  return Math.max(ROW_MIN_H, ROW_PAD_H + targetsOf(r).length * TARGET_LINE_H);
}

function servicesCount(r) {
  const s = r.services;
  if (Array.isArray(s)) return s.length;
  if (s && typeof s === 'object') return Object.keys(s).length;
  return r.servicesCount ?? r.serviceCount ?? (typeof s === 'number' ? s : '—');
}

function errorRate(r) {
  const v = r.errorRate ?? r.stats?.errorRate;
  if (v === undefined || v === null) return '—';
  return `${(Number(v) * (Number(v) <= 1 ? 100 : 1)).toFixed(1)}%`;
}

function cleanupOf(r) {
  const c = r.cleanup ?? r.cleanupResult;
  if (!c) return '—';
  if (typeof c === 'string') return c;
  return c.status ?? c.result ?? (c.ok === false ? 'failed' : c.ok ? 'ok' : JSON.stringify(c));
}

function RunRow({ run, style, onStop, onDelete, onRerun, busy, canControl }) {
  const [confirm, setConfirm] = useState(false);
  const id = runId(run);
  const status = String(run.status ?? 'unknown');
  const canStop = canControl && ['running', 'starting', 'degraded', 'pending'].includes(status);
  const canDelete = canControl && (status === 'stopped' || status === 'failed');
  const canRerun = canDelete && !run.archived;
  return (
    <div className="runs-row" style={{ ...GRID_STYLE, ...style }}>
      <div className="mono" title={id}>{run.name ?? id}</div>
      <div><Pill value={status}>{status}</Pill></div>
      <div title={run.owner?.email ?? ''} style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{run.owner?.email ?? '—'}</div>
      <div title={fmtTime(run.expiresAt)}>{canStop || !canDelete ? fmtRelative(run.expiresAt) : '—'}</div>
      <div>{fmtTime(run.startedAt)}</div>
      <div>{fmtTime(run.stoppedAt)}</div>
      <div>{servicesCount(run)}</div>
      <div className="mono cell-targets">
        {targetsOf(run).map((x) => <div key={x} title={x}>{x}</div>)}
      </div>
      <div>{run.eventsCount ?? run.eventCount ?? run.events ?? run.stats?.events ?? '—'}</div>
      <div>{errorRate(run)}</div>
      <div>{cleanupOf(run)}</div>
      <div className="cell-actions">
        <a className="btn btn-sm" href={`#/runs/${encodeURIComponent(id)}`}>{t('runs.open')}</a>
        {canStop && (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onStop(id)}>{t('runs.stop')}</button>
        )}
        {!confirm && <a className="btn btn-sm" href={`#/runs?from=${encodeURIComponent(id)}`}>{t('runs.load')}</a>}
        {canRerun && !confirm && (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onRerun(id)}>{t('runs.rerun')}</button>
        )}
        {canDelete && !confirm && (
          <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => setConfirm(true)}>{t('runs.delete')}</button>
        )}
        {canDelete && confirm && (
          <>
            <span>{t('runs.confirmDelete')}</span>
            <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => { setConfirm(false); onDelete(id); }}>{t('runs.yes')}</button>
            <button type="button" className="btn btn-sm" onClick={() => setConfirm(false)}>{t('runs.no')}</button>
          </>
        )}
      </div>
    </div>
  );
}

function RunList() {
  useLang();
  const [runs, setRuns] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [me, setMe] = useState(null);
  const [filter, setFilter] = useState(() => loadFilter() ?? 'me');
  const scrollRef = useRef(null);
  const filterRef = useRef(filter);
  filterRef.current = filter;

  useEffect(() => {
    let alive = true;
    getJSON('/me').then((d) => {
      if (!alive) return;
      setMe(d?.user ?? null);
      if (loadFilter() === null && d?.server?.authMode !== 'google') setFilter('all');
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const load = useCallback(async () => {
    try {
      const data = await getJSON('/runs', { owner: filterRef.current });
      setRuns(Array.isArray(data) ? data : data?.runs ?? data?.items ?? []);
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, []);

  useEffect(() => {
    load();
    return openStream('*', {
      'run.status': (data) => {
        const id = data?.runId ?? data?.id;
        const status = data?.status ?? data?.to;
        if (!id) { load(); return; }
        setRuns((cur) => {
          if (!cur || !cur.some((r) => runId(r) === id)) { load(); return cur; }
          return cur.map((r) => (runId(r) === id ? { ...r, status: status ?? r.status } : r));
        });
        if (data?.stoppedAt || status === 'stopped' || status === 'failed') load();
      },
    });
  }, [load]);

  useEffect(() => { load(); }, [filter, load]);

  const chooseFilter = (v) => { saveFilter(v); setFilter(v); };
  const canControl = (r) => !me || me.role === 'admin' || r.owner?.id === me.id;

  const act = async (fn) => {
    setBusy(true);
    try { await fn(); setError(null); } catch (e) { setError(e); }
    setBusy(false);
    load();
  };
  const onStop = (id) => act(() => postJSON(`/runs/${encodeURIComponent(id)}/stop`, {}));
  const onDelete = (id) => act(() => del(`/runs/${encodeURIComponent(id)}`));
  const onRerun = (id) => act(async () => {
    const res = await postJSON(`/runs/${encodeURIComponent(id)}/rerun`, {});
    if (res?.runId) window.location.hash = `#/runs/${encodeURIComponent(res.runId)}`;
  });

  const rows = runs ?? [];
  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (rows[i] ? rowHeight(rows[i]) : ROW_MIN_H),
    overscan: 8,
  });
  // Heights depend on the rows: recompute the offsets when the list changes.
  useEffect(() => { virt.measure(); }, [runs, virt]);

  return (
    <div>
      <Toolbar>
        <div role="group" style={{ display: 'inline-flex', gap: 4 }}>
          <button type="button" className={`btn btn-sm${filter === 'me' ? ' btn-primary' : ''}`} aria-pressed={filter === 'me'} onClick={() => chooseFilter('me')}>{t('runs.mine')}</button>
          <button type="button" className={`btn btn-sm${filter === 'all' ? ' btn-primary' : ''}`} aria-pressed={filter === 'all'} onClick={() => chooseFilter('all')}>{t('runs.all')}</button>
        </div>
        <span className="spacer" />
        <button type="button" className="btn btn-sm" onClick={load}>{t('runs.refresh')}</button>
      </Toolbar>
      <ErrorBanner error={error?.status === 403 ? { ...error, message: t('runs.forbidden') } : error} onRetry={load} />
      {runs && rows.length === 0 && <EmptyState />}
      {rows.length > 0 && (
        <div className="runs-scroll" ref={scrollRef}>
          <div className="runs-grid-head" role="row" style={GRID_STYLE}>
            <div>{t('runs.col.name')}</div><div>{t('runs.col.status')}</div>
            <div>{t('runs.col.owner')}</div><div>{t('runs.col.expires')}</div>
            <div>{t('runs.col.started')}</div><div>{t('runs.col.stopped')}</div>
            <div>{t('runs.col.services')}</div><div>{t('runs.col.targets')}</div>
            <div>{t('runs.col.events')}</div><div>{t('runs.col.errorRate')}</div>
            <div>{t('runs.col.cleanup')}</div><div>{t('runs.col.actions')}</div>
          </div>
          <div className="runs-inner" style={{ height: virt.getTotalSize(), minWidth: 1500 }}>
            {virt.getVirtualItems().map((v) => (
              <RunRow
                key={runId(rows[v.index]) ?? v.index}
                run={rows[v.index]}
                busy={busy}
                canControl={canControl(rows[v.index])}
                onStop={onStop}
                onDelete={onDelete}
                onRerun={onRerun}
                style={{ height: v.size, transform: `translateY(${v.start}px)` }}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function normalizePlan(plan) {
  const root = plan?.plan ?? plan ?? {};
  let services = root.services ?? [];
  if (!Array.isArray(services)) {
    services = Object.entries(services).map(([name, v]) => ({ name, ...(v || {}) }));
  }
  const warnings = [...(plan?.warnings ?? []), ...(root !== plan ? root.warnings ?? [] : [])];
  return { services, warnings };
}

function opsOf(svc) {
  const ops = svc.operations ?? svc.ops ?? [];
  if (Array.isArray(ops)) return ops;
  return Object.entries(ops).map(([key, v]) => ({ key, ...(v || {}) }));
}

function PlanView({ plan }) {
  const { services, warnings } = normalizePlan(plan);
  const warnText = (w) => (typeof w === 'string' ? w : w.message || JSON.stringify(w));
  return (
    <div>
      <h2>{t('runs.plan')}</h2>
      {warnings.length > 0 ? (
        <>
          <strong>{t('runs.warnings')}</strong>
          <ul className="warn-list">{warnings.map((w, i) => <li key={i}>{warnText(w)}</li>)}</ul>
        </>
      ) : <div className="muted">{t('runs.noWarnings')}</div>}
      {services.map((svc, i) => {
        const ops = opsOf(svc);
        const swarn = svc.warnings ?? [];
        return (
          <div className="plan-svc" key={svc.name ?? i}>
            <h3>{svc.name ?? svc.id}{svc.mode ? ` · ${svc.mode}` : ''}</h3>
            {swarn.length > 0 && <ul className="warn-list">{swarn.map((w, j) => <li key={j}>{warnText(w)}</li>)}</ul>}
            {ops.length > 0 && (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>{t('runs.op.key')}</th><th>{t('runs.op.class')}</th>
                      <th>{t('runs.op.decision')}</th><th>{t('runs.op.by')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ops.map((op, j) => (
                      <tr key={`${op.key}-${j}`}>
                        <td className="mono">{op.key ?? op.operation}</td>
                        <td><Pill value={op.classification ?? 'unknown'}>{op.classification ?? 'unknown'}</Pill></td>
                        <td><Pill value={op.decision ?? 'unknown'}>{op.decision ?? '—'}</Pill></td>
                        <td>{op.decidedBy ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function NewRun({ loadFrom }) {
  useLang();
  const [yaml, setYaml] = useState(EXAMPLE_YAML);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [valid, setValid] = useState(null);
  const [plan, setPlan] = useState(null);
  const gutterRef = useRef(null);
  const editorRef = useRef(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const closeHelp = useCallback(() => setHelpOpen(false), []);
  const [loaded, setLoaded] = useState(null); // { id, masked, previous }
  const currentText = useRef(yaml);
  currentText.current = yaml;

  // A run asked for from the list or the dashboard: its config replaces the text, which stays one click away.
  useEffect(() => {
    if (!loadFrom) return undefined;
    let alive = true;
    setBusy('load');
    setError(null);
    getJSON(`/runs/${encodeURIComponent(loadFrom.id)}/config-yaml`)
      .then((res) => {
        if (!alive) return;
        setLoaded({ id: loadFrom.id, masked: res.masked === true, previous: currentText.current });
        setYaml(res.yaml);
        setValid(null);
        setPlan(null);
        if (editorRef.current) editorRef.current.scrollTop = 0;
        if (gutterRef.current) gutterRef.current.scrollTop = 0;
      })
      .catch((e) => { if (alive) setError(e); })
      .finally(() => { if (alive) setBusy(null); });
    return () => { alive = false; };
  }, [loadFrom]);

  const lineNumbers = useMemo(() => {
    const n = yaml.split('\n').length;
    return Array.from({ length: n }, (_, i) => i + 1).join('\n');
  }, [yaml]);

  const run = async (kind, fn) => {
    setBusy(kind);
    setError(null);
    try { await fn(); } catch (e) { setError(e); }
    setBusy(null);
  };

  const onValidate = () => run('validate', async () => {
    setPlan(null);
    // The server accepts YAML text in `config` and answers { ok, errors, config }.
    const res = await postJSON('/configs/validate', { config: yaml });
    if (res && res.ok === false) {
      setValid(false);
      setError({ message: t('runs.invalid'), errors: res.errors });
    } else setValid(true);
  });
  const onPreview = () => run('preview', async () => {
    setValid(null);
    setPlan(await postJSON('/plans/preview', { config: yaml }));
  });
  const onStart = () => run('start', async () => {
    const res = await postJSON('/runs', { config: yaml });
    const id = res?.id ?? res?.runId ?? res?.run?.id;
    if (id) window.location.hash = `#/runs/${encodeURIComponent(id)}`;
  });

  const replaceText = (text) => {
    setYaml(text);
    setLoaded(null);
    setValid(null);
    setError(null);
    setPlan(null);
    editorRef.current?.focus();
  };
  const onClear = () => replaceText('');

  const errs = (error?.errors ?? []).map((e) => (typeof e === 'string' ? { message: e } : e));

  return (
    <div className="new-run">
      <div className="new-run-head">
        <button type="button" className="btn btn-sm" data-testid="run-config-help-open" onClick={() => setHelpOpen(true)}>{t('runs.help')}</button>
      </div>
      <div className="muted">{t('runs.hint')}</div>
      <div className="editor" style={{ marginTop: 8 }}>
        <div className="gutter" ref={gutterRef} aria-hidden="true">{lineNumbers}</div>
        <textarea
          ref={editorRef}
          aria-label={t('runs.editorLabel')}
          spellCheck={false}
          value={yaml}
          onChange={(e) => { setYaml(e.target.value); setValid(null); }}
          onScroll={(e) => { if (gutterRef.current) gutterRef.current.scrollTop = e.target.scrollTop; }}
        />
      </div>
      {loaded && (
        <div className="load-note" data-testid="load-note">
          <span>{t('runs.loaded', { id: loaded.id })}</span>
          {loaded.masked && <span className="load-warn" data-testid="load-masked">{t('runs.loadedMasked')}</span>}
          <button type="button" className="btn btn-sm" onClick={() => replaceText(loaded.previous)}>{t('runs.revert')}</button>
        </div>
      )}
      <Toolbar>
        <button type="button" className="btn" disabled={!!busy} onClick={onValidate}>{t('runs.validate')}</button>
        <button type="button" className="btn" disabled={!!busy} onClick={onPreview}>{t('runs.preview')}</button>
        <button type="button" className="btn btn-primary" disabled={!!busy} onClick={onStart}>{t('runs.start')}</button>
        <button type="button" className="btn" disabled={!!busy || !yaml} onClick={onClear}>{t('runs.clear')}</button>
        {busy && <span className="muted">{t('runs.busy')}</span>}
      </Toolbar>
      {valid && <div className="ok-note">{t('runs.valid')}</div>}
      {error && (
        <div className="error-banner" role="alert">
          <div className="grow">
            <div>{error.message || t('common.error')}{error.code ? ` (${error.code})` : ''}</div>
            {errs.length > 0 && (
              <ul>
                {errs.map((e, i) => (
                  <li key={i}>
                    {e.path && <span className="err-path">{Array.isArray(e.path) ? e.path.join('.') : e.path}: </span>}
                    {e.message || JSON.stringify(e)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      {plan && <PlanView plan={plan} />}
      {helpOpen && (
        <RunConfigHelp
          onClose={closeHelp}
          onUseExample={(text) => { setHelpOpen(false); replaceText(text); }}
        />
      )}
    </div>
  );
}

export default function RunsPage() {
  useLang();
  const [tab, setTab] = useState('list');
  const [loadFrom, setLoadFrom] = useState(null);

  // #/runs?from=<runId>: open the New Run tab with the config of that run. The request leaves the address once taken.
  useEffect(() => {
    const take = () => {
      const m = /[?&]from=([^&]+)/.exec(window.location.hash);
      if (!m) return;
      setTab('new');
      setLoadFrom({ id: decodeURIComponent(m[1]) });
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/runs`);
    };
    take();
    window.addEventListener('hashchange', take);
    return () => window.removeEventListener('hashchange', take);
  }, []);
  return (
    <section className="page runs-page">
      <Tabs
        tabs={[{ id: 'list', label: t('runs.title') }, { id: 'new', label: t('runs.new') }]}
        active={tab}
        onChange={setTab}
      />
      {tab === 'list' && <div role="tabpanel" data-tab="list"><RunList /></div>}
      {/* Stays mounted: the text in the editor survives a look at the list. */}
      <div role="tabpanel" data-tab="new" hidden={tab !== 'new'}><NewRun loadFrom={loadFrom} /></div>
    </section>
  );
}
