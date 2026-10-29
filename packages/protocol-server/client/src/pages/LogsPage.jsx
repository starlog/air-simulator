import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { apiGet, openStream } from '../api.js';
import { addMessages, getLanguage, t, useLang } from '../i18n.js';
import { CopyButton, Drawer, ErrorBanner, JsonView, KeyValue, Pill, Tabs } from '../components/ui.jsx';
import './logs.css';

export const messages = {
  ko: {
    'logs.runLabel': '실행',
    'logs.filter.service': '서비스',
    'logs.filter.direction': '방향',
    'logs.filter.decision': '판정',
    'logs.filter.kind': '종류',
    'logs.filter.status': '상태 (예: 5xx, 400-499)',
    'logs.filter.op': 'Operation',
    'logs.filter.trace': 'Trace ID',
    'logs.filter.from': '시작 시각',
    'logs.filter.to': '종료 시각',
    'logs.filter.violations': '위반만',
    'logs.filter.system': '시스템 이벤트 표시',
    'logs.filter.all': '전체',
    'logs.filter.reset': '필터 초기화',
    'logs.col.time': '시간',
    'logs.col.direction': '방향',
    'logs.col.peer': '보낸 곳 → 받는 곳',
    'logs.col.op': 'Operation',
    'logs.col.decision': '판정',
    'logs.col.status': '상태',
    'logs.col.latency': '지연',
    'logs.col.size': '크기',
    'logs.live': '실시간',
    'logs.live.paused': '일시 정지됨 (새 이벤트는 버퍼에 쌓입니다)',
    'logs.newRows': '새 이벤트 {n}건',
    'logs.loadingMore': '더 불러오는 중…',
    'logs.count': '{n}건 표시',
    'logs.search.placeholder': '본문 텍스트 검색',
    'logs.search.run': '검색',
    'logs.search.clear': '검색 해제',
    'logs.search.limit': '본문 검색은 시간 범위가 최대 1시간이어야 합니다. 시작/종료 시각을 1시간 이내로 줄여 주세요. (시각을 비우면 최근 1시간을 검색합니다.)',
    'logs.search.mode': '검색 결과: "{q}" ({from} ~ {to})',
    'logs.search.truncated': '검색 상한에 도달하여 결과가 일부일 수 있습니다.',
    'logs.export': '내보내기',
    'logs.export.ndjson': 'NDJSON',
    'logs.export.har': 'HAR',
    'logs.drawer.title': '이벤트 상세',
    'logs.tab.overview': '개요',
    'logs.tab.request': '요청',
    'logs.tab.response': '응답',
    'logs.tab.decision': '판정',
    'logs.tab.validation': '검증',
    'logs.tab.raw': 'Raw',
    'logs.curl': 'curl로 복사',
    'logs.field.id': '이벤트 ID',
    'logs.field.trace': 'Trace',
    'logs.field.span': 'Span',
    'logs.field.parentSpan': 'Parent span',
    'logs.field.service': '서비스',
    'logs.field.kind': '종류',
    'logs.field.direction': '방향',
    'logs.field.peer': '피어',
    'logs.field.ts': '시작',
    'logs.field.endTs': '종료',
    'logs.field.total': '전체 소요',
    'logs.field.upstream': '업스트림',
    'logs.field.simDelay': '시뮬레이션 지연',
    'logs.field.error': '오류',
    'logs.field.phase': '단계',
    'logs.field.conformance': '적합성 Run',
    'logs.trace.filter': '이 traceId로 필터',
    'logs.tcp.bytesIn': '수신 바이트',
    'logs.tcp.bytesOut': '송신 바이트',
    'logs.tcp.duration': '지속 시간',
    'logs.tcp.close': '종료 사유',
    'logs.body.json': 'JSON 트리',
    'logs.body.pretty': '정렬',
    'logs.body.raw': '원문',
    'logs.body.none': '본문 없음',
    'logs.body.truncated': '본문이 잘렸습니다.',
    'logs.body.download': '전체 본문 내려받기',
    'logs.headers': '헤더',
    'logs.body': '본문',
    'logs.headers.none': '헤더 없음',
    'logs.dec.classification': '분류',
    'logs.dec.decision': '판정',
    'logs.dec.decidedBy': '판정 근거',
    'logs.dec.declared': '구현 선언',
    'logs.dec.declaredYes': '선언된 기능으로 bypass',
    'logs.dec.reason': '사유',
    'logs.dec.stub': '적용된 stub',
    'logs.dec.plan': 'Plan revision',
    'logs.dec.rewrite': '경로 재작성',
    'logs.dec.causes': '원인',
    'logs.dec.transform': '변환',
    'logs.dec.noCauses': '원인 항목이 없습니다.',
    'logs.dec.legacy': '레거시 경로',
    'logs.val.none': '검증 위반이 없습니다.',
    'logs.val.skipped': '건너뜀',
    'logs.detail.loading': '이벤트를 불러오는 중…',
  },
  en: {
    'logs.runLabel': 'Run',
    'logs.filter.service': 'Service',
    'logs.filter.direction': 'Direction',
    'logs.filter.decision': 'Decision',
    'logs.filter.kind': 'Kind',
    'logs.filter.status': 'Status (e.g. 5xx, 400-499)',
    'logs.filter.op': 'Operation',
    'logs.filter.trace': 'Trace ID',
    'logs.filter.from': 'From',
    'logs.filter.to': 'To',
    'logs.filter.violations': 'Violations only',
    'logs.filter.system': 'Show system events',
    'logs.filter.all': 'All',
    'logs.filter.reset': 'Reset filters',
    'logs.col.time': 'Time',
    'logs.col.direction': 'Dir',
    'logs.col.peer': 'From → To',
    'logs.col.op': 'Operation',
    'logs.col.decision': 'Decision',
    'logs.col.status': 'Status',
    'logs.col.latency': 'Latency',
    'logs.col.size': 'Size',
    'logs.live': 'Live tail',
    'logs.live.paused': 'Paused (new events are buffered)',
    'logs.newRows': '{n} new',
    'logs.loadingMore': 'Loading more…',
    'logs.count': '{n} shown',
    'logs.search.placeholder': 'Search body text',
    'logs.search.run': 'Search',
    'logs.search.clear': 'Clear search',
    'logs.search.limit': 'Body search requires a time range of at most 1 hour. Narrow From/To to within 1 hour. (Leave them empty to search the last hour.)',
    'logs.search.mode': 'Search results: "{q}" ({from} ~ {to})',
    'logs.search.truncated': 'The scan limit was reached; results may be partial.',
    'logs.export': 'Export',
    'logs.export.ndjson': 'NDJSON',
    'logs.export.har': 'HAR',
    'logs.drawer.title': 'Event detail',
    'logs.tab.overview': 'Overview',
    'logs.tab.request': 'Request',
    'logs.tab.response': 'Response',
    'logs.tab.decision': 'Decision',
    'logs.tab.validation': 'Validation',
    'logs.tab.raw': 'Raw',
    'logs.curl': 'Copy as curl',
    'logs.field.id': 'Event ID',
    'logs.field.trace': 'Trace',
    'logs.field.span': 'Span',
    'logs.field.parentSpan': 'Parent span',
    'logs.field.service': 'Service',
    'logs.field.kind': 'Kind',
    'logs.field.direction': 'Direction',
    'logs.field.peer': 'Peer',
    'logs.field.ts': 'Started',
    'logs.field.endTs': 'Ended',
    'logs.field.total': 'Total time',
    'logs.field.upstream': 'Upstream',
    'logs.field.simDelay': 'Simulated delay',
    'logs.field.error': 'Error',
    'logs.field.phase': 'Phase',
    'logs.field.conformance': 'Conformance run',
    'logs.trace.filter': 'Filter by this traceId',
    'logs.tcp.bytesIn': 'Bytes in',
    'logs.tcp.bytesOut': 'Bytes out',
    'logs.tcp.duration': 'Duration',
    'logs.tcp.close': 'Close reason',
    'logs.body.json': 'JSON tree',
    'logs.body.pretty': 'Pretty',
    'logs.body.raw': 'Raw',
    'logs.body.none': 'No body',
    'logs.body.truncated': 'The body was truncated.',
    'logs.body.download': 'Download full body',
    'logs.headers': 'Headers',
    'logs.body': 'Body',
    'logs.headers.none': 'No headers',
    'logs.dec.classification': 'Classification',
    'logs.dec.decision': 'Decision',
    'logs.dec.decidedBy': 'Decided by',
    'logs.dec.declared': 'Declared',
    'logs.dec.declaredYes': 'Bypassed as a declared feature',
    'logs.dec.reason': 'Reason',
    'logs.dec.stub': 'Applied stub',
    'logs.dec.plan': 'Plan revision',
    'logs.dec.rewrite': 'Path rewrite',
    'logs.dec.causes': 'Causes',
    'logs.dec.transform': 'Transform',
    'logs.dec.noCauses': 'No causes.',
    'logs.dec.legacy': 'Legacy path',
    'logs.val.none': 'No violations.',
    'logs.val.skipped': 'skipped',
    'logs.detail.loading': 'Loading event…',
  },
};
addMessages(messages);

const FILTER_KEYS = ['service', 'direction', 'decision', 'kind', 'status', 'op', 'trace', 'from', 'to', 'violations', 'system'];
const DECISIONS = ['bypass', 'simulate', 'reject', 'adapt', 'passthrough'];
const KINDS = ['http', 'jsonrpc', 'jsonrpc-batch', 'ws-connection', 'ws-message', 'tcp', 'tcp-message', 'dns'];
const PAGE_SIZE = 100;
const MAX_ROWS = 5000;
const SEARCH_MAX_MS = 3600 * 1000;
const ROW_H = 30;

// ---- hash query helpers ----

function readHashQuery() {
  const raw = window.location.hash.replace(/^#/, '');
  const i = raw.indexOf('?');
  const params = new URLSearchParams(i >= 0 ? raw.slice(i + 1) : '');
  const out = {};
  for (const k of [...FILTER_KEYS, 'q']) {
    const v = params.get(k);
    if (v) out[k] = v;
  }
  return out;
}

function writeHashQuery(runId, state) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(state)) if (v) params.set(k, v);
  const qs = params.toString();
  const next = `#/runs/${encodeURIComponent(runId)}/logs${qs ? `?${qs}` : ''}`;
  if (window.location.hash !== next) window.history.replaceState(null, '', next);
}

function useHashQuery(runId) {
  const [state, setState] = useState(readHashQuery);
  useEffect(() => {
    const onChange = () => setState(readHashQuery());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  const update = useCallback((patch) => {
    setState((prev) => {
      const next = { ...prev };
      for (const [k, v] of Object.entries(patch)) {
        if (v === '' || v === null || v === undefined || v === false) delete next[k];
        else next[k] = v === true ? 'true' : v;
      }
      writeHashQuery(runId, next);
      return next;
    });
  }, [runId]);
  const reset = useCallback(() => {
    writeHashQuery(runId, {});
    setState({});
  }, [runId]);
  return [state, update, reset];
}

// ---- formatting ----

function fmtTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}
function fmtDateTime(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(getLanguage() === 'ko' ? 'ko-KR' : 'en-US');
}
function fmtMs(ms) {
  if (ms === null || ms === undefined || Number.isNaN(Number(ms))) return '—';
  const n = Number(ms);
  return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n * 10) / 10} ms`;
}
function fmtSize(b) {
  if (b === null || b === undefined || Number.isNaN(Number(b))) return '—';
  const n = Number(b);
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fromLocalInput(v) {
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}
function statusClass(s) {
  return Number.isInteger(s) && s >= 200 && s < 600 ? `status-${Math.floor(s / 100)}xx` : '';
}

/** Normalizes a list item, detail event or SSE sample into a table row. */
function toRow(e) {
  const tcp = e.tcp;
  const size = tcp ? (tcp.bytesIn ?? 0) + (tcp.bytesOut ?? 0) : e.response?.bodySize ?? null;
  return {
    id: e._id ?? e.id,
    ts: e.ts,
    direction: e.direction,
    from: e.peer?.from ?? '',
    to: e.peer?.to ?? '',
    op: e.operationKey ?? (e.request?.method ? `${e.request.method} ${e.request.path ?? ''}` : ''),
    decision: e.decision,
    status: e.response?.status ?? e.status ?? null,
    latency: e.timing?.totalMs ?? e.latencyMs ?? null,
    size,
    kind: e.kind,
    system: !!e.system,
    serviceId: e.serviceId,
  };
}

function filterParams(f) {
  const q = {};
  for (const k of FILTER_KEYS) if (f[k]) q[k] = f[k];
  if (f.op) { q.op = f.op; }
  if (f.trace) { q.trace = f.trace; }
  return q;
}

/** Light client-side match of a stream sample against the active filters. */
function sampleMatches(row, f) {
  if (f.service && row.serviceId !== f.service) return false;
  if (f.direction && row.direction !== f.direction) return false;
  if (f.decision && row.decision !== f.decision) return false;
  if (f.kind && row.kind && row.kind !== f.kind) return false;
  if (f.op && row.op !== f.op) return false;
  if (f.violations === 'true') return false; // samples carry no validation info
  if (f.trace) return false;
  if (f.status) {
    const s = row.status;
    let m = /^([1-5])xx$/i.exec(f.status);
    if (m) return s >= Number(m[1]) * 100 && s < Number(m[1]) * 100 + 100;
    m = /^(\d{3})-(\d{3})$/.exec(f.status);
    if (m) return s >= Number(m[1]) && s <= Number(m[2]);
    return String(s) === f.status;
  }
  return true;
}

// ---- main page ----

export default function LogsPage({ runId }) {
  useLang();
  const [filters, updateFilters, resetFilters] = useHashQuery(runId);
  const [rows, setRows] = useState([]);
  const [cursor, setCursor] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [live, setLive] = useState(true);
  const [buffered, setBuffered] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [searchText, setSearchText] = useState(filters.q || '');
  const [searchInfo, setSearchInfo] = useState(null); // { q, from, to, truncated }
  const [searchError, setSearchError] = useState(null);
  const [reloadTick, setReloadTick] = useState(0);
  const scrollRef = useRef(null);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const liveRef = useRef(live);
  liveRef.current = live;
  const searchActive = !!searchInfo;

  const filterKey = JSON.stringify(filterParams(filters));

  // Load the first page whenever filters change (not in search mode).
  useEffect(() => {
    if (searchActive) return undefined;
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    setBuffered([]);
    apiGet(`/runs/${encodeURIComponent(runId)}/events`, { ...filterParams(filtersRef.current), limit: PAGE_SIZE }, { signal: ac.signal })
      .then((r) => {
        setRows((r.items || []).map(toRow));
        setCursor(r.nextCursor || null);
        setLoading(false);
      })
      .catch((err) => {
        if (err.name === 'AbortError') return;
        setError(err);
        setLoading(false);
      });
    return () => ac.abort();
  }, [runId, filterKey, searchActive, reloadTick]);

  const loadMore = useCallback(() => {
    if (!cursor || loading || searchActive) return;
    setLoading(true);
    apiGet(`/runs/${encodeURIComponent(runId)}/events`, { ...filterParams(filtersRef.current), limit: PAGE_SIZE, cursor })
      .then((r) => {
        setRows((prev) => {
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...(r.items || []).map(toRow).filter((x) => !seen.has(x.id))];
        });
        setCursor(r.nextCursor || null);
        setLoading(false);
      })
      .catch((err) => {
        setError(err);
        setLoading(false);
      });
  }, [cursor, loading, runId, searchActive]);

  // Live tail via the run stream.
  useEffect(() => {
    if (searchActive) return undefined;
    return openStream(runId, {
      'event.sample': (sample) => {
        if (!sample || typeof sample !== 'object') return;
        const row = toRow(sample);
        const f = filtersRef.current;
        if ((f.system !== 'true' && row.system) || !sampleMatches(row, f)) return;
        if (f.to) return;
        const apply = (list) => {
          const idx = list.findIndex((x) => x.id === row.id);
          if (idx >= 0) {
            const copy = list.slice();
            copy[idx] = { ...copy[idx], ...row };
            return copy;
          }
          return [row, ...list];
        };
        if (liveRef.current) setRows((prev) => apply(prev).slice(0, MAX_ROWS));
        else setBuffered((prev) => apply(prev).slice(0, MAX_ROWS));
      },
    });
  }, [runId, searchActive]);

  const flushBuffered = () => {
    setRows((prev) => {
      const seen = new Set(buffered.map((x) => x.id));
      return [...buffered, ...prev.filter((x) => !seen.has(x.id))].slice(0, MAX_ROWS);
    });
    setBuffered([]);
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const toggleLive = () => {
    if (!live && buffered.length) flushBuffered();
    setLive(!live);
  };

  // Body text search.
  const runSearch = async () => {
    const q = searchText.trim();
    if (!q) return;
    setSearchError(null);
    const now = Date.now();
    const to = filters.to ? new Date(filters.to).getTime() : now;
    const from = filters.from ? new Date(filters.from).getTime() : to - SEARCH_MAX_MS;
    if (!(to >= from) || to - from > SEARCH_MAX_MS) {
      setSearchError({ message: t('logs.search.limit') });
      return;
    }
    setLoading(true);
    try {
      const r = await apiGet(`/runs/${encodeURIComponent(runId)}/events/search`, {
        ...filterParams(filters),
        q,
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
      });
      setRows((r.items || []).map(toRow));
      setCursor(null);
      setBuffered([]);
      setSearchInfo({ q, from: new Date(from).toISOString(), to: new Date(to).toISOString(), truncated: !!r.truncated });
    } catch (err) {
      setSearchError(err.code === 'search-range' ? { message: t('logs.search.limit') } : err);
    } finally {
      setLoading(false);
    }
  };
  const clearSearch = () => {
    setSearchInfo(null);
    setSearchError(null);
    setSearchText('');
  };

  // Virtualizer.
  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 12,
  });
  const items = virt.getVirtualItems();
  useEffect(() => {
    const last = items[items.length - 1];
    if (last && last.index >= rows.length - 15) loadMore();
  }, [items, rows.length, loadMore]);

  const set = (k) => (e) => updateFilters({ [k]: e.target.value });
  const exportQuery = new URLSearchParams(filterParams(filters)).toString();
  const exportHref = (format) =>
    `/api/sim/runs/${encodeURIComponent(runId)}/events/export?format=${format}${exportQuery ? `&${exportQuery}` : ''}`;
  const hasFilter = Object.keys(filterParams(filters)).length > 0;

  return (
    <section className="page logs-page">
      <h1 className="page-title">{t('logs.title')} <span className="muted mono" style={{ fontSize: 13 }}>{runId}</span></h1>

      <div className="logs-filters">
        <label>{t('logs.filter.service')}
          <input className="input" value={filters.service || ''} onChange={set('service')} />
        </label>
        <label>{t('logs.filter.direction')}
          <select className="input" value={filters.direction || ''} onChange={set('direction')}>
            <option value="">{t('logs.filter.all')}</option>
            <option value="ingress">ingress</option>
            <option value="egress">egress</option>
          </select>
        </label>
        <label>{t('logs.filter.decision')}
          <select className="input" value={filters.decision || ''} onChange={set('decision')}>
            <option value="">{t('logs.filter.all')}</option>
            {DECISIONS.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
        <label>{t('logs.filter.kind')}
          <select className="input" value={filters.kind || ''} onChange={set('kind')}>
            <option value="">{t('logs.filter.all')}</option>
            {KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </label>
        <label>{t('logs.filter.status')}
          <input className="input" value={filters.status || ''} onChange={set('status')} placeholder="5xx" />
        </label>
        <label>{t('logs.filter.op')}
          <input className="input" value={filters.op || ''} onChange={set('op')} placeholder="GET /products/{productId}" />
        </label>
        <label>{t('logs.filter.trace')}
          <input className="input mono" value={filters.trace || ''} onChange={set('trace')} />
        </label>
        <label>{t('logs.filter.from')}
          <input className="input" type="datetime-local" step="1" value={toLocalInput(filters.from)}
            onChange={(e) => updateFilters({ from: fromLocalInput(e.target.value) })} />
        </label>
        <label>{t('logs.filter.to')}
          <input className="input" type="datetime-local" step="1" value={toLocalInput(filters.to)}
            onChange={(e) => updateFilters({ to: fromLocalInput(e.target.value) })} />
        </label>
        <label className="check">
          <input type="checkbox" checked={filters.violations === 'true'}
            onChange={(e) => updateFilters({ violations: e.target.checked })} />
          {t('logs.filter.violations')}
        </label>
        <label className="check">
          <input type="checkbox" checked={filters.system === 'true'}
            onChange={(e) => updateFilters({ system: e.target.checked })} />
          {t('logs.filter.system')}
        </label>
        <div>
          <button type="button" className="btn btn-sm" onClick={resetFilters} disabled={!hasFilter}>
            {t('logs.filter.reset')}
          </button>
        </div>
      </div>

      <div className="logs-search">
        <input className="input" value={searchText} placeholder={t('logs.search.placeholder')}
          onChange={(e) => setSearchText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && runSearch()} />
        <button type="button" className="btn" onClick={runSearch} disabled={!searchText.trim()}>{t('logs.search.run')}</button>
        {searchActive && <button type="button" className="btn" onClick={clearSearch}>{t('logs.search.clear')}</button>}
      </div>
      <div className="logs-note">{t('logs.search.limit')}</div>
      {searchError && <ErrorBanner error={searchError} />}
      {searchInfo && (
        <div className="logs-note">
          {t('logs.search.mode', { q: searchInfo.q, from: fmtDateTime(searchInfo.from), to: fmtDateTime(searchInfo.to) })}
          {searchInfo.truncated && <span className="warn"> {t('logs.search.truncated')}</span>}
        </div>
      )}

      <div className="toolbar">
        <button type="button" className={`btn${live && !searchActive ? ' btn-primary' : ''}`} onClick={toggleLive}
          disabled={searchActive} aria-pressed={live}>
          <span className={`logs-live-dot${live && !searchActive ? ' on' : ''}`} />{t('logs.live')}
        </button>
        {!live && !searchActive && <span className="logs-note">{t('logs.live.paused')}</span>}
        <span className="spacer" />
        <span className="muted">{t('logs.count', { n: rows.length })}</span>
        <span className="muted">{t('logs.export')}:</span>
        <a className="btn btn-sm" href={exportHref('ndjson')} download>{t('logs.export.ndjson')}</a>
        <a className="btn btn-sm" href={exportHref('har')} download>{t('logs.export.har')}</a>
      </div>

      <ErrorBanner error={error} onRetry={() => setReloadTick((n) => n + 1)} />

      {buffered.length > 0 && !live && (
        <button type="button" className="btn btn-primary btn-sm logs-newbtn" onClick={flushBuffered}>
          {t('logs.newRows', { n: buffered.length })}
        </button>
      )}

      <div className="logs-table" ref={scrollRef} style={{ height: 'calc(100vh - 360px)', minHeight: 280 }}>
        <div className="logs-grid logs-head">
          <span>{t('logs.col.time')}</span>
          <span>{t('logs.col.direction')}</span>
          <span>{t('logs.col.peer')}</span>
          <span>{t('logs.col.op')}</span>
          <span>{t('logs.col.decision')}</span>
          <span className="num">{t('logs.col.status')}</span>
          <span className="num">{t('logs.col.latency')}</span>
          <span className="num">{t('logs.col.size')}</span>
        </div>
        {rows.length === 0 && !loading && <div className="logs-empty">{t('common.empty')}</div>}
        <div style={{ height: virt.getTotalSize(), position: 'relative', minWidth: 980 }}>
          {items.map((vi) => {
            const r = rows[vi.index];
            if (!r) return null;
            return (
              <div
                key={r.id ?? vi.index}
                className={`logs-grid logs-row${r.id === selectedId ? ' selected' : ''}${r.system ? ' system' : ''}`}
                style={{ transform: `translateY(${vi.start}px)`, top: 0 }}
                onClick={() => setSelectedId(r.id)}
                role="row"
              >
                <span className="mono" title={fmtDateTime(r.ts)}>{fmtTime(r.ts)}</span>
                <span>{r.direction === 'egress' ? '↗ egress' : '↘ in'}</span>
                <span title={`${r.from} → ${r.to}`}>{r.from || '—'} → {r.to || '—'}</span>
                <span className="mono" title={r.op}>{r.op || '—'}</span>
                <span>{r.decision ? <Pill value={r.decision}>{r.decision}</Pill> : '—'}</span>
                <span className={`num ${statusClass(r.status)}`}>{r.status ?? '—'}</span>
                <span className="num">{fmtMs(r.latency)}</span>
                <span className="num">{fmtSize(r.size)}</span>
              </div>
            );
          })}
        </div>
        {loading && <div className="logs-empty">{t('logs.loadingMore')}</div>}
      </div>

      <EventDrawer
        runId={runId}
        eventId={selectedId}
        onClose={() => setSelectedId(null)}
        onFilterTrace={(trace) => {
          setSearchInfo(null);
          updateFilters({ trace });
          setSelectedId(null);
        }}
      />
    </section>
  );
}

// ---- event detail drawer ----

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function bodyToText(body) {
  if (body === undefined || body === null) return '';
  return typeof body === 'string' ? body : JSON.stringify(body);
}

/** Builds a curl command for an http event; masked header values stay as recorded. */
export function buildCurl(e) {
  const req = e.request || {};
  const hdrs = req.headers || {};
  const entries = Array.isArray(hdrs) ? hdrs.map((h) => [h.name, h.value]) : Object.entries(hdrs);
  const hostHeader = entries.find(([k]) => String(k).toLowerCase() === 'host')?.[1];
  const host = hostHeader || e.peer?.to || 'localhost';
  let q = req.query;
  if (q && typeof q === 'object') q = new URLSearchParams(q).toString();
  const url = `http://${host}${req.path || '/'}${q ? `?${String(q).replace(/^\?/, '')}` : ''}`;
  const parts = ['curl', '-X', req.method || 'GET', shellQuote(url)];
  for (const [k, v] of entries) {
    if (String(k).toLowerCase() === 'host') continue;
    parts.push('-H', shellQuote(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`));
  }
  const body = bodyToText(req.body);
  if (body) parts.push('--data-raw', shellQuote(body));
  return parts.join(' ');
}

function HeadersTable({ headers }) {
  const entries = Array.isArray(headers) ? headers.map((h) => [h.name, h.value]) : Object.entries(headers || {});
  if (!entries.length) return <div className="muted">{t('logs.headers.none')}</div>;
  return (
    <table className="hdrs">
      <tbody>
        {entries.map(([k, v], i) => (
          <tr key={`${k}-${i}`}>
            <td className="mono">{k}</td>
            <td className="mono">{Array.isArray(v) ? v.join(', ') : String(v)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function BodyView({ body, truncated, eventId, runId, part }) {
  const [mode, setMode] = useState('json');
  const text = bodyToText(body);
  let parsed;
  if (body !== undefined && body !== null) {
    if (typeof body === 'object') parsed = body;
    else {
      try {
        const p = JSON.parse(body);
        if (p !== null && typeof p === 'object') parsed = p;
      } catch {
        // not JSON
      }
    }
  }
  if (!text) return <div className="muted">{t('logs.body.none')}</div>;
  const effective = parsed === undefined && mode !== 'raw' ? 'raw' : mode;
  return (
    <div>
      <div className="seg" role="group">
        {[['json', 'logs.body.json'], ['pretty', 'logs.body.pretty'], ['raw', 'logs.body.raw']].map(([id, key]) => (
          <button key={id} type="button" className="btn btn-sm" aria-pressed={effective === id}
            disabled={id !== 'raw' && parsed === undefined} onClick={() => setMode(id)}>{t(key)}</button>
        ))}
        <CopyButton text={() => (parsed !== undefined ? JSON.stringify(parsed, null, 2) : text)} />
      </div>
      {effective === 'json' && <JsonView value={parsed} />}
      {effective === 'pretty' && <pre className="code">{JSON.stringify(parsed, null, 2)}</pre>}
      {effective === 'raw' && <pre className="code">{text}</pre>}
      {truncated && (
        <div className="warn">
          {t('logs.body.truncated')}{' '}
          <a href={`/api/sim/runs/${encodeURIComponent(runId)}/events/${encodeURIComponent(eventId)}/body/${part}`} download>
            {t('logs.body.download')}
          </a>
        </div>
      )}
    </div>
  );
}

function MessagePane({ side, e, runId }) {
  const m = e[side] || {};
  const part = side === 'request' ? 'request' : 'response';
  return (
    <div>
      {side === 'request' && (m.method || m.path) && (
        <div className="mono" style={{ marginBottom: 6 }}>{m.method} {m.path}{m.query ? `?${typeof m.query === 'string' ? m.query : new URLSearchParams(m.query)}` : ''}</div>
      )}
      {side === 'response' && m.status !== undefined && (
        <div style={{ marginBottom: 6 }}><span className={statusClass(m.status)}>{m.status}</span>
          {m.rpcError && <span className="muted"> · RPC {m.rpcError.code}: {m.rpcError.message}</span>}</div>
      )}
      <h3>{t('logs.headers')}</h3>
      <HeadersTable headers={m.headers} />
      <h3>{t('logs.body')}{m.bodySize !== undefined ? ` (${fmtSize(m.bodySize)})` : ''}</h3>
      <BodyView body={m.body} truncated={m.truncated} eventId={e._id} runId={runId} part={part} />
    </div>
  );
}

// Plan revisions are immutable, so a fetched plan can be cached per (run, service, revision).
const planCache = new Map();

/** The plan operation an event was decided by (its causes are not stored on the event). */
function usePlanOperation(e) {
  const [op, setOp] = useState(null);
  useEffect(() => {
    setOp(null);
    if (!e?.runId || !e.serviceId || !e.operationKey || !e.planRevision) return undefined;
    const key = `${e.runId}|${e.serviceId}|${e.planRevision}`;
    if (!planCache.has(key)) {
      planCache.set(key, apiGet(
        `/runs/${encodeURIComponent(e.runId)}/services/${encodeURIComponent(e.serviceId)}/plan`,
        { revision: e.planRevision },
      ).catch((err) => { planCache.delete(key); throw err; }));
    }
    let alive = true;
    planCache.get(key).then((plan) => {
      if (!alive) return;
      for (const proto of plan?.protocols || []) {
        if (e.protocolId && proto.protocolId !== e.protocolId) continue;
        const found = (proto.operations || []).find((o) => o.key === e.operationKey);
        if (found) { setOp(found); return; }
      }
    }, () => {});
    return () => { alive = false; };
  }, [e?.runId, e?.serviceId, e?.operationKey, e?.planRevision, e?.protocolId]);
  return op;
}

function declaredText(e) {
  const d = e.declared;
  if (d && typeof d === 'object') {
    const sel = Array.isArray(d.selectors) ? d.selectors.join(', ') : d.selector;
    return `${d.kind ?? ''} · ${sel ?? ''}${d.source ? ` (${d.source})` : ''}`;
  }
  // Events carry a boolean; only a declaration-driven decision is worth calling out.
  return e.decidedBy === 'declared' ? t('logs.dec.declaredYes') : null;
}

function DecisionPane({ e }) {
  const planOp = usePlanOperation(e);
  const causes = e.causes || e.decisionCauses || planOp?.causes || [];
  const stub = e.stub ?? e.appliedStub;
  const items = [
    [t('logs.dec.classification'), e.classification ? <Pill value={e.classification}>{e.classification}</Pill> : null],
    [t('logs.dec.decision'), e.decision ? <Pill value={e.decision}>{e.decision}</Pill> : null],
    [t('logs.dec.decidedBy'), e.decidedBy],
    [t('logs.dec.declared'), declaredText(e)],
    [t('logs.dec.reason'), e.decisionReason],
    [t('logs.dec.stub'), stub ? (typeof stub === 'object' ? <span className="mono">{JSON.stringify(stub)}</span> : String(stub)) : null],
    [t('logs.dec.plan'), e.planRevision],
    [t('logs.dec.rewrite'), e.rewrite ? <span className="mono">{e.rewrite.from} → {e.rewrite.to}</span> : null],
    [t('logs.dec.legacy'), e.legacyPath ? 'true' : null],
  ];
  return (
    <div>
      <KeyValue items={items} />
      <h3>{t('logs.dec.causes')}</h3>
      {causes.length === 0 ? <div className="muted">{t('logs.dec.noCauses')}</div> : (
        <ul className="causes">
          {causes.map((c, i) => (
            <li key={i}>
              <strong>{c.section || c.kind || c.type || c.code || '—'}</strong>
              {(c.location || c.path) && <span className="mono"> {c.location || c.path}</span>}
              {(c.detail || c.message) && <div className="muted">{c.detail || c.message}</div>}
            </li>
          ))}
        </ul>
      )}
      {Array.isArray(e.transform) && e.transform.length > 0 && (
        <>
          <h3>{t('logs.dec.transform')}</h3>
          <ul className="causes">
            {e.transform.map((x, i) => (
              <li key={i}><span className="mono">{x.path}</span> · {x.action}
                {(x.from !== undefined || x.to !== undefined) && <span className="muted"> {JSON.stringify(x.from)} → {JSON.stringify(x.to)}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function ValidationPane({ e }) {
  const list = e.validation || [];
  if (!list.length) return <div className="muted">{t('logs.val.none')}</div>;
  return (
    <ul className="causes">
      {list.map((v, i) => (
        <li key={i}>
          <Pill value={v.skipped ? 'unknown' : 'failed'}>{v.against}/{v.where}{v.skipped ? ` · ${t('logs.val.skipped')}` : ''}</Pill>
          {v.path && <span className="mono"> {v.path}</span>}
          <div className="muted">{v.message || v.reason}</div>
        </li>
      ))}
    </ul>
  );
}

function OverviewPane({ e, onFilterTrace }) {
  const items = [
    [t('logs.field.id'), <span className="mono">{e._id}</span>],
    [t('logs.field.kind'), e.kind],
    [t('logs.field.phase'), e.phase],
    [t('logs.field.service'), e.serviceId],
    [t('logs.field.direction'), e.direction],
    [t('logs.field.peer'), e.peer ? `${e.peer.from} → ${e.peer.to}` : null],
    [t('logs.field.ts'), e.ts ? fmtDateTime(e.ts) : null],
    [t('logs.field.endTs'), e.endTs ? fmtDateTime(e.endTs) : null],
    [t('logs.field.total'), e.timing?.totalMs !== undefined ? fmtMs(e.timing.totalMs) : null],
    [t('logs.field.upstream'), e.timing?.upstreamMs !== undefined ? fmtMs(e.timing.upstreamMs) : null],
    [t('logs.field.simDelay'), e.timing?.simulatedDelayMs !== undefined ? fmtMs(e.timing.simulatedDelayMs) : null],
    [t('logs.field.span'), e.spanId ? <span className="mono">{e.spanId}</span> : null],
    [t('logs.field.parentSpan'), e.parentSpanId ? <span className="mono">{e.parentSpanId}</span> : null],
    [t('logs.field.conformance'), e.conformanceRunId],
    [t('logs.field.error'), e.error ? `${e.error.code}: ${e.error.message}` : null],
  ];
  if (e.tcp) {
    items.push(
      [t('logs.tcp.bytesIn'), fmtSize(e.tcp.bytesIn)],
      [t('logs.tcp.bytesOut'), fmtSize(e.tcp.bytesOut)],
      [t('logs.tcp.duration'), fmtMs(e.tcp.durationMs)],
      [t('logs.tcp.close'), e.tcp.closeReason],
    );
  }
  return (
    <div>
      <KeyValue items={items} />
      {e.traceId && (
        <div style={{ marginTop: 10 }}>
          <span className="muted">{t('logs.field.trace')}: </span>
          <span className="mono">{e.traceId}</span>{' '}
          <button type="button" className="btn btn-sm" onClick={() => onFilterTrace(e.traceId)}>
            {t('logs.trace.filter')}
          </button>
        </div>
      )}
    </div>
  );
}

function EventDrawer({ runId, eventId, onClose, onFilterTrace }) {
  useLang();
  const [event, setEvent] = useState(null);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState('overview');

  useEffect(() => {
    if (!eventId) return undefined;
    const ac = new AbortController();
    setEvent(null);
    setError(null);
    apiGet(`/runs/${encodeURIComponent(runId)}/events/${encodeURIComponent(eventId)}`, undefined, { signal: ac.signal })
      .then(setEvent)
      .catch((err) => err.name !== 'AbortError' && setError(err));
    return () => ac.abort();
  }, [runId, eventId]);

  const tabs = useMemo(() => [
    { id: 'overview', label: t('logs.tab.overview') },
    { id: 'request', label: t('logs.tab.request') },
    { id: 'response', label: t('logs.tab.response') },
    { id: 'decision', label: t('logs.tab.decision') },
    { id: 'validation', label: `${t('logs.tab.validation')}${event?.validation?.length ? ` (${event.validation.length})` : ''}` },
    { id: 'raw', label: t('logs.tab.raw') },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [event, getLanguage()]);

  const canCurl = event && (event.kind === 'http' || event.kind === 'jsonrpc') && event.request?.method;

  return (
    <Drawer open={!!eventId} title={t('logs.drawer.title')} onClose={onClose}>
      <div className="logs-drawer">
        <ErrorBanner error={error} />
        {!event && !error && <div className="muted">{t('logs.detail.loading')}</div>}
        {event && (
          <>
            <div className="actions">
              {event.decision && <Pill value={event.decision}>{event.decision}</Pill>}
              <span className="mono">{event.operationKey || `${event.request?.method ?? ''} ${event.request?.path ?? ''}`}</span>
              <span className="spacer" style={{ flex: 1 }} />
              {canCurl && <CopyButton text={() => buildCurl(event)} label={t('logs.curl')} />}
            </div>
            <Tabs tabs={tabs} active={tab} onChange={setTab} />
            {tab === 'overview' && <OverviewPane e={event} onFilterTrace={onFilterTrace} />}
            {tab === 'request' && <MessagePane side="request" e={event} runId={runId} />}
            {tab === 'response' && <MessagePane side="response" e={event} runId={runId} />}
            {tab === 'decision' && <DecisionPane e={event} />}
            {tab === 'validation' && <ValidationPane e={event} />}
            {tab === 'raw' && (
              <div>
                <CopyButton text={() => JSON.stringify(event, null, 2)} />
                <pre className="code" style={{ maxHeight: '70vh' }}>{JSON.stringify(event, null, 2)}</pre>
              </div>
            )}
          </>
        )}
      </div>
    </Drawer>
  );
}
