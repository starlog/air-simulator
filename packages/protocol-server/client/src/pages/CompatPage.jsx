import { useCallback, useEffect, useMemo, useState } from 'react';
import { addMessages, getLanguage, useLang } from '../i18n.js';
import { apiDelete, apiPut, getJSON, postJSON } from '../api.js';
import { EmptyState, ErrorBanner } from '../components/ui.jsx';

// Kept for the shell (app-routes-m3 test imports `messages`); the page strings live in L below.
export const messages = {
  ko: { 'compat.title': '호환성', 'compat.stub': '준비 중' },
  en: { 'compat.title': 'Compatibility', 'compat.stub': 'Coming soon' },
};
addMessages(messages);

const L = {
  ko: {
    title: '호환성', loading: '불러오는 중…', filter: '서버 이름 필터', empty: '등록된 호환성 규칙이 없습니다.',
    serverName: '서버 이름', releaseRange: '릴리스 범위', protocol: '프로토콜', protocolVersion: '프로토콜 버전', note: '메모',
    createdBy: '작성자', actions: '동작', edit: '수정', del: '삭제', confirmDel: '삭제 확인', cancel: '취소',
    add: '규칙 추가', save: '저장', formCreate: '새 규칙', formEdit: '규칙 수정', readOnly: '권한 없음',
    required: '필수 입력입니다.', badVersion: 'x.y.z 형태의 semver 버전이어야 합니다.', badRange: '유효한 semver 범위가 아닙니다.',
    overlap: '릴리스 범위가 겹치는 규칙이 있습니다', overlapHint: '겹치는 규칙', saved: '저장되었습니다.', deleted: '삭제되었습니다.',
    rules: '규칙', retry: '다시 시도',
  },
  en: {
    title: 'Compatibility', loading: 'Loading…', filter: 'Filter by server name', empty: 'No compatibility rules registered.',
    serverName: 'Server name', releaseRange: 'Release range', protocol: 'Protocol', protocolVersion: 'Protocol version', note: 'Note',
    createdBy: 'Created by', actions: 'Actions', edit: 'Edit', del: 'Delete', confirmDel: 'Confirm delete', cancel: 'Cancel',
    add: 'Add rule', save: 'Save', formCreate: 'New rule', formEdit: 'Edit rule', readOnly: 'No permission',
    required: 'Required.', badVersion: 'Must be a semver version like x.y.z.', badRange: 'Not a valid semver range.',
    overlap: 'Release ranges overlap other rules', overlapHint: 'Overlapping rules', saved: 'Saved.', deleted: 'Deleted.',
    rules: 'rules', retry: 'Retry',
  },
};

const CSS = `
.cp-page { display: grid; gap: 12px; min-width: 0; }
.cp-grid { display: grid; gap: 12px; grid-template-columns: minmax(0, 3fr) minmax(260px, 1fr); align-items: start; }
@media (max-width: 900px) { .cp-grid { grid-template-columns: minmax(0, 1fr); } }
.cp-card { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); padding: 12px; display: grid; gap: 8px; min-width: 0; }
.cp-card h3 { margin: 0; font-size: 15px; }
.cp-table-wrap { overflow-x: auto; max-width: 100%; }
.cp-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.cp-table th, .cp-table td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.cp-table tr.cp-overlap td { background: color-mix(in srgb, var(--warn) 18%, transparent); }
.cp-form { display: grid; gap: 8px; }
.cp-form label { display: grid; gap: 2px; font-size: 12px; color: var(--muted); }
.cp-form input { max-width: 100%; }
.cp-err { color: var(--bad); font-size: 12px; }
.cp-warn { border: 1px solid var(--warn); border-radius: var(--radius); padding: 8px; background: color-mix(in srgb, var(--warn) 14%, transparent); font-size: 13px; }
.cp-ok { color: var(--ok); font-size: 12px; }
.cp-actions { display: flex; gap: 4px; flex-wrap: wrap; }
`;

const SEMVER = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const EMPTY = { serverName: '', releaseRange: '', protocol: '', protocolVersion: '', note: '' };
const text = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

/** Whether the signed-in user may modify a rule (admins, or the creator; the server checks again). */
export function canModify(user, rule) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  return !!rule?.createdBy && [user.email, user.id].filter(Boolean).includes(rule.createdBy);
}

function validate(form, l) {
  const e = {};
  for (const k of ['serverName', 'releaseRange', 'protocol', 'protocolVersion']) if (!form[k].trim()) e[k] = l.required;
  if (!e.protocolVersion && !SEMVER.test(form.protocolVersion.trim())) e.protocolVersion = l.badVersion;
  if (!e.releaseRange && /[^0-9A-Za-z\s.\-+*<>=^~|xX]/.test(form.releaseRange)) e.releaseRange = l.badRange;
  return e;
}

/** Field errors from an ApiError: [{ path, message }] -> { path: message }. */
function serverFieldErrors(err) {
  const out = {};
  for (const e of Array.isArray(err?.errors) ? err.errors : []) {
    if (e && typeof e === 'object' && typeof e.path === 'string' && e.path) out[e.path] = text(e.message);
  }
  return out;
}

function RuleForm({ l, editing, busy, onSubmit, onCancel, serverErrors }) {
  const [form, setForm] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  useEffect(() => {
    setForm(editing ? { serverName: text(editing.serverName), releaseRange: text(editing.releaseRange), protocol: text(editing.protocol), protocolVersion: text(editing.protocolVersion), note: text(editing.note) } : EMPTY);
    setErrors({});
  }, [editing]);
  const set = (k) => (ev) => setForm((f) => ({ ...f, [k]: ev.target.value }));
  const submit = (ev) => {
    ev.preventDefault();
    const e = validate(form, l);
    setErrors(e);
    if (Object.keys(e).length) return;
    onSubmit({
      serverName: form.serverName.trim(), releaseRange: form.releaseRange.trim(), protocol: form.protocol.trim(),
      protocolVersion: form.protocolVersion.trim(), note: form.note.trim() || null,
    });
  };
  const shown = { ...serverErrors, ...errors };
  const field = (k, label) => (
    <label>
      {label}
      <input className="input" aria-label={label} aria-invalid={shown[k] ? 'true' : 'false'} value={form[k]} onChange={set(k)} />
      {shown[k] && <span className="cp-err" role="alert">{shown[k]}</span>}
    </label>
  );
  return (
    <form className="cp-form" onSubmit={submit} noValidate>
      <h3>{editing ? l.formEdit : l.formCreate}</h3>
      {field('serverName', l.serverName)}
      {field('releaseRange', l.releaseRange)}
      {field('protocol', l.protocol)}
      {field('protocolVersion', l.protocolVersion)}
      {field('note', l.note)}
      <div className="cp-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>{editing ? l.save : l.add}</button>
        {editing && <button type="button" className="btn" onClick={onCancel}>{l.cancel}</button>}
      </div>
    </form>
  );
}

export default function CompatPage() {
  useLang();
  const l = L[getLanguage()] || L.ko;
  const [items, setItems] = useState(null);
  const [me, setMe] = useState(null);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState('');
  const [editing, setEditing] = useState(null);
  const [confirmId, setConfirmId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [warnings, setWarnings] = useState([]);
  const [serverErrors, setServerErrors] = useState({});
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try {
      const [list, who] = await Promise.all([getJSON('/compat'), getJSON('/me').catch(() => null)]);
      setItems(Array.isArray(list?.items) ? list.items : []);
      setMe(who?.user || null);
      setError(null);
    } catch (e) {
      if (e?.status === 404) {
        setItems([]);
        setError(null);
      } else {
        setError(e);
        setItems((cur) => cur || []);
      }
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const groups = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const map = new Map();
    for (const r of items || []) {
      const name = text(r.serverName);
      if (needle && !name.toLowerCase().includes(needle)) continue;
      if (!map.has(name)) map.set(name, []);
      map.get(name).push(r);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [items, filter]);
  const overlapIds = useMemo(() => new Set(warnings.flatMap((w) => (Array.isArray(w.ruleIds) ? w.ruleIds : []))), [warnings]);
  const byId = useMemo(() => new Map((items || []).map((r) => [r._id, r])), [items]);

  const submit = async (body) => {
    setBusy(true);
    setServerErrors({});
    setNotice('');
    try {
      const out = editing ? await apiPut(`/compat/${encodeURIComponent(editing._id)}`, body) : await postJSON('/compat', body);
      setWarnings(Array.isArray(out?.warnings) ? out.warnings : []);
      setEditing(null);
      setError(null);
      setNotice(l.saved);
      await load();
    } catch (e) {
      const fe = serverFieldErrors(e);
      setServerErrors(fe);
      if (!Object.keys(fe).length || e.status !== 400) setError(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id) => {
    setBusy(true);
    setNotice('');
    try {
      await apiDelete(`/compat/${encodeURIComponent(id)}`);
      setConfirmId(null);
      setWarnings([]);
      if (editing?._id === id) setEditing(null);
      setNotice(l.deleted);
      await load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="cp-page">
      <style>{CSS}</style>
      <h2>{l.title}</h2>
      <ErrorBanner error={error} onRetry={load} />
      {warnings.map((w, i) => (
        <div key={i} className="cp-warn" role="status" data-testid="cp-warning">
          <strong>{l.overlap}</strong>
          {text(w.message) && <div>{text(w.message)}</div>}
          <div>
            {l.overlapHint}: {(Array.isArray(w.ruleIds) ? w.ruleIds : []).map((id) => {
              const r = byId.get(id);
              return r ? `${text(r.serverName)} ${text(r.releaseRange)}` : text(id);
            }).join(', ')}
          </div>
        </div>
      ))}
      {notice && <div className="cp-ok" role="status">{notice}</div>}
      <div className="cp-grid">
        <div className="cp-card">
          <input className="input" aria-label={l.filter} placeholder={l.filter} value={filter} onChange={(e) => setFilter(e.target.value)} />
          {items === null && <p className="empty">{l.loading}</p>}
          {items !== null && groups.length === 0 && <EmptyState title={l.empty} />}
          {groups.map(([name, rules]) => (
            <div key={name} data-testid="cp-group" data-server={name}>
              <h3>{name} <small>({rules.length} {l.rules})</small></h3>
              <div className="cp-table-wrap">
                <table className="cp-table">
                  <thead>
                    <tr>
                      <th>{l.releaseRange}</th><th>{l.protocol}</th><th>{l.protocolVersion}</th><th>{l.note}</th><th>{l.createdBy}</th><th>{l.actions}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rules.map((r) => {
                      const can = canModify(me, r);
                      return (
                        <tr key={r._id} className={overlapIds.has(r._id) ? 'cp-overlap' : ''} data-rule={r._id}>
                          <td>{text(r.releaseRange)}</td>
                          <td>{text(r.protocol)}</td>
                          <td>{text(r.protocolVersion)}</td>
                          <td>{text(r.note) || '-'}</td>
                          <td>{text(r.createdBy) || '-'}</td>
                          <td>
                            {can ? (
                              <span className="cp-actions">
                                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => { setEditing(r); setServerErrors({}); setNotice(''); }}>{l.edit}</button>
                                {confirmId === r._id ? (
                                  <>
                                    <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => remove(r._id)}>{l.confirmDel}</button>
                                    <button type="button" className="btn btn-sm" onClick={() => setConfirmId(null)}>{l.cancel}</button>
                                  </>
                                ) : (
                                  <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => setConfirmId(r._id)}>{l.del}</button>
                                )}
                              </span>
                            ) : (
                              <span className="empty" title={l.readOnly}>-</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
        <div className="cp-card">
          <RuleForm l={l} editing={editing} busy={busy} onSubmit={submit} onCancel={() => { setEditing(null); setServerErrors({}); }} serverErrors={serverErrors} />
        </div>
      </div>
    </section>
  );
}
