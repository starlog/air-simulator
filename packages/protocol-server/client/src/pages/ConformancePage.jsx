import { useCallback, useEffect, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { apiGet } from '../api.js';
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
  const finished = Boolean(report?.finishedAt);

  useEffect(() => {
    if (finished) return undefined;
    const ac = new AbortController();
    let timer;
    const load = async () => {
      try {
        const data = await apiGet(`/runs/${encodeURIComponent(runId)}/conformance/${encodeURIComponent(reportId)}`, undefined, { signal: ac.signal });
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
      <h1 className="page-title">{t('conformance.title')}</h1>
      <ErrorBanner error={error} onRetry={retry} />
      {!report && !error && <p>{t('common.loading')}</p>}
      {report && (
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
