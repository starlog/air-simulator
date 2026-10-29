import { useCallback, useEffect, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { addMessages, getLanguage, useLang } from '../i18n.js';
import { getJSON, postJSON } from '../api.js';
import { EmptyState, ErrorBanner } from '../components/ui.jsx';

// Kept for the shell (app-routes-m3 test imports `messages`); the page strings live in L below.
export const messages = {
  ko: { 'archives.title': '아카이브', 'archives.stub': '준비 중' },
  en: { 'archives.title': 'Archives', 'archives.stub': 'Coming soon' },
};
addMessages(messages);

const ROW_HEIGHT = 72;

const L = {
  ko: {
    title: '아카이브', owner: '소유자', all: '전체', mine: '내 아카이브', loading: '불러오는 중…',
    empty: '아카이브가 없습니다.', run: 'Run', size: '크기', created: '생성', expires: '만료', never: '만료 없음',
    download: '다운로드', import: '가져오기', importing: '가져오는 중…', open: '열기', readOnly: '읽기 전용',
    restored: '복원됨', retry: '다시 시도', owned: '소유자', imported: '가져온 항목',
    events: '이벤트', metrics: '메트릭', reports: '리포트', bodies: '본문', exists: '이미 존재하는 Run입니다. 아카이브를 가져올 수 없습니다.',
    importFailed: '가져오기에 실패했습니다.',
  },
  en: {
    title: 'Archives', owner: 'Owner', all: 'All', mine: 'My archives', loading: 'Loading…',
    empty: 'No archives.', run: 'Run', size: 'Size', created: 'Created', expires: 'Expires', never: 'No expiry',
    download: 'Download', import: 'Import', importing: 'Importing…', open: 'Open', readOnly: 'Read-only',
    restored: 'Restored', retry: 'Retry', owned: 'Owner', imported: 'Imported',
    events: 'events', metrics: 'metrics', reports: 'reports', bodies: 'bodies', exists: 'This run already exists, so the archive cannot be imported.',
    importFailed: 'Import failed.',
  },
};

const CSS = `
.ar-page { display: grid; gap: 12px; min-width: 0; }
.ar-filters { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; }
.ar-filters label { display: grid; gap: 2px; font-size: 12px; color: var(--muted); }
.ar-list { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); overflow-y: auto; overflow-x: hidden; min-width: 0; }
.ar-row { position: absolute; top: 0; left: 0; right: 0; box-sizing: border-box; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; padding: 8px 12px; border-bottom: 1px solid var(--line); overflow: hidden; }
.ar-main { flex: 1 1 220px; min-width: 0; display: grid; gap: 2px; }
.ar-main a, .ar-main .ar-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ar-meta { flex: 2 1 260px; min-width: 0; display: flex; flex-wrap: wrap; gap: 0 14px; font-size: 12px; color: var(--muted); }
.ar-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.ar-badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; border: 1px solid var(--warn); color: var(--warn); }
.ar-note { font-size: 12px; color: var(--ok); }
`;

const enc = encodeURIComponent;

function fmtBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '-';
  if (v < 1024) return `${v} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i += 1; }
  return `${x.toFixed(x >= 10 ? 0 : 1)} ${units[i]}`;
}

function fmtDate(v, lang) {
  if (!v) return '-';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleString(lang === 'en' ? 'en-US' : 'ko-KR');
}

const ownerLabel = (o) => (o && typeof o === 'object' ? String(o.email ?? o.name ?? o.id ?? '') : '');

function Row({ item, l, lang, style, busy, result, onImport }) {
  const id = String(item.runId);
  return (
    <div className="ar-row" role="row" data-run-id={id} data-imported={item.imported ? 'true' : 'false'} style={style}>
      <div className="ar-main">
        {item.imported ? <a href={`#/runs/${enc(id)}`} className="mono" title={id}>{id}</a> : <span className="ar-name mono" title={id}>{id}</span>}
        {item.runName ? <span className="ar-name" style={{ color: 'var(--muted)', fontSize: 12 }}>{String(item.runName)}</span> : null}
      </div>
      <div className="ar-meta">
        <span>{l.size}: {fmtBytes(item.sizeBytes)}</span>
        <span>{l.created}: {fmtDate(item.createdAt, lang)}</span>
        <span>{l.expires}: {item.expiresAt ? fmtDate(item.expiresAt, lang) : l.never}</span>
        {ownerLabel(item.owner) ? <span>{l.owned}: {ownerLabel(item.owner)}</span> : null}
      </div>
      <div className="ar-actions">
        {item.imported ? <span className="ar-badge" data-testid="ar-readonly">{l.readOnly}</span> : null}
        {result ? <span className="ar-note">{l.restored}: {l.events} {Number(result.events) || 0}, {l.metrics} {Number(result.metrics) || 0}, {l.reports} {Number(result.reports) || 0}, {l.bodies} {Number(result.bodies) || 0}</span> : null}
        <a className="btn btn-sm" href={`/api/sim/archives/${enc(id)}`} download>{l.download}</a>
        {item.imported ? (
          <a className="btn btn-sm" href={`#/runs/${enc(id)}`}>{l.open}</a>
        ) : (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onImport(item)}>{busy ? l.importing : l.import}</button>
        )}
      </div>
    </div>
  );
}

function List({ items, l, lang, busyId, results, onImport }) {
  const parent = useRef(null);
  const rv = useVirtualizer({ count: items.length, getScrollElement: () => parent.current, estimateSize: () => ROW_HEIGHT, overscan: 8 });
  const height = Math.min(items.length * ROW_HEIGHT, 560);
  return (
    <div className="ar-list" role="table" ref={parent} style={{ height }}>
      <div style={{ height: rv.getTotalSize(), position: 'relative' }}>
        {rv.getVirtualItems().map((vi) => {
          const it = items[vi.index];
          return (
            <Row
              key={it.runId}
              item={it}
              l={l}
              lang={lang}
              busy={busyId === it.runId}
              result={results[it.runId]}
              onImport={onImport}
              style={{ height: vi.size, transform: `translateY(${vi.start}px)` }}
            />
          );
        })}
      </div>
    </div>
  );
}

export default function ArchivesPage() {
  useLang();
  const lang = getLanguage() === 'en' ? 'en' : 'ko';
  const l = L[lang];
  const [owner, setOwner] = useState('all');
  const [state, setState] = useState({ loading: true, items: [], error: null });
  const [busyId, setBusyId] = useState(null);
  const [results, setResults] = useState({});
  const [importError, setImportError] = useState(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const out = await getJSON('/archives', owner === 'me' ? { owner: 'me' } : undefined);
      if (alive.current) setState({ loading: false, items: Array.isArray(out?.items) ? out.items : [], error: null });
    } catch (error) {
      if (alive.current) setState({ loading: false, items: [], error });
    }
  }, [owner]);
  useEffect(() => { load(); }, [load]);

  const onImport = useCallback(async (item) => {
    setBusyId(item.runId);
    setImportError(null);
    try {
      const out = await postJSON(`/archives/${enc(item.runId)}/import`, {});
      if (!alive.current) return;
      setResults((r) => ({ ...r, [item.runId]: out }));
      window.location.hash = `#/runs/${enc(item.runId)}`;
    } catch (error) {
      if (!alive.current) return;
      setImportError(error?.status === 409 ? Object.assign(new Error(l.exists), { code: error.code }) : Object.assign(new Error(error?.message || l.importFailed), { code: error?.code }));
      load();
    } finally {
      if (alive.current) setBusyId(null);
    }
  }, [l, load]);

  return (
    <section className="ar-page">
      <style>{CSS}</style>
      <h2>{l.title}</h2>
      <div className="ar-filters">
        <label>
          {l.owner}
          <select aria-label={l.owner} value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="all">{l.all}</option>
            <option value="me">{l.mine}</option>
          </select>
        </label>
      </div>
      <ErrorBanner error={importError} />
      <ErrorBanner error={state.error} onRetry={load} />
      {state.loading && !state.items.length && !state.error ? <p className="empty">{l.loading}</p> : null}
      {!state.loading && !state.error && !state.items.length ? <EmptyState title={l.empty} /> : null}
      {state.items.length ? <List items={state.items} l={l} lang={lang} busyId={busyId} results={results} onImport={onImport} /> : null}
    </section>
  );
}
