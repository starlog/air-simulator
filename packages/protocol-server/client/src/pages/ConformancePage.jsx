import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { apiGet, openStream, postJSON } from '../api.js';
import { addMessages, t, useLang } from '../i18n.js';
import { ErrorBanner, JsonView, KeyValue, Pill } from '../components/ui.jsx';

export const messages = {
  ko: {
    'conformance.summary': '요약',
    'conformance.passed': '통과',
    'conformance.failed': '실패',
    'conformance.inconclusive': '판정 불가',
    'conformance.skipped': '건너뜀',
    'conformance.options': '사용한 옵션',
    'conformance.actor': '실행자',
    'conformance.server': '대상 서버',
    'conformance.release': '릴리스 버전',
    'conformance.image': '이미지 ID',
    'conformance.plan': '계획 리비전',
    'conformance.started': '시작 시각',
    'conformance.finished': '종료 시각',
    'conformance.running': '실행 중…',
    'conformance.operation': 'Operation',
    'conformance.status': '상태',
    'conformance.reason': '사유',
    'conformance.details': '위반 상세',
    'conformance.logs': '로그 보기',
    'conformance.back': '← 실행 대시보드',
    'conformance.results': '결과',
    'conformance.reason.status-mismatch': '정의되지 않은 상태 코드',
    'conformance.reason.schema-violation': '스키마 위반',
    'conformance.reason.timeout': '시간 초과',
    'conformance.reason.auth': '인증 실패',
    'conformance.reason.unsafe-skipped': '안전하지 않은 operation이라 건너뜀',
    'conformance.reason.no-fixture': '경로 파라미터 fixture 없음',
    'conformance.reason.non-2xx-defined': '정의된 2xx가 아닌 응답',
    'conformance.reason.error': '요청 오류 (연결 실패 등)',
    'conformance.reason.not-implemented': '구현되지 않음',
    'conformance.compare': '이전 보고서와 비교',
    'conformance.compare.hide': '비교 닫기',
    'conformance.compare.none': '같은 서비스의 이전 보고서가 없습니다',
    'conformance.compare.title': '이전 보고서와의 변화',
    'conformance.compare.previous': '이전 보고서',
    'conformance.compare.delta': '요약 변화',
    'conformance.compare.changes': 'Operation 상태 변화',
    'conformance.compare.nochange': '변화 없음',
    'conformance.compare.added': '새로 추가됨',
    'conformance.compare.removed': '이번 보고서에 없음',
    'conformance.compare.same': '동일',
    'conformance.scenario.title': '시나리오 보고서',
    'conformance.scenario.name': '시나리오',
    'conformance.scenario.status': '전체 상태',
    'conformance.scenario.services': '서비스',
    'conformance.scenario.steps': '단계',
    'conformance.scenario.step': '단계',
    'conformance.scenario.http': 'HTTP',
    'conformance.scenario.captured': '캡처한 값',
    'conformance.scenario.expect': '기대값',
    'conformance.scenario.definition': '시나리오 정의',
    'conformance.scenario.trace': '트레이스 보기',
    'conformance.reason.expectation-failed': '기대값 불일치',
    'conformance.reason.previous-step-failed': '이전 단계 실패로 건너뜀',
    'conformance.load.title': '부하 테스트',
    'conformance.load.settings': '설정',
    'conformance.load.concurrency': '동시성',
    'conformance.load.duration': '기간',
    'conformance.load.iterations': '반복 횟수',
    'conformance.load.requests': '요청 수',
    'conformance.load.errors': '오류',
    'conformance.load.errorRate': '오류율',
    'conformance.load.rps': 'RPS',
    'conformance.load.elapsed': '경과 시간',
    'conformance.load.live': '실시간 진행',
    'conformance.load.stopped': '중지됨',
    'conformance.load.stop': '중지',
    'conformance.load.stopping': '중지 요청 중…',
    'conformance.load.stopRequested': '중지를 요청했습니다. 진행 중인 요청이 끝나면 보고서가 마무리됩니다.',
    'conformance.load.decisions': '판정 분포',
    'conformance.load.steps': '단계별 지연 시간 (ms)',
    'conformance.load.count': '실행 수',
    'conformance.load.noResult': '부하 테스트 결과가 없습니다',
    'conformance.load.noDecisions': '판정 정보가 없습니다',
  },
  en: {
    'conformance.summary': 'Summary',
    'conformance.passed': 'Passed',
    'conformance.failed': 'Failed',
    'conformance.inconclusive': 'Inconclusive',
    'conformance.skipped': 'Skipped',
    'conformance.options': 'Options used',
    'conformance.actor': 'Actor',
    'conformance.server': 'Target server',
    'conformance.release': 'Release version',
    'conformance.image': 'Image ID',
    'conformance.plan': 'Plan revision',
    'conformance.started': 'Started',
    'conformance.finished': 'Finished',
    'conformance.running': 'Running…',
    'conformance.operation': 'Operation',
    'conformance.status': 'Status',
    'conformance.reason': 'Reason',
    'conformance.details': 'Violation details',
    'conformance.logs': 'View logs',
    'conformance.back': '← Run dashboard',
    'conformance.results': 'Results',
    'conformance.reason.status-mismatch': 'Undefined status code',
    'conformance.reason.schema-violation': 'Schema violation',
    'conformance.reason.timeout': 'Timed out',
    'conformance.reason.auth': 'Authentication failed',
    'conformance.reason.unsafe-skipped': 'Skipped: operation is not safe',
    'conformance.reason.no-fixture': 'No fixture for path parameters',
    'conformance.reason.non-2xx-defined': 'Defined response is not 2xx',
    'conformance.reason.error': 'Request error (e.g. connection failed)',
    'conformance.reason.not-implemented': 'Not implemented',
    'conformance.compare': 'Compare with previous report',
    'conformance.compare.hide': 'Close comparison',
    'conformance.compare.none': 'No previous report for the same service',
    'conformance.compare.title': 'Changes since the previous report',
    'conformance.compare.previous': 'Previous report',
    'conformance.compare.delta': 'Summary delta',
    'conformance.compare.changes': 'Operation status changes',
    'conformance.compare.nochange': 'No changes',
    'conformance.compare.added': 'Newly added',
    'conformance.compare.removed': 'Missing from this report',
    'conformance.compare.same': 'Unchanged',
    'conformance.scenario.title': 'Scenario report',
    'conformance.scenario.name': 'Scenario',
    'conformance.scenario.status': 'Overall status',
    'conformance.scenario.services': 'Services',
    'conformance.scenario.steps': 'Steps',
    'conformance.scenario.step': 'Step',
    'conformance.scenario.http': 'HTTP',
    'conformance.scenario.captured': 'Captured values',
    'conformance.scenario.expect': 'Expectations',
    'conformance.scenario.definition': 'Scenario definition',
    'conformance.scenario.trace': 'View trace',
    'conformance.reason.expectation-failed': 'Expectation mismatch',
    'conformance.reason.previous-step-failed': 'Skipped: previous step failed',
    'conformance.load.title': 'Load test',
    'conformance.load.settings': 'Settings',
    'conformance.load.concurrency': 'Concurrency',
    'conformance.load.duration': 'Duration',
    'conformance.load.iterations': 'Iterations',
    'conformance.load.requests': 'Requests',
    'conformance.load.errors': 'Errors',
    'conformance.load.errorRate': 'Error rate',
    'conformance.load.rps': 'RPS',
    'conformance.load.elapsed': 'Elapsed',
    'conformance.load.live': 'Live progress',
    'conformance.load.stopped': 'Stopped',
    'conformance.load.stop': 'Stop',
    'conformance.load.stopping': 'Stopping…',
    'conformance.load.stopRequested': 'Stop requested. The report is finalized when the requests in flight end.',
    'conformance.load.decisions': 'Decisions',
    'conformance.load.steps': 'Latency per step (ms)',
    'conformance.load.count': 'Executions',
    'conformance.load.noResult': 'No load test result',
    'conformance.load.noDecisions': 'No decision data',
  },
};
addMessages(messages);

const STATUSES = ['passed', 'failed', 'inconclusive', 'skipped'];
const CSS = `
.conf-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; margin: 12px 0; }
.conf-card { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); padding: 10px 14px; }
.conf-card .n { font-size: 26px; font-weight: 700; }
.conf-meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; margin-bottom: 16px; }
.conf-meta h2 { font-size: 14px; margin: 0 0 6px; }
.conf-head, .conf-row { display: grid; grid-template-columns: minmax(160px, 2fr) 110px minmax(120px, 2fr) 110px; gap: 10px; padding: 6px 10px; align-items: start; }
.conf-head { color: var(--muted); font-size: 12px; font-weight: 600; border-bottom: 1px solid var(--line); }
.conf-row { border-bottom: 1px solid var(--line); }
.conf-row:hover { background: var(--surface); }
.conf-row .op { font-family: var(--mono); word-break: break-all; }
.conf-scroll { max-height: 70vh; overflow: auto; border: 1px solid var(--line); border-radius: var(--radius); }
.conf-inner { min-width: 560px; }
.conf-details { grid-column: 1 / -1; padding: 6px 0 2px; }
.conf-link { margin-right: 8px; }
.conf-cmp { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); padding: 10px 14px; margin: 12px 0; }
.conf-cmp h3 { font-size: 14px; margin: 8px 0 4px; }
.conf-cmp ul { list-style: none; margin: 0; padding: 0; max-height: 40vh; overflow: auto; }
.conf-cmp li { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 3px 0; border-bottom: 1px solid var(--line); }
.conf-cmp .op { font-family: var(--mono); word-break: break-all; }
.conf-delta { display: flex; flex-wrap: wrap; gap: 12px; }
.conf-delta .d-pos { color: var(--ok, #1a7f37); }
.conf-delta .d-neg { color: var(--danger, #cf222e); }
.sc-step { border: 1px solid var(--line); border-radius: var(--radius); padding: 8px 12px; margin-bottom: 8px; background: var(--surface); }
.sc-step-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.sc-step-head .op { font-family: var(--mono); word-break: break-all; }
.ld-bar { height: 8px; border-radius: 4px; background: var(--line); overflow: hidden; margin: 6px 0 10px; }
.ld-bar > div { height: 100%; background: var(--accent); transition: width 0.3s; }
.ld-live { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); padding: 10px 14px; margin: 12px 0; }
.ld-live-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.ld-scroll { overflow-x: auto; max-width: 100%; border: 1px solid var(--line); border-radius: var(--radius); }
.ld-table { width: 100%; border-collapse: collapse; min-width: 480px; }
.ld-table th, .ld-table td { text-align: right; padding: 5px 10px; border-bottom: 1px solid var(--line); }
.ld-table th:first-child, .ld-table td:first-child, .ld-table th:nth-child(2), .ld-table td:nth-child(2) { text-align: left; }
.ld-table td.op { font-family: var(--mono); word-break: break-all; }
.ld-decisions { display: flex; flex-wrap: wrap; gap: 8px; }
.ld-neg { color: var(--bad); }
.sc-step h4 { font-size: 12px; margin: 8px 0 2px; color: var(--muted); }
`;

const pad = (n) => String(n).padStart(2, '0');
function fmtTime(v) {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function reasonText(reason) {
  if (!reason) return '—';
  const key = `conformance.reason.${reason}`;
  const text = t(key);
  return text === key ? String(reason) : text;
}

function traceIdsOf(r) {
  const ids = [...(r.traceIds || []), r.traceId, ...(r.violations || []).map((v) => v?.traceId)];
  return [...new Set(ids.filter(Boolean))];
}


const startedMs = (r) => {
  const n = new Date(r?.startedAt).getTime();
  return Number.isNaN(n) ? 0 : n;
};

/** Latest finished conformance report of the same service that started before `report`. */
export function findPrevious(report, items) {
  if (!report || !Array.isArray(items)) return null;
  const cur = startedMs(report);
  const cands = items.filter((x) => x
    && x._id !== report._id
    && (x.kind ?? 'conformance') === 'conformance'
    && x.serviceId === report.serviceId
    && x.finishedAt
    && startedMs(x) <= cur);
  cands.sort((a, b) => startedMs(b) - startedMs(a));
  return cands[0] || null;
}

/** Per-operation status changes and summary delta between two reports. */
export function compareReports(prev, cur) {
  const key = (r) => `${r.protocolId ?? ''}|${r.operation ?? r.operationKey}`;
  const prevMap = new Map((prev.results || []).map((r) => [key(r), r]));
  const seen = new Set();
  const changes = [];
  const unchanged = [];
  for (const r of cur.results || []) {
    const k = key(r);
    seen.add(k);
    const p = prevMap.get(k);
    const op = r.operation ?? r.operationKey;
    if (!p) changes.push({ op, from: null, to: r.status, kind: 'added' });
    else if (p.status !== r.status) changes.push({ op, from: p.status, to: r.status, kind: 'changed' });
    else unchanged.push(op);
  }
  for (const [k, p] of prevMap) {
    if (!seen.has(k)) changes.push({ op: p.operation ?? p.operationKey, from: p.status, to: null, kind: 'removed' });
  }
  const count = (rep, s) => rep.summary?.[s] ?? (rep.results || []).filter((r) => r.status === s).length;
  const delta = STATUSES.map((s) => ({ status: s, prev: count(prev, s), cur: count(cur, s), diff: count(cur, s) - count(prev, s) }));
  return { changes, unchanged: unchanged.length, delta };
}

function StatusPill({ status }) {
  if (!status) return <span className="muted">—</span>;
  const label = t(`conformance.${status}`);
  return <Pill value={status}>{label === `conformance.${status}` ? String(status) : label}</Pill>;
}

function deltaClass(d) {
  if (d.diff === 0 || d.status === 'skipped' || d.status === 'inconclusive') return 'muted';
  const good = d.status === 'passed' ? d.diff > 0 : d.diff < 0;
  return good ? 'd-pos' : 'd-neg';
}

function Comparison({ prev, report }) {
  const { changes, unchanged, delta } = compareReports(prev, report);
  const kindLabel = { added: 'conformance.compare.added', removed: 'conformance.compare.removed' };
  return (
    <div className="conf-cmp" data-testid="conf-compare">
      <strong>{t('conformance.compare.title')}</strong>
      <div className="muted">
        {t('conformance.compare.previous')}:{' '}
        <a href={`#/runs/${encodeURIComponent(prev.runId)}/conformance/${encodeURIComponent(prev._id)}`}>{String(prev._id)}</a>
        {' · '}{fmtTime(prev.startedAt)}
      </div>
      <h3>{t('conformance.compare.delta')}</h3>
      <div className="conf-delta" data-testid="conf-delta">
        {delta.map((d) => (
          <span key={d.status} data-status={d.status}>
            <StatusPill status={d.status} /> {d.prev} → {d.cur}{' '}
            <span className={deltaClass(d)}>
              ({d.diff > 0 ? `+${d.diff}` : String(d.diff)})
            </span>
          </span>
        ))}
      </div>
      <h3>{t('conformance.compare.changes')} ({changes.length})</h3>
      {changes.length === 0 ? (
        <div className="muted">{t('conformance.compare.nochange')}</div>
      ) : (
        <ul data-testid="conf-changes">
          {changes.map((c) => (
            <li key={`${c.kind}:${c.op}`} data-kind={c.kind}>
              <span className="op">{c.op}</span>
              <StatusPill status={c.from} /> → <StatusPill status={c.to} />
              {kindLabel[c.kind] && <span className="muted">{t(kindLabel[c.kind])}</span>}
            </li>
          ))}
        </ul>
      )}
      <div className="muted">{t('conformance.compare.same')}: {unchanged}</div>
    </div>
  );
}

function ScenarioStep({ result, definition, runId }) {
  const step = definition?.steps?.[result.step];
  const captured = result.captured && Object.keys(result.captured).length ? result.captured : null;
  const expect = step?.expect ?? null;
  const violations = result.violations?.length ? result.violations : null;
  return (
    <div className="sc-step" data-testid="sc-step" data-step={result.step}>
      <div className="sc-step-head">
        <strong>#{Number(result.step) + 1}</strong>
        <span className="op">{result.operation}</span>
        <span className="muted">{result.service}</span>
        <StatusPill status={result.status} />
        {result.httpStatus != null && <span className="muted">{t('conformance.scenario.http')} {result.httpStatus}</span>}
        {result.reason && <span>{reasonText(result.reason)}</span>}
        {result.traceId && (
          <a href={`#/runs/${encodeURIComponent(runId)}/traces/${encodeURIComponent(result.traceId)}`}>
            {t('conformance.scenario.trace')} · {String(result.traceId).slice(0, 8)}
          </a>
        )}
      </div>
      {captured && (
        <>
          <h4>{t('conformance.scenario.captured')}</h4>
          <JsonView value={captured} />
        </>
      )}
      {expect && (
        <>
          <h4>{t('conformance.scenario.expect')}</h4>
          <JsonView value={expect} />
        </>
      )}
      {violations && (
        <>
          <h4>{t('conformance.details')}</h4>
          <JsonView value={violations} />
        </>
      )}
    </div>
  );
}

const nf = (v, digits = 0) => (typeof v === 'number' && Number.isFinite(v)
  ? v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })
  : '—');

function fmtDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return ms >= 10000 ? `${nf(ms / 1000, 1)} s` : `${nf(ms)} ms`;
}

/** Error rate in percent: failed step executions over all step executions (requests when no step data). */
export function loadErrorRate(load, progress) {
  const errors = Number(load?.errors ?? progress?.errors);
  if (!Number.isFinite(errors)) return null;
  const executions = Array.isArray(load?.steps) && load.steps.length
    ? load.steps.reduce((sum, s) => sum + (Number(s?.count) || 0), 0)
    : Number(load?.requests ?? progress?.requests);
  if (!(executions > 0)) return errors > 0 ? 100 : 0;
  return Math.min(100, (errors / executions) * 100);
}

function LoadCard({ label, value, bad, testid }) {
  return (
    <div className="conf-card" data-testid={testid}>
      <div className="muted">{label}</div>
      <div className={`n${bad ? ' ld-neg' : ''}`}>{value}</div>
    </div>
  );
}

function LoadView({ report, runId, finished, onFinished }) {
  const [live, setLive] = useState(null);
  const [stopState, setStopState] = useState('idle');
  const [stopError, setStopError] = useState(null);
  const reportId = report._id;
  const settings = report.loadSettings || {};

  useEffect(() => {
    setLive(null);
    setStopState('idle');
    setStopError(null);
  }, [reportId]);

  // Live progress comes from the run stream (hub load.progress); scenario.finished refreshes the report.
  useEffect(() => {
    if (finished) return undefined;
    return openStream(runId, {
      'load.progress': (d) => {
        if (d && d.reportId === reportId) setLive(d);
      },
      'scenario.finished': (d) => {
        if (d && d.reportId === reportId) onFinished();
      },
    });
  }, [runId, reportId, finished, onFinished]);

  const stop = async () => {
    setStopState('stopping');
    setStopError(null);
    try {
      await postJSON(`/runs/${encodeURIComponent(runId)}/scenarios/${encodeURIComponent(reportId)}/stop`);
      setStopState('requested');
    } catch (e) {
      setStopError(e);
      setStopState('idle');
    }
  };

  const load = report.load && typeof report.load === 'object' ? report.load : null;
  const reported = report.progress && typeof report.progress === 'object' ? report.progress : null;
  const progress = !finished && live && (!reported || live.elapsedMs >= reported.elapsedMs) ? live : reported;
  const shown = finished ? (load || progress) : progress;
  const durationMs = settings.durationMs;
  const elapsedMs = finished ? (load?.durationMs ?? progress?.elapsedMs) : progress?.elapsedMs;
  const pct = !finished && Number.isFinite(durationMs) && durationMs > 0 && Number.isFinite(elapsedMs)
    ? Math.min(100, Math.round((elapsedMs / durationMs) * 100)) : null;
  const rate = shown ? loadErrorRate(load && finished ? load : null, shown) : null;
  const rps = finished
    ? (load && load.durationMs > 0 ? load.requests / (load.durationMs / 1000) : null)
    : progress?.rps;
  const decisions = load?.decisions && typeof load.decisions === 'object' ? Object.entries(load.decisions) : [];
  const steps = Array.isArray(load?.steps) ? load.steps : [];

  return (
    <div data-testid="load-report">
      <h2>
        {t('conformance.load.title')}{' '}
        {!finished && <span className="muted">{t('conformance.running')}</span>}
        {finished && (report.stopped === true || load?.stopped === true) && <Pill value="stopped">{t('conformance.load.stopped')}</Pill>}
      </h2>
      {!finished && (
        <div className="ld-live" data-testid="load-live">
          <div className="ld-live-head">
            <strong>{t('conformance.load.live')}</strong>
            <span className="muted">{t('conformance.load.elapsed')}: {fmtDuration(elapsedMs)} / {fmtDuration(durationMs)}</span>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              data-testid="load-stop"
              disabled={stopState !== 'idle'}
              onClick={stop}
            >
              {stopState === 'stopping' ? t('conformance.load.stopping') : t('conformance.load.stop')}
            </button>
          </div>
          {pct !== null && (
            <div className="ld-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
              <div style={{ width: `${pct}%` }} />
            </div>
          )}
          {stopState === 'requested' && <div className="muted" data-testid="load-stop-requested">{t('conformance.load.stopRequested')}</div>}
          <ErrorBanner error={stopError} />
        </div>
      )}
      {finished && !load && <p className="muted" data-testid="load-no-result">{t('conformance.load.noResult')}{report.reason ? ` (${reasonText(report.reason)})` : ''}</p>}
      {shown && (
        <div className="conf-cards" data-testid="load-cards">
          <LoadCard testid="load-iterations" label={t('conformance.load.iterations')} value={nf(shown.iterations)} />
          <LoadCard testid="load-requests" label={t('conformance.load.requests')} value={nf(shown.requests)} />
          <LoadCard testid="load-rps" label={t('conformance.load.rps')} value={nf(rps, 1)} />
          <LoadCard testid="load-errors" label={t('conformance.load.errors')} value={nf(shown.errors)} bad={shown.errors > 0} />
          <LoadCard testid="load-error-rate" label={t('conformance.load.errorRate')} value={rate === null ? '—' : `${nf(rate, 1)}%`} bad={rate > 0} />
        </div>
      )}
      <div className="conf-meta">
        <KeyValue
          items={[
            [t('conformance.scenario.name'), String(report.scenario ?? '—')],
            [t('conformance.scenario.status'), report.status ? <StatusPill key="s" status={report.status} /> : '—'],
            [t('conformance.load.concurrency'), nf(settings.concurrency)],
            [t('conformance.load.duration'), fmtDuration(settings.durationMs)],
            [t('conformance.scenario.services'), (report.services || []).join(', ') || '—'],
            [t('conformance.actor'), report.actor],
            [t('conformance.started'), fmtTime(report.startedAt)],
            [t('conformance.finished'), report.finishedAt ? fmtTime(report.finishedAt) : t('conformance.running')],
          ]}
        />
        <div>
          <h2>{t('conformance.load.decisions')}</h2>
          {decisions.length ? (
            <div className="ld-decisions" data-testid="load-decisions">
              {decisions.map(([name, count]) => (
                <span key={name} data-decision={name}><Pill value={name}>{name}</Pill> {nf(count)}</span>
              ))}
            </div>
          ) : <span className="muted">{t('conformance.load.noDecisions')}</span>}
        </div>
      </div>
      {steps.length > 0 && (
        <>
          <h2>{t('conformance.load.steps')}</h2>
          <div className="ld-scroll">
            <table className="ld-table" data-testid="load-steps">
              <thead>
                <tr>
                  <th>{t('conformance.scenario.step')}</th>
                  <th>{t('conformance.operation')}</th>
                  <th>{t('conformance.load.count')}</th>
                  <th>{t('conformance.load.errors')}</th>
                  <th>p50</th>
                  <th>p95</th>
                  <th>p99</th>
                </tr>
              </thead>
              <tbody>
                {steps.map((s) => (
                  <tr key={s.step} data-testid="load-step" data-step={s.step}>
                    <td>#{Number(s.step) + 1}</td>
                    <td className="op">{s.operation}</td>
                    <td>{nf(s.count)}</td>
                    <td className={s.errors > 0 ? 'ld-neg' : ''}>{nf(s.errors)}</td>
                    <td data-col="p50">{nf(s.p50, 2)}</td>
                    <td data-col="p95">{nf(s.p95, 2)}</td>
                    <td data-col="p99">{nf(s.p99, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <h2>{t('conformance.scenario.definition')}</h2>
      {report.definition ? <JsonView value={report.definition} defaultOpen={1} /> : <span>—</span>}
    </div>
  );
}

function ScenarioView({ report, runId, finished, onFinished }) {
  if (report.mode === 'load') return <LoadView report={report} runId={runId} finished={finished} onFinished={onFinished} />;
  const summary = report.summary || {};
  const results = report.results || [];
  const countOf = (s) => summary[s] ?? results.filter((r) => r.status === s).length;
  return (
    <>
      <h2>{t('conformance.summary')} {!finished && <span className="muted">{t('conformance.running')}</span>}</h2>
      <div className="conf-cards">
        {STATUSES.map((s) => (
          <div className="conf-card" key={s}>
            <Pill value={s}>{t(`conformance.${s}`)}</Pill>
            <div className="n">{countOf(s)}</div>
          </div>
        ))}
      </div>
      <div className="conf-meta">
        <KeyValue
          items={[
            [t('conformance.scenario.name'), String(report.scenario ?? '—')],
            [t('conformance.scenario.status'), report.status ? <StatusPill key="s" status={report.status} /> : '—'],
            [t('conformance.scenario.services'), (report.services || []).join(', ') || '—'],
            [t('conformance.actor'), report.actor],
            [t('conformance.started'), fmtTime(report.startedAt)],
            [t('conformance.finished'), report.finishedAt ? fmtTime(report.finishedAt) : t('conformance.running')],
          ]}
        />
        <div>
          <h2>{t('conformance.scenario.definition')}</h2>
          {report.definition ? <JsonView value={report.definition} defaultOpen={1} /> : <span>—</span>}
        </div>
      </div>
      <h2>{t('conformance.scenario.steps')} ({results.length})</h2>
      {results.map((r) => <ScenarioStep key={r.step} result={r} definition={report.definition} runId={runId} />)}
    </>
  );
}

function Row({ result, runId, virtualRow, measure }) {
  const [open, setOpen] = useState(false);
  const details = result.violations?.length ? result.violations : result.details;
  const ids = traceIdsOf(result);
  return (
    <div
      className="conf-row"
      data-index={virtualRow.index}
      ref={measure}
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${virtualRow.start}px)` }}
    >
      <span className="op">{result.operation ?? result.operationKey}</span>
      <span><Pill value={result.status}>{t(`conformance.${result.status}`)}</Pill></span>
      <span>{reasonText(result.reason)}</span>
      <span>
        {details != null && (
          <button type="button" className="btn btn-sm" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t('common.collapse') : t('common.expand')}
          </button>
        )}
      </span>
      {open && details != null && (
        <div className="conf-details">
          <div className="muted">{t('conformance.details')}</div>
          <JsonView value={details} />
        </div>
      )}
      {ids.length > 0 && (
        <div className="conf-details">
          {ids.map((id) => (
            <a
              key={id}
              className="conf-link"
              href={`#/runs/${encodeURIComponent(runId)}/logs?trace=${encodeURIComponent(id)}`}
            >
              {t('conformance.logs')} · {id.slice(0, 8)}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

export default function ConformancePage({ runId, reportId }) {
  useLang();
  const [report, setReport] = useState(null);
  const [error, setError] = useState(null);
  const [tick, setTick] = useState(0);
  const [showCompare, setShowCompare] = useState(false);
  const [list, setList] = useState(null);
  const kindRef = useRef(null);
  const finished = Boolean(report?.finishedAt);
  const isScenario = report?.kind === 'scenario';

  useEffect(() => {
    kindRef.current = null;
    setReport(null);
    setShowCompare(false);
    setList(null);
  }, [runId, reportId]);

  useEffect(() => {
    if (finished) return undefined;
    const ac = new AbortController();
    let timer;
    const base = `/runs/${encodeURIComponent(runId)}`;
    const id = encodeURIComponent(reportId);
    const fetchReport = async () => {
      // Scenario ids start with "sc-"; try that route first and fall back to the other kind on 404.
      const order = kindRef.current ? [kindRef.current] : String(reportId).startsWith('sc-') ? ['scenarios', 'conformance'] : ['conformance', 'scenarios'];
      let lastErr;
      for (const kind of order) {
        try {
          const data = await apiGet(`${base}/${kind}/${id}`, undefined, { signal: ac.signal });
          kindRef.current = kind;
          return data;
        } catch (e) {
          if (ac.signal.aborted) throw e;
          lastErr = e;
          if (e?.status !== 404) throw e;
        }
      }
      throw lastErr;
    };
    const load = async () => {
      try {
        const data = await fetchReport();
        setReport(data);
        setError(null);
        if (data?.finishedAt) return;
      } catch (e) {
        if (ac.signal.aborted) return;
        setError(e);
      }
      timer = setTimeout(load, 2000);
    };
    load();
    return () => {
      ac.abort();
      clearTimeout(timer);
    };
  }, [runId, reportId, tick, finished]);

  // The report list (for the previous-report comparison) is loaded on demand.
  useEffect(() => {
    if (!showCompare || list || !report || isScenario) return undefined;
    const ac = new AbortController();
    apiGet(`/runs/${encodeURIComponent(runId)}/conformance`, undefined, { signal: ac.signal })
      .then((d) => setList(Array.isArray(d?.items) ? d.items : []))
      .catch((e) => { if (!ac.signal.aborted) setError(e); });
    return () => ac.abort();
  }, [showCompare, list, report, runId, isScenario]);

  const previous = useMemo(() => (list && report ? findPrevious(report, list) : null), [list, report]);

  const results = report?.results || [];
  const scrollRef = useRef(null);
  const virtualizer = useVirtualizer({
    count: results.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 44,
    overscan: 8,
  });
  const retry = useCallback(() => setTick((n) => n + 1), []);

  const summary = report?.summary || {};
  const countOf = (s) => summary[s] ?? results.filter((r) => r.status === s).length;
  const target = report?.target || {};

  return (
    <section className="page">
      <style>{CSS}</style>
      <a href={`#/runs/${encodeURIComponent(runId)}`}>{t('conformance.back')}</a>
      <h1 className="page-title">{isScenario ? t('conformance.scenario.title') : t('conformance.title')}</h1>
      <ErrorBanner error={error} onRetry={retry} />
      {!report && !error && <p>{t('common.loading')}</p>}
      {report && isScenario && <ScenarioView report={report} runId={runId} finished={finished} onFinished={retry} />}
      {report && !isScenario && (
        <>
          <h2>{t('conformance.summary')} {!finished && <span className="muted">{t('conformance.running')}</span>}</h2>
          <div className="conf-cards">
            {STATUSES.map((s) => (
              <div className="conf-card" key={s}>
                <Pill value={s}>{t(`conformance.${s}`)}</Pill>
                <div className="n">{countOf(s)}</div>
              </div>
            ))}
          </div>
          <div>
            <button type="button" className="btn btn-sm" aria-pressed={showCompare} onClick={() => setShowCompare(!showCompare)}>
              {showCompare ? t('conformance.compare.hide') : t('conformance.compare')}
            </button>
          </div>
          {showCompare && list && (previous
            ? <Comparison prev={previous} report={report} />
            : <p className="muted" data-testid="conf-compare-none">{t('conformance.compare.none')}</p>)}
          <div className="conf-meta">
            <KeyValue
              items={[
                [t('conformance.actor'), report.actor],
                [t('conformance.server'), target.serverName ?? report.serverName],
                [t('conformance.release'), target.releaseVersion ?? report.releaseVersion],
                [t('conformance.image'), target.image?.id ?? target.image?.ref ?? null],
                [t('conformance.plan'), report.planRevision],
                [t('conformance.started'), fmtTime(report.startedAt)],
                [t('conformance.finished'), report.finishedAt ? fmtTime(report.finishedAt) : t('conformance.running')],
              ]}
            />
            <div>
              <h2>{t('conformance.options')}</h2>
              {report.options ? <JsonView value={report.options} /> : <span>—</span>}
            </div>
          </div>
          <h2>{t('conformance.results')}</h2>
          <div className="conf-scroll" ref={scrollRef}>
            <div className="conf-inner">
              <div className="conf-head">
                <span>{t('conformance.operation')}</span>
                <span>{t('conformance.status')}</span>
                <span>{t('conformance.reason')}</span>
                <span />
              </div>
              <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
                {virtualizer.getVirtualItems().map((vr) => (
                  <Row key={vr.key} result={results[vr.index]} runId={runId} virtualRow={vr} measure={virtualizer.measureElement} />
                ))}
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
