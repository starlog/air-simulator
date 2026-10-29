import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { getLanguage, useLang } from '../i18n.js';
import { getJSON, apiPut, apiDelete } from '../api.js';
import { CopyButton, Drawer, EmptyState, ErrorBanner, JsonView, KeyValue, Toolbar } from '../components/ui.jsx';

/** Uploader / actor shown as text: the server stores users as { id, email }. */
const who = (u) => (u && typeof u === 'object' ? u.email ?? u.id ?? '' : u ?? '');

const L = {
  ko: {
    title: '이미지', search: '이미지 검색 (ref, id, 플랫폼)', refs: '태그', id: 'ID', platform: '플랫폼', size: '크기',
    uploader: '업로더', uploadedAt: '업로드 시각', meta: '메타데이터', total: '총 사용 용량', count: '{n}개 이미지',
    howTo: '이미지 올리는 방법', loading: '불러오는 중…', empty: '이미지가 없습니다.', untagged: '(태그 없음)',
    detail: '이미지 상세', metaPreview: '메타데이터 미리보기', labelErrors: '라벨 오류', tagHistory: '태그 이력',
    noHistory: '이력이 없습니다.', usedBy: '사용 중', runs: '실행', baselines: '베이스라인', none: '없음',
    owners: '저장소 소유자', ownersHint: '이메일을 쉼표 또는 줄바꿈으로 구분하세요.', save: '저장', saved: '저장되었습니다.',
    ownersReadOnly: '소유자 또는 관리자만 수정할 수 있습니다.', del: '삭제', confirmDel: '정말 삭제', cancel: '취소',
    lastUsed: '마지막 사용', from: '이전', by: '작업자', repo: '저장소', refresh: '새로고침',
  },
  en: {
    title: 'Images', search: 'Search images (ref, id, platform)', refs: 'Tags', id: 'ID', platform: 'Platform', size: 'Size',
    uploader: 'Uploader', uploadedAt: 'Uploaded at', meta: 'Metadata', total: 'Total storage used', count: '{n} images',
    howTo: 'How to push an image', loading: 'Loading…', empty: 'No images.', untagged: '(untagged)',
    detail: 'Image detail', metaPreview: 'Metadata preview', labelErrors: 'Label errors', tagHistory: 'Tag history',
    noHistory: 'No history.', usedBy: 'Used by', runs: 'Runs', baselines: 'Baselines', none: 'None',
    owners: 'Repository owners', ownersHint: 'Separate emails with commas or newlines.', save: 'Save', saved: 'Saved.',
    ownersReadOnly: 'Only owners or admins can edit.', del: 'Delete', confirmDel: 'Confirm delete', cancel: 'Cancel',
    lastUsed: 'Last used', from: 'Previous', by: 'By', repo: 'Repository', refresh: 'Refresh',
  },
};

const GRID = 'minmax(180px,2.4fr) 110px 110px 90px minmax(100px,1fr) 160px minmax(120px,1.2fr)';
const ROW_H = 44;

const CSS = `
.images-page { display: flex; flex-direction: column; gap: 12px; }
.images-page .img-search { flex: 1; min-width: 200px; max-width: 480px; padding: 5px 8px; background: var(--bg); color: var(--fg);
  border: 1px solid var(--line); border-radius: var(--radius); font: inherit; }
.images-page .img-total { color: var(--fg-muted); font-size: 13px; }
.images-page .img-howto { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); padding: 8px 12px;
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; }
.images-page code, .img-drawer code { font-family: var(--mono); font-size: 12px; }
.images-page .img-table { border: 1px solid var(--line); border-radius: var(--radius); overflow-x: auto; }
.images-page .img-inner { min-width: 980px; }
.images-page .img-head, .images-page .img-row { display: grid; grid-template-columns: ${GRID}; gap: 8px; align-items: center; padding: 0 10px; }
.images-page .img-head { background: var(--surface); border-bottom: 1px solid var(--line); height: 34px; font-weight: 600; font-size: 12px; color: var(--fg-muted); }
.images-page .img-scroll { max-height: 62vh; overflow-y: auto; }
.images-page .img-row { position: absolute; left: 0; right: 0; height: ${ROW_H}px; border-bottom: 1px solid var(--line); cursor: pointer; font-size: 13px; }
.images-page .img-row:hover, .images-page .img-row:focus-visible { background: var(--surface); outline: none; }
.images-page .img-row > * { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.images-page .img-mono { font-family: var(--mono); font-size: 12px; }
.img-drawer h3 { margin: 16px 0 6px; font-size: 14px; }
.img-drawer ul { margin: 0; padding-left: 18px; }
.img-drawer textarea { width: 100%; box-sizing: border-box; min-height: 70px; background: var(--bg); color: var(--fg);
  border: 1px solid var(--line); border-radius: var(--radius); font: 12px var(--mono); padding: 6px; }
.img-drawer .img-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 6px; }
.img-drawer .img-warn { color: var(--bad); }
.img-drawer .img-ok { color: var(--ok); }
`;

function fmtSize(n) {
  if (n === undefined || n === null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
}
const fmtDate = (v) => (v ? new Date(v).toLocaleString() : '—');
const refName = (r) => (typeof r === 'string' ? r : r?.ref);
const shortId = (id) => String(id || '').replace(/^sha256:/, '').slice(0, 12);

/** Repository part of a ref: strips the tag after the last path segment. */
function repoOf(ref) {
  const slash = ref.lastIndexOf('/');
  const colon = ref.indexOf(':', slash + 1);
  return colon === -1 ? ref : ref.slice(0, colon);
}

function metaSummary(m) {
  if (!m) return '—';
  const parts = [m.serverName, m.releaseVersion].filter(Boolean);
  return parts.length ? parts.join(' / ') : '—';
}

function Drawerless({ image, ref0, l, onClose, onChanged }) {
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [delError, setDelError] = useState(null);
  const refs = (image.refs || []).map(refName);
  const [selected, setSelected] = useState(ref0 || refs[0] || image._id);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setError(null);
    getJSON(`/images/${encodeURIComponent(selected)}`)
      .then((d) => alive && setDetail(d))
      .catch((e) => alive && setError(e));
    return () => { alive = false; };
  }, [selected]);

  const remove = async () => {
    setDeleting(true);
    setDelError(null);
    try {
      await apiDelete(`/images/${encodeURIComponent(selected)}`);
      onChanged();
      onClose();
    } catch (e) {
      setDelError(e);
      setConfirm(null);
    } finally {
      setDeleting(false);
    }
  };

  const d = detail || image;
  const meta = d.metadata;
  // Server metadata: a label read failure is { error: { code, message } } (readImageMetadata).
  const labelErrors = meta?.error ? [meta.error] : meta?.labelErrors || meta?.errors || [];
  const usedBy = detail?.usedBy || { runs: [], baselines: [] };
  const repo = repoOf(refs[0] || selected);

  return (
    <div className="img-drawer">
      <ErrorBanner error={error} />
      {refs.length > 1 && (
        <select value={selected} onChange={(e) => setSelected(e.target.value)} aria-label={l.refs}>
          {refs.map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
      )}
      <KeyValue items={[
        [l.refs, refs.join(', ') || l.untagged],
        [l.id, <code key="i">{d._id}</code>],
        [l.platform, d.platform],
        [l.size, fmtSize(d.sizeBytes)],
        [l.uploader, who(d.uploadedBy)],
        [l.uploadedAt, fmtDate(d.uploadedAt)],
        [l.lastUsed, fmtDate(d.lastUsedAt)],
      ]} />

      <h3>{l.metaPreview}</h3>
      {labelErrors.length > 0 && (
        <div className="error-banner" role="alert">
          <div className="grow">
            <strong>{l.labelErrors}</strong>
            <ul>{labelErrors.map((e, i) => <li key={i}>{typeof e === 'string' ? e : e.message || JSON.stringify(e)}</li>)}</ul>
          </div>
        </div>
      )}
      {meta ? <JsonView value={meta} defaultOpen={1} /> : <span>—</span>}

      <h3>{l.tagHistory}</h3>
      {(d.tagHistory || []).length === 0 ? <span>{l.noHistory}</span> : (
        <ul>
          {[...d.tagHistory].reverse().map((h, i) => (
            <li key={i}>
              <code>{h.ref}</code> · {fmtDate(h.at)} · {l.by}: {who(h.by) || '—'}
              {h.previousId ? <> · {l.from}: <code>{shortId(h.previousId)}</code></> : null}
            </li>
          ))}
        </ul>
      )}

      <h3>{l.usedBy}</h3>
      <div>{l.runs}: {usedBy.runs?.length
        ? usedBy.runs.map((r, i) => (
          <span key={r}>{i ? ', ' : ''}<a href={`#/runs/${encodeURIComponent(r)}`}>{r}</a></span>))
        : l.none}</div>
      <div>{l.baselines}: {usedBy.baselines?.length
        ? usedBy.baselines.map((b, i) => (
          <span key={b}>{i ? ', ' : ''}<a href={`#/baselines/${encodeURIComponent(b)}`}>{b}</a></span>))
        : l.none}</div>

      <OwnersEditor key={repo} repo={repo} l={l} />

      <h3>{l.del}</h3>
      <ErrorBanner error={delError} />
      <div className="img-actions">
        {confirm ? (
          <>
            <button type="button" className="btn btn-danger btn-sm" disabled={deleting} onClick={remove}>{l.confirmDel}</button>
            <button type="button" className="btn btn-sm" onClick={() => setConfirm(null)}>{l.cancel}</button>
          </>
        ) : (
          <button type="button" className="btn btn-danger btn-sm" onClick={() => setConfirm(true)}>{l.del} ({selected})</button>
        )}
      </div>
    </div>
  );
}

function OwnersEditor({ repo, l }) {
  const [owners, setOwners] = useState(null);
  const [text, setText] = useState('');
  const [me, setMe] = useState(null);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const path = `/images/repos/${encodeURIComponent(repo)}/owners`;

  useEffect(() => {
    let alive = true;
    Promise.all([getJSON(path), getJSON('/me').catch(() => null)])
      .then(([o, m]) => {
        if (!alive) return;
        setOwners(o.owners || []);
        setText((o.owners || []).join('\n'));
        setMe(m?.user || null);
      })
      .catch((e) => alive && setError(e));
    return () => { alive = false; };
  }, [path]);

  const canEdit = !!me && (me.role === 'admin' || (owners || []).includes(me.email) || (owners || []).length === 0);

  const save = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const list = text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
      const res = await apiPut(path, { owners: list });
      setOwners(res.owners || list);
      setText((res.owners || list).join('\n'));
      setSaved(true);
    } catch (e) {
      setError(e); // a 403 shows the server message
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h3>{l.owners} <code>{repo}</code></h3>
      <textarea value={text} disabled={!canEdit || busy} onChange={(e) => { setText(e.target.value); setSaved(false); }}
        aria-label={l.owners} />
      <div className="img-actions">
        <button type="button" className="btn btn-sm btn-primary" disabled={!canEdit || busy} onClick={save}>{l.save}</button>
        {!canEdit && owners && <span className="img-warn">{l.ownersReadOnly}</span>}
        {canEdit && <span>{l.ownersHint}</span>}
        {saved && <span className="img-ok">{l.saved}</span>}
      </div>
      <ErrorBanner error={error} />
    </>
  );
}

export default function ImagesPage() {
  useLang();
  const l = L[getLanguage()] || L.ko;
  const [q, setQ] = useState('');
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(null);
  const scrollRef = useRef(null);

  const load = useCallback(async (query) => {
    try {
      const res = await getJSON('/images', { q: query });
      setItems(res.items || []);
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => load(q), 250);
    return () => clearTimeout(id);
  }, [q, load]);

  const total = useMemo(() => (items || []).reduce((s, i) => s + (Number(i.sizeBytes) || 0), 0), [items]);
  const virtualizer = useVirtualizer({
    count: items?.length || 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 8,
  });

  const open = (img) => setSelected(img);

  return (
    <div className="images-page">
      <style>{CSS}</style>
      <h1>{l.title}</h1>
      <Toolbar>
        <input className="img-search" type="search" value={q} placeholder={l.search} aria-label={l.search}
          onChange={(e) => setQ(e.target.value)} />
        <button type="button" className="btn btn-sm" onClick={() => load(q)}>{l.refresh}</button>
        <span className="img-total">
          {l.total}: <strong>{fmtSize(total)}</strong>{items ? ` · ${l.count.replace('{n}', items.length)}` : ''}
        </span>
      </Toolbar>
      <div className="img-howto">
        <span>{l.howTo}:</span>
        <code>airsim image push &lt;ref&gt;</code>
        <CopyButton text="airsim image push <ref>" />
      </div>
      <ErrorBanner error={error} onRetry={() => load(q)} />
      {items === null && !error && <div>{l.loading}</div>}
      {items && items.length === 0 && <EmptyState title={l.empty} />}
      {items && items.length > 0 && (
        <div className="img-table">
          <div className="img-inner">
            <div className="img-head" role="row">
              <span>{l.refs}</span><span>{l.id}</span><span>{l.platform}</span><span>{l.size}</span>
              <span>{l.uploader}</span><span>{l.uploadedAt}</span><span>{l.meta}</span>
            </div>
            <div className="img-scroll" ref={scrollRef}>
              <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
                {virtualizer.getVirtualItems().map((v) => {
                  const img = items[v.index];
                  const refs = (img.refs || []).map(refName);
                  return (
                    <div key={img._id} className="img-row" role="row" tabIndex={0}
                      style={{ transform: `translateY(${v.start}px)` }}
                      onClick={() => open(img)}
                      onKeyDown={(e) => e.key === 'Enter' && open(img)}>
                      <span title={refs.join(', ')}>{refs.join(', ') || l.untagged}</span>
                      <span className="img-mono" title={img._id}>{shortId(img._id)}</span>
                      <span>{img.platform || '—'}</span>
                      <span>{fmtSize(img.sizeBytes)}</span>
                      <span title={who(img.uploadedBy)}>{who(img.uploadedBy) || '—'}</span>
                      <span>{fmtDate(img.uploadedAt)}</span>
                      <span title={metaSummary(img.metadata)}>{metaSummary(img.metadata)}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
      <Drawer open={!!selected} title={l.detail} onClose={() => setSelected(null)}>
        {selected && (
          <Drawerless key={selected._id} image={selected} l={l} onClose={() => setSelected(null)}
            onChanged={() => load(q)} />
        )}
      </Drawer>
    </div>
  );
}
