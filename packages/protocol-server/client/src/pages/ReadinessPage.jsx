import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { addMessages, getLanguage, useLang } from '../i18n.js';
import { getJSON } from '../api.js';
import { EmptyState, ErrorBanner } from '../components/ui.jsx';

// Kept for the shell (app-routes-m3 test imports `messages`); the page strings live in L below.
export const messages = {
  ko: { 'readiness.title': '준비도', 'readiness.stub': '준비 중' },
  en: { 'readiness.title': 'Readiness', 'readiness.stub': 'Coming soon' },
};
addMessages(messages);

const NO_BASELINE = '(none)';
const STATES = ['verified', 'unverified', 'overridden', 'declared-pending', 'simulated', 'failed'];

const L = {
  ko: {
    title: '준비도',
    baseline: 'Baseline', protocol: '프로토콜', version: '버전', auto: '자동', latest: '기록된 최신',
    noBaseline: '(baseline 없음)', loading: '불러오는 중…', matrix: '오퍼레이션 x 모듈 매트릭스',
    operation: '오퍼레이션', module: '모듈', legend: '범례', progress: '진행률', remaining: '남은 항목',
    allDone: '모든 오퍼레이션이 검증되었습니다.', noModule: '(기록된 모듈 없음)', notRecorded: '기록 없음',
    details: '셀 상세', pick: '셀을 선택하면 상세가 표시됩니다.', state: '상태', serverName: '서버 이름',
    releaseVersion: '릴리스 버전', image: '이미지 ID', evidence: '증거', run: 'Run', report: '적합성 리포트', at: '기록 시각',
    protoRequired: '이 baseline에는 프로토콜이 여러 개 있습니다. 프로토콜을 선택하세요.', retry: '다시 시도',
    noData: '이 조건의 준비도 데이터가 없습니다.', ops: '오퍼레이션', modules: '모듈', none: '-',
    s: {
      verified: '검증됨', unverified: '미검증', overridden: '재정의됨', 'declared-pending': '선언 대기',
      simulated: '시뮬레이션', failed: '실패',
    },
  },
  en: {
    title: 'Readiness',
    baseline: 'Baseline', protocol: 'Protocol', version: 'Version', auto: 'Auto', latest: 'Latest recorded',
    noBaseline: '(no baseline)', loading: 'Loading…', matrix: 'Operation x module matrix',
    operation: 'Operation', module: 'Module', legend: 'Legend', progress: 'Progress', remaining: 'Remaining',
    allDone: 'Every operation is verified.', noModule: '(no module recorded)', notRecorded: 'Not recorded',
    details: 'Cell details', pick: 'Select a cell to see its details.', state: 'State', serverName: 'Server name',
    releaseVersion: 'Release version', image: 'Image ID', evidence: 'Evidence', run: 'Run', report: 'Conformance report', at: 'Recorded at',
    protoRequired: 'This baseline has several protocols. Select a protocol.', retry: 'Retry',
    noData: 'No readiness data for these filters.', ops: 'Operations', modules: 'Modules', none: '-',
    s: {
      verified: 'Verified', unverified: 'Unverified', overridden: 'Overridden', 'declared-pending': 'Declared pending',
      simulated: 'Simulated', failed: 'Failed',
    },
  },
};

const CSS = `
.rd-page { display: grid; gap: 12px; min-width: 0; }
.rd-filters { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; }
.rd-filters label { display: grid; gap: 2px; font-size: 12px; color: var(--muted); min-width: 0; }
.rd-filters select { max-width: 100%; }
.rd-grid { display: grid; gap: 12px; grid-template-columns: minmax(0, 3fr) minmax(240px, 1fr); align-items: start; }
@media (max-width: 900px) { .rd-grid { grid-template-columns: minmax(0, 1fr); } }
.rd-card { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); padding: 12px; display: grid; gap: 8px; min-width: 0; }
.rd-card h3 { margin: 0; font-size: 15px; }
.rd-bar { height: 12px; border-radius: 6px; background: var(--bg); border: 1px solid var(--line); overflow: hidden; }
.rd-bar > div { height: 100%; background: var(--ok); }
.rd-legend { display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: 12px; }
.rd-legend span { display: inline-flex; align-items: center; gap: 4px; }
.rd-sw { display: inline-block; width: 12px; height: 12px; border-radius: 3px; background: var(--rd-c); border: 1px solid color-mix(in srgb, var(--rd-c) 60%, #000); }
.rd-s-verified { --rd-c: var(--ok); }
.rd-s-unverified { --rd-c: var(--warn); }
.rd-s-overridden { --rd-c: var(--decision-simulate); }
.rd-s-declared-pending { --rd-c: var(--accent); }
.rd-s-simulated { --rd-c: var(--decision-passthrough); }
.rd-s-failed { --rd-c: var(--bad); }
.rd-matrix { border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); overflow: auto; max-height: 560px; }
.rd-row { display: grid; align-items: stretch; border-bottom: 1px solid var(--line); }
.rd-head { position: sticky; top: 0; background: var(--surface); z-index: 1; font-weight: 600; font-size: 12px; }
.rd-op { padding: 4px 8px; font-family: var(--mono); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-mod { padding: 4px 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: center; }
.rd-cell { margin: 3px; border: 1px solid color-mix(in srgb, var(--rd-c, var(--line)) 60%, transparent); border-radius: 4px; cursor: pointer;
  background: color-mix(in srgb, var(--rd-c, var(--line)) 28%, transparent); color: var(--fg); font-size: 11px; padding: 0 4px; min-height: 24px; }
.rd-cell.sel { outline: 2px solid var(--accent); }
.rd-empty { color: var(--muted); text-align: center; padding: 4px; }
.rd-remaining { height: 240px; overflow: auto; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
.rd-rem { display: flex; gap: 8px; align-items: center; padding: 2px 8px; cursor: pointer; font-size: 12px; width: 100%; border: 0; background: transparent; color: var(--fg); text-align: left; }
.rd-rem span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 10px; margin: 0; font-size: 13px; }
.rd-kv dt { color: var(--muted); } .rd-kv dd { margin: 0; overflow-wrap: anywhere; }
.rd-cands { display: flex; flex-wrap: wrap; gap: 6px; }
`;

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const fmtDate = (v) => {
  if (!v) return '-';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? str(v) : d.toLocaleString();
};
const enc = encodeURIComponent;

/** Colour swatch + label of a state. */
function StateTag({ state, l }) {
  const s = STATES.includes(state) ? state : 'simulated';
  return <span className={`rd-s-${s}`}><span className="rd-sw" /> {l.s[s] || str(state)}</span>;
}

function Matrix({ data, l, selected, onSelect }) {
  const parent = useRef(null);
  const modules = data.modules;
  const byKey = useMemo(() => {
    const m = new Map();
    for (const c of data.cells) m.set(`${c.operation}\u0000${c.serviceId}`, c);
    return m;
  }, [data.cells]);
  const rv = useVirtualizer({ count: data.operations.length, getScrollElement: () => parent.current, estimateSize: () => 32, overscan: 10 });
  const cols = `minmax(200px, 2fr) repeat(${Math.max(1, modules.length)}, minmax(110px, 1fr))`;
  const minWidth = 200 + Math.max(1, modules.length) * 110;
  return (
    <div className="rd-matrix" ref={parent} role="table" aria-label={l.matrix}>
      <div style={{ minWidth }}>
        <div className="rd-row rd-head" role="row" style={{ gridTemplateColumns: cols }}>
          <div className="rd-op" role="columnheader">{l.operation}</div>
          {modules.length === 0 && <div className="rd-mod" role="columnheader">{l.noModule}</div>}
          {modules.map((m) => <div className="rd-mod" role="columnheader" key={m} title={m}>{m}</div>)}
        </div>
        <div style={{ height: rv.getTotalSize(), position: 'relative' }}>
          {rv.getVirtualItems().map((vi) => {
            const op = data.operations[vi.index];
            return (
              <div
                key={op}
                className="rd-row"
                role="row"
                style={{ gridTemplateColumns: cols, position: 'absolute', top: 0, left: 0, right: 0, height: vi.size, transform: `translateY(${vi.start}px)` }}
              >
                <div className="rd-op" role="rowheader" title={op}>{op}</div>
                {modules.length === 0 && <div className="rd-empty">{l.notRecorded}</div>}
                {modules.map((m) => {
                  const c = byKey.get(`${op}\u0000${m}`);
                  if (!c) return <div className="rd-empty" key={m} title={l.notRecorded}>{l.none}</div>;
                  const isSel = selected && selected.operation === op && selected.serviceId === m;
                  const st = STATES.includes(c.state) ? c.state : 'simulated';
                  return (
                    <button
                      type="button"
                      key={m}
                      className={`rd-cell rd-s-${st}${isSel ? ' sel' : ''}`}
                      data-state={st}
                      title={`${op} / ${m}: ${l.s[st]}`}
                      onClick={() => onSelect({ operation: op, serviceId: m })}
                    >
                      {l.s[st]}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function CellDetails({ cell, l }) {
  if (!cell) return <p className="empty">{l.pick}</p>;
  const ev = cell.evidence || {};
  const runId = str(ev.runId);
  const reportId = str(ev.reportId);
  return (
    <dl className="rd-kv" data-testid="rd-details">
      <dt>{l.operation}</dt><dd><code>{cell.operation}</code></dd>
      <dt>{l.module}</dt><dd>{cell.serviceId}</dd>
      <dt>{l.state}</dt><dd><StateTag state={cell.state} l={l} /></dd>
      <dt>{l.serverName}</dt><dd>{str(cell.serverName) || '-'}</dd>
      <dt>{l.releaseVersion}</dt><dd>{str(cell.releaseVersion) || '-'}</dd>
      <dt>{l.image}</dt>
      <dd>{cell.imageId ? <a href="#/images" title={str(cell.imageId)}><code>{str(cell.imageId)}</code></a> : '-'}</dd>
      <dt>{l.evidence}: {l.run}</dt>
      <dd>{runId ? <a href={`#/runs/${enc(runId)}`}>{runId}</a> : '-'}</dd>
      <dt>{l.evidence}: {l.report}</dt>
      <dd>{runId && reportId ? <a href={`#/runs/${enc(runId)}/conformance/${enc(reportId)}`}>{reportId}</a> : '-'}</dd>
      <dt>{l.at}</dt><dd>{fmtDate(ev.at)}</dd>
    </dl>
  );
}

function Remaining({ items, l, onSelect }) {
  const parent = useRef(null);
  const rv = useVirtualizer({ count: items.length, getScrollElement: () => parent.current, estimateSize: () => 26, overscan: 10 });
  if (!items.length) return <p className="rd-empty">{l.allDone}</p>;
  return (
    <div className="rd-remaining" ref={parent} style={{ height: 240 }}>
      <div style={{ height: rv.getTotalSize(), position: 'relative' }}>
        {rv.getVirtualItems().map((vi) => {
          const it = items[vi.index];
          return (
            <button
              type="button"
              key={`${it.operation}\u0000${it.serviceId ?? ''}`}
              className="rd-rem"
              style={{ position: 'absolute', top: 0, left: 0, height: vi.size, transform: `translateY(${vi.start}px)` }}
              onClick={() => it.serviceId && onSelect({ operation: it.operation, serviceId: it.serviceId })}
            >
              <span className="mono" title={it.operation}>{it.operation}</span>
              <span style={{ color: 'var(--muted)' }}>{it.serviceId ?? l.noModule}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default function ReadinessPage() {
  useLang();
  const l = L[getLanguage()] || L.ko;
  const [baselines, setBaselines] = useState([]);
  const [protocols, setProtocols] = useState([]);
  const [versions, setVersions] = useState([]);
  const [sel, setSel] = useState({ baseline: NO_BASELINE, protocol: '', version: '' });
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [cellSel, setCellSel] = useState(null);
  const seq = useRef(0);

  useEffect(() => {
    let alive = true;
    getJSON('/baselines').then((r) => alive && setBaselines(Array.isArray(r?.items) ? r.items : [])).catch(() => {});
    getJSON('/catalog/protocols').then((r) => alive && setProtocols(Array.isArray(r) ? r : [])).catch(() => {});
    return () => { alive = false; };
  }, []);

  const load = useCallback(async () => {
    const my = ++seq.current;
    setLoading(true);
    try {
      const res = await getJSON('/readiness', { baseline: sel.baseline, protocol: sel.protocol, version: sel.version });
      if (my !== seq.current) return;
      setData(res);
      setError(null);
    } catch (e) {
      if (my !== seq.current) return;
      setData(null);
      setError(e);
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [sel]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { setCellSel(null); }, [data]);

  const protocolId = sel.protocol || data?.protocol?.id || '';
  useEffect(() => {
    if (!protocolId) { setVersions([]); return undefined; }
    let alive = true;
    getJSON(`/catalog/protocols/${enc(protocolId)}/versions`)
      .then((r) => alive && setVersions(Array.isArray(r) ? r : []))
      .catch(() => alive && setVersions([]));
    return () => { alive = false; };
  }, [protocolId]);

  const protoOptions = useMemo(() => {
    const out = protocols.map((p) => ({ id: str(p._id ?? p.id), name: str(p.name) })).filter((p) => p.id);
    if (data?.protocol?.id && !out.some((p) => p.id === data.protocol.id)) out.push({ id: data.protocol.id, name: str(data.protocol.name) });
    return out;
  }, [protocols, data]);
  const versionOptions = useMemo(() => {
    const out = versions.map((v) => str(v.version)).filter(Boolean);
    if (data?.protocol?.version && !out.includes(data.protocol.version)) out.push(data.protocol.version);
    return out;
  }, [versions, data]);
  const baselineOptions = useMemo(() => {
    const names = baselines.map((b) => str(b.name)).filter(Boolean);
    if (!names.includes(sel.baseline) && sel.baseline !== NO_BASELINE) names.push(sel.baseline);
    return names;
  }, [baselines, sel.baseline]);

  const cell = useMemo(
    () => (cellSel && data ? data.cells.find((c) => c.operation === cellSel.operation && c.serviceId === cellSel.serviceId) || null : null),
    [cellSel, data],
  );
  const candidates = error?.code === 'protocol-required' && Array.isArray(error.body?.candidates) ? error.body.candidates : null;
  const total = data?.progress?.total || 0;
  const verified = data?.progress?.verified || 0;
  const pct = total ? Math.round((verified / total) * 100) : 0;

  return (
    <section className="rd-page">
      <style>{CSS}</style>
      <h2>{l.title}</h2>
      <div className="rd-filters">
        <label>
          {l.baseline}
          <select className="input" aria-label={l.baseline} value={sel.baseline} onChange={(e) => setSel({ baseline: e.target.value, protocol: '', version: '' })}>
            <option value={NO_BASELINE}>{l.noBaseline}</option>
            {baselineOptions.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <label>
          {l.protocol}
          <select className="input" aria-label={l.protocol} value={protocolId} onChange={(e) => setSel({ ...sel, protocol: e.target.value, version: '' })}>
            {!protocolId && <option value="">{l.auto}</option>}
            {protoOptions.map((p) => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
          </select>
        </label>
        <label>
          {l.version}
          <select className="input" aria-label={l.version} value={sel.version || data?.protocol?.version || ''} onChange={(e) => setSel({ ...sel, protocol: protocolId, version: e.target.value })}>
            {!(sel.version || data?.protocol?.version) && <option value="">{l.latest}</option>}
            {versionOptions.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
        <button type="button" className="btn btn-sm" onClick={load}>{l.retry}</button>
      </div>

      {loading && !data && <p className="empty">{l.loading}</p>}
      {candidates ? (
        <div className="rd-card" role="alert">
          <div>{l.protoRequired}</div>
          <div className="rd-cands">
            {candidates.map((c) => (
              <button type="button" className="btn btn-sm" key={str(c.id)} onClick={() => setSel({ ...sel, protocol: str(c.id), version: '' })}>
                {str(c.name) || str(c.id)}
              </button>
            ))}
          </div>
        </div>
      ) : error && error.status === 404 ? (
        <EmptyState title={l.noData}><div>{error.message}</div></EmptyState>
      ) : error ? (
        <ErrorBanner error={error} onRetry={load} />
      ) : null}

      {data && (
        <div className="rd-grid">
          <div className="rd-card">
            <h3>{l.matrix}</h3>
            <div className="rd-legend" aria-label={l.legend}>
              {STATES.map((s) => <span key={s} className={`rd-s-${s}`}><span className="rd-sw" />{l.s[s]}</span>)}
            </div>
            {data.operations.length === 0
              ? <p className="rd-empty">{l.noData}</p>
              : <Matrix data={data} l={l} selected={cellSel} onSelect={setCellSel} />}
          </div>
          <div style={{ display: 'grid', gap: 12, minWidth: 0 }}>
            <div className="rd-card">
              <h3>{l.progress}</h3>
              <div className="rd-bar" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={verified}>
                <div style={{ width: `${pct}%` }} />
              </div>
              <div data-testid="rd-progress">{verified} / {total} ({pct}%)</div>
              <div style={{ color: 'var(--muted)', fontSize: 12 }}>
                {l.ops} {data.operations.length} · {l.modules} {data.modules.length}
              </div>
            </div>
            <div className="rd-card">
              <h3>{l.details}</h3>
              <CellDetails cell={cell} l={l} />
            </div>
            <div className="rd-card">
              <h3>{l.remaining} ({data.remaining.length})</h3>
              <Remaining items={data.remaining} l={l} onSelect={setCellSel} />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
