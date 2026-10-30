import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { getLanguage, useLang } from '../i18n.js';
import { getJSON, postJSON, request, ApiError } from '../api.js';
import { EmptyState, ErrorBanner, JsonView, Pill } from '../components/ui.jsx';

const L = {
  ko: {
    title: 'Baseline', create: '새 Baseline', name: '이름', description: '설명', yaml: 'YAML 구성', createBtn: '생성',
    maintainers: '관리자', latest: '최신 리비전', updated: '수정', none: 'Baseline이 없습니다.', back: '목록으로',
    validate: '검증', preview: '계획 미리보기', save: '저장', note: '변경 메모', valid: '유효한 구성입니다.', invalid: '구성 오류',
    revisions: '리비전', view: '보기', viewing: '리비전 {r} 보는 중 (읽기 전용 복사본을 편집기로 불러오기)', load: '편집기로 불러오기',
    maintEdit: '관리자 편집 (쉼표로 구분한 이메일)', saveMaint: '관리자 저장', run: '이 baseline으로 Run 시작', vars: '변수',
    noVars: '변수가 없습니다.', required: '필수', images: '서비스별 이미지 덮어쓰기', imagesHint: '서비스 ID와 이미지 참조 (비우면 baseline 값 사용)',
    addImage: '서비스 추가', svc: '서비스 ID', img: '이미지', pin: '기록된 이미지 ID로 고정 (pin)', start: 'Run 시작', warnings: '경고',
    proceed: 'Run 보기', forbidden: '권한이 없습니다. 이 baseline의 관리자만 저장할 수 있습니다.', saved: '저장됨: 리비전 {r}',
    revision: '리비전', lines: '줄', localRef: '로컬 파일 참조는 baseline에서 사용할 수 없습니다.', previewing: '계획 미리보기',
    op: '서비스', decisions: '오퍼레이션', loading: '불러오는 중…', maintSaved: '관리자 저장됨', author: '작성자',
    compare: '리비전 비교', compareHide: '비교 닫기', from: '기준 리비전', to: '대상 리비전', unified: '통합', sideBySide: '나란히',
    noChanges: '두 리비전이 동일합니다.', diffLoading: '비교 중…', added: '추가', removed: '삭제', masked: '비밀 값은 관리자가 아니면 마스킹됩니다.',
    notify: '알림', notifyHint: 'Baseline이 변경되면 알림을 보낼 Slack 수신 웹훅입니다 (https URL).',
    webhook: 'Slack 웹훅 URL', webhookNone: '설정된 웹훅이 없습니다.', webhookMasked: '웹훅은 숨겨져 있습니다. 관리자만 보고 변경할 수 있습니다.',
    notifySave: '웹훅 저장', notifyClear: '웹훅 제거', notifySaved: '웹훅이 저장되었습니다', notifyCleared: '웹훅이 제거되었습니다',
    notifyForbidden: '권한이 없습니다. 이 baseline의 관리자만 알림을 변경할 수 있습니다.',
  },
  en: {
    title: 'Baselines', create: 'New baseline', name: 'Name', description: 'Description', yaml: 'YAML config', createBtn: 'Create',
    maintainers: 'Maintainers', latest: 'Latest revision', updated: 'Updated', none: 'No baselines.', back: 'Back to list',
    validate: 'Validate', preview: 'Preview plan', save: 'Save', note: 'Change note', valid: 'Config is valid.', invalid: 'Config errors',
    revisions: 'Revisions', view: 'View', viewing: 'Viewing revision {r}', load: 'Load into editor',
    maintEdit: 'Edit maintainers (comma-separated emails)', saveMaint: 'Save maintainers', run: 'Start a Run from this baseline', vars: 'Variables',
    noVars: 'No variables.', required: 'required', images: 'Per-service image overlay', imagesHint: 'Service id and image ref (empty uses the baseline value)',
    addImage: 'Add service', svc: 'Service id', img: 'Image', pin: 'Pin to recorded image ids', start: 'Start Run', warnings: 'Warnings',
    proceed: 'Open Run', forbidden: 'Forbidden. Only maintainers of this baseline can save.', saved: 'Saved: revision {r}',
    revision: 'Revision', lines: 'lines', localRef: 'Local file references are not allowed in baselines.', previewing: 'Plan preview',
    op: 'Service', decisions: 'Operations', loading: 'Loading…', maintSaved: 'Maintainers saved', author: 'Author',
    compare: 'Compare revisions', compareHide: 'Close compare', from: 'From revision', to: 'To revision', unified: 'Unified', sideBySide: 'Side by side',
    noChanges: 'The two revisions are identical.', diffLoading: 'Comparing…', added: 'added', removed: 'removed', masked: 'Secret values are masked unless you are a maintainer.',
    notify: 'Notifications', notifyHint: 'Slack incoming webhook that is notified when this baseline changes (https URL).',
    webhook: 'Slack webhook URL', webhookNone: 'No webhook is set.', webhookMasked: 'The webhook is hidden. Only maintainers can see and change it.',
    notifySave: 'Save webhook', notifyClear: 'Remove webhook', notifySaved: 'Webhook saved', notifyCleared: 'Webhook removed',
    notifyForbidden: 'Forbidden. Only admins and maintainers of this baseline can change notifications.',
  },
};

const CSS = `
.bl-page { display: grid; gap: 16px; }
.bl-grid { display: grid; gap: 16px; grid-template-columns: minmax(0, 2fr) minmax(260px, 1fr); }
@media (max-width: 900px) { .bl-grid { grid-template-columns: minmax(0, 1fr); } }
.bl-card { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); padding: 12px; display: grid; gap: 8px; min-width: 0; }
.bl-card h3 { margin: 0; font-size: 15px; }
.bl-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.bl-editor { display: flex; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); height: 420px; overflow: hidden; }
.bl-gutter { font-family: var(--mono); font-size: 12px; line-height: 18px; padding: 8px 6px; text-align: right; color: var(--muted);
  background: var(--surface); border-right: 1px solid var(--line); overflow: hidden; user-select: none; min-width: 40px; white-space: pre; }
.bl-text { flex: 1; font-family: var(--mono); font-size: 12px; line-height: 18px; padding: 8px; border: 0; resize: none; background: var(--bg);
  color: var(--fg); white-space: pre; overflow: auto; outline: none; min-width: 0; }
.bl-list { height: 360px; overflow: auto; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
.bl-msg-ok { color: var(--ok); } .bl-msg-err { color: var(--error); }
.bl-warn { border: 1px solid var(--warn); border-radius: var(--radius); padding: 6px 10px; color: var(--warn); }
.bl-vrow { display: grid; grid-template-columns: minmax(80px, 160px) 1fr; gap: 8px; align-items: center; }
.bl-errlist { margin: 0; padding-left: 18px; }
.bl-link { cursor: pointer; }
.bl-diff { height: 320px; overflow: auto; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); font-family: var(--mono); font-size: 12px; }
.bl-diff-row { position: absolute; left: 0; right: 0; display: grid; line-height: 18px; white-space: pre; }
.bl-diff-row.uni { grid-template-columns: 20px minmax(0, 1fr); }
.bl-diff-row.side { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.bl-diff-cell { padding: 0 6px; overflow: hidden; text-overflow: ellipsis; }
.bl-diff-cell.add { background: color-mix(in srgb, var(--ok) 18%, transparent); }
.bl-diff-cell.del { background: color-mix(in srgb, var(--error) 18%, transparent); }
.bl-diff-cell + .bl-diff-cell { border-left: 1px solid var(--line); }
.bl-sel { max-width: 100%; }
`;

const VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}/g;

/** Finds every ${VAR} / ${VAR:-default} in YAML text. */
export function findVariables(text) {
  const out = new Map();
  for (const m of String(text || '').matchAll(VAR_RE)) {
    const prev = out.get(m[1]);
    if (!prev || (prev.default === undefined && m[2] !== undefined)) out.set(m[1], { name: m[1], default: m[2] });
  }
  return [...out.values()];
}

function substitute(text, values) {
  return String(text || '').replace(VAR_RE, (all, name, def) => {
    const v = values[name];
    if (v !== undefined && v !== '') return v;
    return def !== undefined ? def : all;
  });
}

const fmtDate = (v) => (v ? new Date(v).toLocaleString() : '-');
const tpl = (s, o) => s.replace(/\{(\w+)\}/g, (_, k) => o[k]);

function CodeEditor({ value, onChange, readOnly }) {
  const gutter = useRef(null);
  const count = Math.max(1, String(value).split('\n').length);
  const nums = useMemo(() => Array.from({ length: count }, (_, i) => i + 1).join('\n'), [count]);
  return (
    <div className="bl-editor">
      <div className="bl-gutter" ref={gutter} aria-hidden="true">{nums}</div>
      <textarea
        className="bl-text"
        spellCheck={false}
        wrap="off"
        value={value}
        readOnly={readOnly}
        onChange={(e) => onChange?.(e.target.value)}
        onScroll={(e) => { if (gutter.current) gutter.current.scrollTop = e.target.scrollTop; }}
      />
    </div>
  );
}

function ErrorList({ error, l }) {
  if (!error) return null;
  const errs = error.errors || error.body?.errors;
  return (
    <div className="bl-msg-err">
      <div>{error.status === 403 ? l.forbidden : error.message}</div>
      {Array.isArray(errs) && errs.length > 0 && (
        <ul className="bl-errlist">
          {errs.map((e, i) => <li key={i}>{typeof e === 'string' ? e : `${e.path ? `${e.path}: ` : ''}${e.message}`}</li>)}
        </ul>
      )}
    </div>
  );
}

function BaselineList({ l }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [form, setForm] = useState({ name: '', description: '', config: 'name: example\nservices: []\n' });
  const [createError, setCreateError] = useState(null);
  const [busy, setBusy] = useState(false);
  const parent = useRef(null);

  const load = useCallback(async () => {
    try {
      const res = await getJSON('/baselines');
      setItems(res.items || []);
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const rv = useVirtualizer({ count: items?.length || 0, getScrollElement: () => parent.current, estimateSize: () => 40, overscan: 8 });

  const submit = async (ev) => {
    ev.preventDefault();
    setBusy(true);
    setCreateError(null);
    try {
      const res = await postJSON('/baselines', { name: form.name.trim(), description: form.description, config: form.config });
      window.location.hash = `#/baselines/${encodeURIComponent(res.name)}`;
    } catch (e) {
      setCreateError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bl-grid">
      <div className="bl-card">
        <h3>{l.title}</h3>
        {error && <ErrorBanner error={error} onRetry={load} />}
        {items && items.length === 0 && <EmptyState title={l.none} />}
        {items && items.length > 0 && (
          <div className="bl-list" ref={parent}>
            <div style={{ height: rv.getTotalSize(), position: 'relative' }}>
              {rv.getVirtualItems().map((vi) => {
                const b = items[vi.index];
                return (
                  <div key={b.name} style={{ position: 'absolute', top: 0, left: 0, right: 0, height: vi.size, transform: `translateY(${vi.start}px)`,
                    borderBottom: '1px solid var(--line)', padding: '4px 10px', overflow: 'hidden' }}>
                    <a href={`#/baselines/${encodeURIComponent(b.name)}`}><b>{b.name}</b></a>{' '}
                    <Pill>{`r${b.latestRevision}`}</Pill>
                    <div style={{ color: 'var(--muted)', fontSize: 12, whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }}>
                      {b.description || ''} · {l.maintainers}: {(b.maintainers || []).join(', ')} · {fmtDate(b.updatedAt)}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
      <form className="bl-card" onSubmit={submit}>
        <h3>{l.create}</h3>
        <input className="input" placeholder={l.name} required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <input className="input" placeholder={l.description} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        <CodeEditor value={form.config} onChange={(config) => setForm({ ...form, config })} />
        <ErrorList error={createError} l={l} />
        <div><button className="btn btn-primary" disabled={busy || !form.name.trim()}>{l.createBtn}</button></div>
      </form>
    </div>
  );
}

function PreviewView({ data, l }) {
  return (
    <div className="bl-card">
      <h3>{l.previewing}</h3>
      {(data.warnings || []).map((w, i) => <div key={i} className="bl-warn">{w.message || String(w)}</div>)}
      {(data.services || []).map((s) => (
        <details key={s.serviceId}>
          <summary><b>{s.serviceId}</b> {s.image ? <code>{typeof s.image === 'object' ? s.image.ref ?? s.image.id : s.image}</code> : null} · {l.decisions}: {(s.operations || []).length}</summary>
          <JsonView value={s} defaultOpen={1} />
        </details>
      ))}
    </div>
  );
}

function RunForm({ detail, l, name }) {
  const vars = useMemo(() => findVariables(detail.config), [detail.config]);
  const [values, setValues] = useState({});
  const [images, setImages] = useState([]);
  const [pin, setPin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);

  useEffect(() => {
    const init = {};
    for (const v of vars) init[v.name] = v.default ?? '';
    setValues(init);
  }, [vars]);

  const start = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const set = {};
      for (const v of vars) if (values[v.name] !== undefined && values[v.name] !== '') set[v.name] = values[v.name];
      const imgs = {};
      for (const r of images) if (r.svc.trim() && r.img.trim()) imgs[r.svc.trim()] = r.img.trim();
      const body = { baseline: `${name}@${detail.revision}`, set, pin };
      if (Object.keys(imgs).length) body.overlay = { images: imgs };
      const res = await postJSON('/runs', body);
      if ((res.warnings || []).length) setResult(res);
      else window.location.hash = `#/runs/${encodeURIComponent(res.runId)}`;
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const setImg = (i, patch) => setImages(images.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="bl-card">
      <h3>{l.run} (r{detail.revision})</h3>
      <b>{l.vars}</b>
      {vars.length === 0 && <span style={{ color: 'var(--muted)' }}>{l.noVars}</span>}
      {vars.map((v) => (
        <label key={v.name} className="bl-vrow">
          <code>{v.name}{v.default === undefined ? ` (${l.required})` : ''}</code>
          <input className="input" value={values[v.name] ?? ''} onChange={(e) => setValues({ ...values, [v.name]: e.target.value })} />
        </label>
      ))}
      <b>{l.images}</b>
      <span style={{ color: 'var(--muted)', fontSize: 12 }}>{l.imagesHint}</span>
      {images.map((r, i) => (
        <div key={i} className="bl-row">
          <input className="input" style={{ flex: 1, minWidth: 100 }} placeholder={l.svc} value={r.svc} onChange={(e) => setImg(i, { svc: e.target.value })} />
          <input className="input" style={{ flex: 2, minWidth: 140 }} placeholder={l.img} value={r.img} onChange={(e) => setImg(i, { img: e.target.value })} />
          <button type="button" className="btn btn-sm" onClick={() => setImages(images.filter((_, j) => j !== i))}>×</button>
        </div>
      ))}
      <div><button type="button" className="btn btn-sm" onClick={() => setImages([...images, { svc: '', img: '' }])}>{l.addImage}</button></div>
      <label className="bl-row"><input type="checkbox" checked={pin} onChange={(e) => setPin(e.target.checked)} /> {l.pin}</label>
      <ErrorList error={error && (error.code === 'config-invalid' || error.errors ? error : error)} l={l} />
      {result && (
        <div style={{ display: 'grid', gap: 6 }}>
          <b>{l.warnings}</b>
          {result.warnings.map((w, i) => <div key={i} className="bl-warn">{w.message}</div>)}
          <div><a className="btn btn-primary" href={`#/runs/${encodeURIComponent(result.runId)}`}>{l.proceed}</a></div>
        </div>
      )}
      {!result && <div><button className="btn btn-primary" disabled={busy} onClick={start}>{l.start}</button></div>}
    </div>
  );
}

/** Pairs consecutive -/+ runs of a unified line diff into side-by-side rows. */
export function toSideBySide(lines) {
  const rows = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].op === ' ') { rows.push({ left: lines[i], right: lines[i] }); i += 1; continue; }
    const dels = [];
    const adds = [];
    while (i < lines.length && lines[i].op !== ' ') { (lines[i].op === '-' ? dels : adds).push(lines[i]); i += 1; }
    for (let k = 0; k < Math.max(dels.length, adds.length); k += 1) rows.push({ left: dels[k] || null, right: adds[k] || null });
  }
  return rows;
}

const cls = (op) => (op === '+' ? 'add' : op === '-' ? 'del' : '');

function DiffView({ lines, mode, l }) {
  const parent = useRef(null);
  const rows = useMemo(() => (mode === 'side' ? toSideBySide(lines) : lines), [lines, mode]);
  const rv = useVirtualizer({ count: rows.length, getScrollElement: () => parent.current, estimateSize: () => 18, overscan: 20 });
  return (
    <div className="bl-diff" ref={parent} data-testid="bl-diff" data-mode={mode}>
      <div style={{ height: rv.getTotalSize(), position: 'relative' }}>
        {rv.getVirtualItems().map((vi) => {
          const row = rows[vi.index];
          const style = { height: vi.size, transform: `translateY(${vi.start}px)`, top: 0 };
          if (mode === 'side') {
            return (
              <div key={vi.index} className="bl-diff-row side" style={style}>
                <div className={`bl-diff-cell ${row.left ? cls(row.left.op) : ''}`}>{row.left ? row.left.text : ''}</div>
                <div className={`bl-diff-cell ${row.right ? cls(row.right.op) : ''}`}>{row.right ? row.right.text : ''}</div>
              </div>
            );
          }
          return (
            <div key={vi.index} className="bl-diff-row uni" style={style} data-op={row.op}>
              <div className={`bl-diff-cell ${cls(row.op)}`} aria-hidden="true">{row.op === ' ' ? '' : row.op}</div>
              <div className={`bl-diff-cell ${cls(row.op)}`}>{row.text}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function RevisionDiff({ name, l, fallback }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [mode, setMode] = useState('unified');
  const [diff, setDiff] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  const toggle = async () => {
    if (open) { setOpen(false); return; }
    setOpen(true);
    if (items) return;
    let list;
    try {
      const res = await getJSON(`/baselines/${encodeURIComponent(name)}/revisions`);
      list = Array.isArray(res?.items) ? res.items : [];
    } catch (e) {
      setError(e);
      list = fallback.map((r) => ({ revision: r })).reverse();
    }
    setItems(list);
    if (list.length >= 2) {
      setFrom(String(list[list.length - 2].revision));
      setTo(String(list[list.length - 1].revision));
    }
  };

  useEffect(() => {
    if (!open || !from || !to) return undefined;
    let dead = false;
    setLoading(true);
    setError(null);
    getJSON(`/baselines/${encodeURIComponent(name)}/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)
      .then((d) => { if (!dead) setDiff(d); })
      .catch((e) => { if (!dead) { setDiff(null); setError(e); } })
      .finally(() => { if (!dead) setLoading(false); });
    return () => { dead = true; };
  }, [open, name, from, to]);

  const label = (r) => `r${r.revision}${r.note ? ` · ${r.note}` : ''}${r.author ? ` · ${typeof r.author === 'string' ? r.author : r.author.email || ''}` : ''}`;
  const lines = diff?.lines || [];
  const changed = lines.some((x) => x.op !== ' ');
  const stats = { add: lines.filter((x) => x.op === '+').length, del: lines.filter((x) => x.op === '-').length };

  return (
    <div className="bl-card" data-testid="bl-compare">
      <div className="bl-row">
        <h3 style={{ flex: 1 }}>{l.compare}</h3>
        <button type="button" className="btn btn-sm" onClick={toggle}>{open ? l.compareHide : l.compare}</button>
      </div>
      {open && items && (
        <>
          <div className="bl-row">
            <label className="bl-row">{l.from}
              <select className="input bl-sel" aria-label={l.from} value={from} onChange={(e) => setFrom(e.target.value)}>
                {items.map((r) => <option key={r.revision} value={String(r.revision)}>{label(r)}</option>)}
              </select>
            </label>
            <label className="bl-row">{l.to}
              <select className="input bl-sel" aria-label={l.to} value={to} onChange={(e) => setTo(e.target.value)}>
                {items.map((r) => <option key={r.revision} value={String(r.revision)}>{label(r)}</option>)}
              </select>
            </label>
            <button type="button" className="btn btn-sm" aria-pressed={mode === 'unified'} disabled={mode === 'unified'} onClick={() => setMode('unified')}>{l.unified}</button>
            <button type="button" className="btn btn-sm" aria-pressed={mode === 'side'} disabled={mode === 'side'} onClick={() => setMode('side')}>{l.sideBySide}</button>
          </div>
          {error && <ErrorBanner error={error} />}
          {loading && <span style={{ color: 'var(--muted)' }}>{l.diffLoading}</span>}
          {diff && !loading && (
            <>
              <div style={{ color: 'var(--muted)', fontSize: 12 }} data-testid="bl-diff-stats">
                r{diff.from} → r{diff.to} · +{stats.add} {l.added} · -{stats.del} {l.removed} · {l.masked}
              </div>
              {changed ? <DiffView lines={lines} mode={mode} l={l} /> : <EmptyState title={l.noChanges} />}
            </>
          )}
        </>
      )}
    </div>
  );
}

const NOTIFY_MASK = '****';

/** Slack webhook settings of a baseline (docs/m4-contracts.md §S4/§G): maintainers edit, others see the mask. */
function NotifyPanel({ name, notify, l }) {
  const raw = notify?.slack?.webhook;
  const current = typeof raw === 'string' ? raw : '';
  const masked = current === NOTIFY_MASK;
  const [value, setValue] = useState(masked ? '' : current);
  const [saved, setSaved] = useState(current);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  useEffect(() => { setValue(masked ? '' : current); setSaved(current); }, [current, masked]);

  const put = async (webhook, okText) => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await request('PUT', `/baselines/${encodeURIComponent(name)}/notify`, { body: { slack: { webhook } } });
      const next = typeof res?.notify?.slack?.webhook === 'string' ? res.notify.slack.webhook : '';
      setSaved(next);
      setValue(next);
      setMsg({ ok: okText });
    } catch (e) {
      setMsg({ error: e });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bl-card" data-testid="bl-notify">
      <h3>{l.notify}</h3>
      <div style={{ color: 'var(--muted)', fontSize: 12 }}>{l.notifyHint}</div>
      {masked ? (
        <div data-testid="bl-notify-masked">
          <code>{NOTIFY_MASK}</code> <span style={{ color: 'var(--muted)' }}>{l.webhookMasked}</span>
        </div>
      ) : (
        <>
          <label style={{ fontSize: 12, color: 'var(--muted)' }}>{l.webhook}</label>
          <input className="input" aria-label={l.webhook} placeholder="https://hooks.slack.com/services/…" value={value}
            onChange={(e) => setValue(e.target.value)} />
          {!saved && <div style={{ color: 'var(--muted)', fontSize: 12 }}>{l.webhookNone}</div>}
          <div className="bl-row">
            <button className="btn btn-primary" disabled={busy || !value.trim()} onClick={() => put(value.trim(), l.notifySaved)}>{l.notifySave}</button>
            <button className="btn" disabled={busy || !saved} onClick={() => put(null, l.notifyCleared)}>{l.notifyClear}</button>
          </div>
        </>
      )}
      {msg?.ok && <div className="bl-msg-ok">{msg.ok}</div>}
      {msg?.error && (
        <div className="bl-msg-err">{msg.error.status === 403 ? l.notifyForbidden : String(msg.error.message || msg.error)}</div>
      )}
    </div>
  );
}

function BaselineDetail({ name, l }) {
  const [detail, setDetail] = useState(null);
  const [revs, setRevs] = useState([]);
  const [text, setText] = useState('');
  const [loadedFrom, setLoadedFrom] = useState(null);
  const [error, setError] = useState(null);
  const [status, setStatus] = useState(null);
  const [preview, setPreview] = useState(null);
  const [note, setNote] = useState('');
  const [maint, setMaint] = useState('');
  const [busy, setBusy] = useState(false);
  const [viewRev, setViewRev] = useState(null);
  const parent = useRef(null);

  const load = useCallback(async () => {
    try {
      const d = await getJSON(`/baselines/${encodeURIComponent(name)}`);
      setDetail(d);
      setText(d.config || '');
      setLoadedFrom(d.revision);
      setMaint((d.maintainers || []).join(', '));
      const list = [];
      for (let r = d.revision; r >= 1; r -= 1) list.push(r);
      setRevs(list);
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, [name]);
  useEffect(() => { setDetail(null); setStatus(null); setPreview(null); setViewRev(null); load(); }, [load]);

  const rv = useVirtualizer({ count: revs.length, getScrollElement: () => parent.current, estimateSize: () => 32, overscan: 8 });

  const substituted = () => {
    const vals = {};
    return substitute(text, vals);
  };

  const run = async (fn) => {
    setBusy(true);
    setStatus(null);
    setPreview(null);
    try {
      await fn();
    } catch (e) {
      setStatus({ error: e });
    } finally {
      setBusy(false);
    }
  };

  const validate = () => run(async () => {
    const res = await postJSON('/configs/validate', { config: substituted() });
    setStatus(res.ok ? { ok: l.valid } : { error: { message: l.invalid, errors: res.errors } });
  });
  const doPreview = () => run(async () => {
    setPreview(await postJSON('/plans/preview', { config: substituted() }));
  });
  const save = () => run(async () => {
    const res = await request('PUT', `/baselines/${encodeURIComponent(name)}`, { body: { config: text, note: note || undefined } });
    setStatus({ ok: tpl(l.saved, { r: res.revision }) });
    setNote('');
    await load();
  });
  const saveMaint = () => run(async () => {
    const maintainers = maint.split(',').map((s) => s.trim()).filter(Boolean);
    await request('PATCH', `/baselines/${encodeURIComponent(name)}`, { body: { maintainers } });
    setStatus({ ok: l.maintSaved });
    await load();
  });
  const viewRevision = async (r) => {
    try {
      const d = await getJSON(`/baselines/${encodeURIComponent(name)}@${r}`);
      setViewRev(d);
    } catch (e) {
      setStatus({ error: e });
    }
  };

  if (error) return <div className="bl-card"><a href="#/baselines">{l.back}</a><ErrorBanner error={error} onRetry={load} /></div>;
  if (!detail) return <div>{l.loading}</div>;

  return (
    <div className="bl-page">
      <div className="bl-row">
        <a href="#/baselines">← {l.back}</a>
        <h2 style={{ margin: 0 }}>{name}</h2>
        <Pill>{`r${detail.revision}`}</Pill>
        <span style={{ color: 'var(--muted)' }}>{detail.description}</span>
      </div>
      <div className="bl-grid">
        <div className="bl-card">
          <h3>{l.yaml}{loadedFrom !== detail.revision ? ` (r${loadedFrom})` : ''}</h3>
          <CodeEditor value={text} onChange={setText} />
          <div style={{ color: 'var(--muted)', fontSize: 12 }}>{text.split('\n').length} {l.lines}</div>
          <div className="bl-row">
            <input className="input" style={{ flex: 1, minWidth: 140 }} placeholder={l.note} value={note} onChange={(e) => setNote(e.target.value)} />
            <button className="btn" disabled={busy} onClick={validate}>{l.validate}</button>
            <button className="btn" disabled={busy} onClick={doPreview}>{l.preview}</button>
            <button className="btn btn-primary" disabled={busy} onClick={save}>{l.save}</button>
          </div>
          {status?.ok && <div className="bl-msg-ok">{status.ok}</div>}
          {status?.error && <ErrorList error={status.error} l={l} />}
        </div>
        <div style={{ display: 'grid', gap: 16, alignContent: 'start', minWidth: 0 }}>
          <div className="bl-card">
            <h3>{l.revisions}</h3>
            <div className="bl-list" ref={parent} style={{ height: 180 }}>
              <div style={{ height: rv.getTotalSize(), position: 'relative' }}>
                {rv.getVirtualItems().map((vi) => {
                  const r = revs[vi.index];
                  return (
                    <div key={r} className="bl-row" style={{ position: 'absolute', top: 0, left: 0, right: 0, height: vi.size,
                      transform: `translateY(${vi.start}px)`, padding: '0 10px', borderBottom: '1px solid var(--line)' }}>
                      <b>r{r}</b>
                      <button className="btn btn-sm" onClick={() => viewRevision(r)}>{l.view}</button>
                    </div>
                  );
                })}
              </div>
            </div>
            {viewRev && (
              <>
                <div>{tpl(l.viewing, { r: viewRev.revision })}</div>
                <div style={{ color: 'var(--muted)', fontSize: 12 }}>{l.author}: {viewRev.author?.email || viewRev.author?.name || viewRev.author || '-'} · {fmtDate(viewRev.createdAt)}{viewRev.note ? ` · ${viewRev.note}` : ''}</div>
                <CodeEditor value={viewRev.config || ''} readOnly />
                <div><button className="btn btn-sm" onClick={() => { setText(viewRev.config || ''); setLoadedFrom(viewRev.revision); }}>{l.load}</button></div>
              </>
            )}
          </div>
          <div className="bl-card">
            <h3>{l.maintainers}</h3>
            <label style={{ fontSize: 12, color: 'var(--muted)' }}>{l.maintEdit}</label>
            <input className="input" value={maint} onChange={(e) => setMaint(e.target.value)} />
            <div><button className="btn" disabled={busy} onClick={saveMaint}>{l.saveMaint}</button></div>
          </div>
          <NotifyPanel name={name} notify={detail.notify} l={l} />
        </div>
      </div>
      <RevisionDiff name={name} l={l} fallback={revs} />
      {preview && <PreviewView data={preview} l={l} />}
      <RunForm detail={detail} l={l} name={name} />
    </div>
  );
}

export default function BaselinesPage({ name } = {}) {
  useLang();
  const l = L[getLanguage()] || L.ko;
  return (
    <div className="bl-page">
      <style>{CSS}</style>
      {name ? <BaselineDetail name={decodeURIComponent(name)} l={l} /> : <BaselineList l={l} />}
    </div>
  );
}
