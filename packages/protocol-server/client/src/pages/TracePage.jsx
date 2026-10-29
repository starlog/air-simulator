import { useCallback, useEffect, useMemo, useState } from 'react';
import { addMessages, getLanguage, useLang } from '../i18n.js';
import { getJSON } from '../api.js';
import { EmptyState, ErrorBanner, Pill } from '../components/ui.jsx';

// Kept for the shell (app-routes-m3 test imports `messages`); the page strings live in L below.
export const messages = {
  ko: { 'trace.title': '트레이스', 'trace.stub': '준비 중' },
  en: { 'trace.title': 'Trace', 'trace.stub': 'Coming soon' },
};
addMessages(messages);

const L = {
  ko: {
    title: '트레이스', loading: '불러오는 중…', retry: '다시 시도',
    notFound: '이 traceId의 이벤트가 이 Run에 없습니다.',
    hint: '여러 서비스에 걸친 호출을 한 트레이스로 묶으려면 호출마다 x-air-trace-id 헤더를 다음 요청으로 그대로 전달(propagate)하세요.',
    summary: '요약', spans: '스팬', services: '서비스', total: '전체 시간', run: 'Run', back: 'Run 로그',
    service: '서비스', operation: '오퍼레이션', decision: '판정', status: '상태', duration: '소요', direction: '방향',
    waterfall: '워터폴', openEvent: '이벤트 열기', ingress: '수신', egress: '송신', none: '-',
  },
  en: {
    title: 'Trace', loading: 'Loading…', retry: 'Retry',
    notFound: 'No events of this traceId in this run.',
    hint: 'To group calls across several services into one trace, propagate the x-air-trace-id header to every downstream request.',
    summary: 'Summary', spans: 'Spans', services: 'Services', total: 'Total time', run: 'Run', back: 'Run logs',
    service: 'Service', operation: 'Operation', decision: 'Decision', status: 'Status', duration: 'Duration', direction: 'Direction',
    waterfall: 'Waterfall', openEvent: 'Open event', ingress: 'ingress', egress: 'egress', none: '-',
  },
};
const tr = (k) => (L[getLanguage()] || L.ko)[k];

const CSS = `
.tr-page { display: grid; gap: 12px; min-width: 0; }
.tr-card { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); padding: 12px; display: grid; gap: 8px; min-width: 0; }
.tr-hint { color: var(--muted); font-size: 13px; margin: 0; }
.tr-sum { display: flex; flex-wrap: wrap; gap: 6px 18px; font-size: 13px; }
.tr-sum b { font-weight: 600; }
.tr-rows { display: grid; gap: 2px; min-width: 0; }
.tr-row { display: grid; grid-template-columns: minmax(0, 4fr) minmax(0, 5fr); gap: 10px; align-items: center; padding: 4px 0; border-top: 1px solid var(--line); min-width: 0; }
@media (max-width: 800px) { .tr-row { grid-template-columns: minmax(0, 1fr); } }
.tr-info { display: flex; flex-wrap: wrap; gap: 2px 8px; align-items: baseline; min-width: 0; overflow-wrap: anywhere; }
.tr-svc { font-weight: 600; }
.tr-op { font-family: var(--mono, monospace); font-size: 12px; }
.tr-dim { color: var(--muted); font-size: 12px; }
.tr-track { position: relative; height: 16px; background: var(--bg); border: 1px solid var(--line); border-radius: 4px; overflow: hidden; }
.tr-bar { position: absolute; top: 0; bottom: 0; min-width: 2px; background: var(--accent, #3b82f6); opacity: .85; }
.tr-bar[data-direction="egress"] { background: var(--warn, #d97706); }
.tr-bar[data-bad="true"] { background: var(--bad, #dc2626); }
`;

const enc = encodeURIComponent;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (v === null || v === undefined ? '' : String(v));
const fmtMs = (v) => (num(v) === null ? '-' : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v * 10) / 10} ms`);

/** Computes bar geometry (percent of the trace window) for every span. */
function layout(spans) {
  const starts = spans.map((s) => Date.parse(s.ts)).filter(Number.isFinite);
  if (!starts.length) return { rows: spans.map((s) => ({ s, left: 0, width: 0 })), total: null };
  const t0 = Math.min(...starts);
  const ends = spans.map((s) => {
    const st = Date.parse(s.ts);
    const en = s.endTs ? Date.parse(s.endTs) : NaN;
    return Number.isFinite(en) ? en : st + (num(s.durationMs) ?? 0);
  }).filter(Number.isFinite);
  const total = Math.max(1, Math.max(...ends) - t0);
  const rows = spans.map((s) => {
    const st = Date.parse(s.ts);
    const left = Number.isFinite(st) ? ((st - t0) / total) * 100 : 0;
    const width = Math.min(100 - left, ((num(s.durationMs) ?? 0) / total) * 100);
    return { s, left, width };
  });
  return { rows, total };
}

export default function TracePage({ runId, traceId }) {
  useLang();
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    if (!runId || !traceId) return undefined;
    const ac = new AbortController();
    setState({ loading: true, data: null, error: null });
    getJSON(`/runs/${enc(runId)}/traces/${enc(traceId)}`, undefined, { signal: ac.signal })
      .then((data) => !ac.signal.aborted && setState({ loading: false, data, error: null }))
      .catch((error) => !ac.signal.aborted && error.name !== 'AbortError' && setState({ loading: false, data: null, error }));
    return () => ac.abort();
  }, [runId, traceId, attempt]);

  const spans = useMemo(() => (Array.isArray(state.data?.spans) ? state.data.spans : []), [state.data]);
  const { rows, total } = useMemo(() => layout(spans), [spans]);
  const services = useMemo(() => new Set(spans.map((s) => s.serviceId)).size, [spans]);
  const notFound = state.error && state.error.status === 404;

  return (
    <section className="tr-page">
      <style>{CSS}</style>
      <h2>{tr('title')}</h2>
      <div className="tr-sum">
        <span><span className="tr-dim">{tr('run')}: </span><a href={`#/runs/${enc(runId || '')}/logs`}>{str(runId)}</a></span>
        <span><span className="tr-dim">Trace ID: </span><span className="mono">{str(traceId)}</span></span>
      </div>
      <p className="tr-hint" data-testid="trace-hint">{tr('hint')}</p>
      {state.loading && <div className="muted">{tr('loading')}</div>}
      {state.error && !notFound && <ErrorBanner error={state.error} onRetry={retry} />}
      {notFound && <EmptyState title={tr('notFound')} />}
      {state.data && (
        <div className="tr-card">
          <div className="tr-sum" data-testid="trace-summary">
            <span><span className="tr-dim">{tr('spans')}: </span><b>{spans.length}</b></span>
            <span><span className="tr-dim">{tr('services')}: </span><b>{services}</b></span>
            <span><span className="tr-dim">{tr('total')}: </span><b>{total === null ? '-' : fmtMs(total)}</b></span>
          </div>
          <div className="tr-rows" role="table" aria-label={tr('waterfall')}>
            {rows.map(({ s, left, width }) => {
              const status = num(s.status);
              const bad = status !== null && status >= 400;
              return (
                <div className="tr-row" role="row" key={str(s.eventId)} data-event-id={str(s.eventId)} data-depth={num(s.depth) ?? 0}>
                  <div className="tr-info" style={{ paddingLeft: Math.min(num(s.depth) ?? 0, 12) * 14 }}>
                    <span className="tr-svc">{str(s.serviceId)}</span>
                    <span className="tr-dim">{s.direction === 'egress' ? tr('egress') : tr('ingress')}</span>
                    <span className="tr-op">{str(s.operationKey) || tr('none')}</span>
                    {s.decision && <Pill value={s.decision}>{str(s.decision)}</Pill>}
                    <span className={bad ? 'tr-status bad' : 'tr-status'}>{status === null ? tr('none') : status}</span>
                    <span className="tr-dim">{fmtMs(num(s.durationMs))}</span>
                    <a href={`#/runs/${enc(runId)}/logs?event=${enc(str(s.eventId))}`} title={tr('openEvent')}>{tr('openEvent')}</a>
                  </div>
                  <div className="tr-track" aria-hidden="true">
                    <div className="tr-bar" data-direction={str(s.direction)} data-bad={String(bad)} style={{ left: `${left}%`, width: `${width}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
