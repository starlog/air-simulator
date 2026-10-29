import { useCallback, useEffect, useState } from 'react';
import { getLanguage, useLang } from '../i18n.js';
import { getJSON, postJSON, request } from '../api.js';
import { EmptyState, ErrorBanner, Pill } from '../components/ui.jsx';

const L = {
  ko: {
    title: '관리', forbidden: '접근 권한이 없습니다 (403)', forbiddenBody: '관리자만 이 페이지를 볼 수 있습니다.',
    users: '사용자', email: '이메일', name: '이름', role: '역할', maxRuns: '최대 실행 수', active: '실행 중', lastLogin: '마지막 로그인',
    save: '저장', saved: '저장됨', none: '-', noUsers: '사용자가 없습니다.',
    orphans: '고아 리소스', noOrphans: '고아 리소스가 없습니다.', run: 'Run', containers: '컨테이너', networks: '네트워크',
    prune: '정리', pruneAll: '모두 정리', confirm: '정말 정리', cancel: '취소',
    audit: '최근 감사 기록', time: '시간', actor: '행위자', action: '동작', target: '대상', noAudit: '기록이 없습니다.',
  },
  en: {
    title: 'Admin', forbidden: 'Access denied (403)', forbiddenBody: 'Only admins can view this page.',
    users: 'Users', email: 'Email', name: 'Name', role: 'Role', maxRuns: 'Max runs', active: 'Active runs', lastLogin: 'Last login',
    save: 'Save', saved: 'Saved', none: '-', noUsers: 'No users.',
    orphans: 'Orphan resources', noOrphans: 'No orphan resources.', run: 'Run', containers: 'Containers', networks: 'Networks',
    prune: 'Prune', pruneAll: 'Prune all', confirm: 'Confirm prune', cancel: 'Cancel',
    audit: 'Recent audit entries', time: 'Time', actor: 'Actor', action: 'Action', target: 'Target', noAudit: 'No entries.',
  },
};

const fmt = (v) => (v ? new Date(v).toLocaleString() : null);
const count = (v) => (Array.isArray(v) ? v.length : Number(v) || 0);

function UserRow({ user, l, onError, onSaved }) {
  const [role, setRole] = useState(user.role);
  const [maxRuns, setMaxRuns] = useState(user.quota?.maxRuns ?? '');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const dirty = role !== user.role || String(maxRuns) !== String(user.quota?.maxRuns ?? '');

  const save = async () => {
    setBusy(true);
    try {
      const body = { role };
      if (maxRuns !== '') body.quota = { maxRuns: Number(maxRuns) };
      const updated = await request('PUT', `/admin/users/${encodeURIComponent(user.id)}`, { body });
      onError(null);
      onSaved(updated);
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <tr>
      <td>{user.email}</td>
      <td>{user.name || l.none}</td>
      <td>
        <select value={role} aria-label={l.role} onChange={(e) => setRole(e.target.value)}>
          <option value="admin">admin</option>
          <option value="member">member</option>
        </select>
      </td>
      <td>
        <input type="number" min={0} step={1} style={{ width: 80 }} aria-label={l.maxRuns} value={maxRuns}
          onChange={(e) => setMaxRuns(e.target.value)} />
      </td>
      <td>{user.activeRuns ?? 0}</td>
      <td>{fmt(user.lastLoginAt) || l.none}</td>
      <td>
        <button type="button" className="btn btn-sm btn-primary" disabled={busy || !dirty} onClick={save}>{l.save}</button>
        {done && <span style={{ marginLeft: 6, color: 'var(--muted)' }}>{l.saved}</span>}
      </td>
    </tr>
  );
}

export default function AdminPage() {
  useLang();
  const l = L[getLanguage()] || L.ko;
  const [allowed, setAllowed] = useState(null);
  const [users, setUsers] = useState([]);
  const [orphans, setOrphans] = useState([]);
  const [audit, setAudit] = useState([]);
  const [error, setError] = useState(null);
  const [confirmId, setConfirmId] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const me = await getJSON('/me');
      if (me?.user?.role !== 'admin') {
        setAllowed(false);
        return;
      }
      setAllowed(true);
      const [u, o, a] = await Promise.all([
        getJSON('/admin/users'),
        getJSON('/orphans'),
        getJSON('/admin/audit', { limit: 50 }),
      ]);
      setUsers(u.items || []);
      setOrphans(o.items || []);
      setAudit(a.items || []);
      setError(null);
    } catch (e) {
      if (e.status === 403) setAllowed(false);
      else setError(e);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const prune = async (runId) => {
    setBusy(true);
    try {
      await postJSON('/prune', runId ? { runId } : {});
      setConfirmId(null);
      await load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  if (allowed === false) {
    return (
      <EmptyState title={l.forbidden}>
        <p>{l.forbiddenBody}</p>
      </EmptyState>
    );
  }

  const confirmButtons = (id) => (confirmId === id ? (
    <span style={{ display: 'inline-flex', gap: 4 }}>
      <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => prune(id === '*' ? undefined : id)}>{l.confirm}</button>
      <button type="button" className="btn btn-sm" onClick={() => setConfirmId(null)}>{l.cancel}</button>
    </span>
  ) : (
    <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirmId(id)}>{id === '*' ? l.pruneAll : l.prune}</button>
  ));

  return (
    <div className="admin-page" style={{ display: 'grid', gap: 16 }}>
      <h2>{l.title}</h2>
      {error && <ErrorBanner error={error} onRetry={load} />}

      <section>
        <h3>{l.users}</h3>
        {users.length === 0 ? <p className="empty">{l.noUsers}</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>{l.email}</th><th>{l.name}</th><th>{l.role}</th><th>{l.maxRuns}</th><th>{l.active}</th><th>{l.lastLogin}</th><th /></tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <UserRow key={`${u.id}:${u.role}:${u.quota?.maxRuns ?? ''}`} user={u} l={l} onError={setError}
                    onSaved={(nu) => setUsers((prev) => prev.map((p) => (p.id === u.id ? { ...p, ...nu, id: p.id } : p)))} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section>
        <h3 style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          {l.orphans} {orphans.length > 0 && confirmButtons('*')}
        </h3>
        {orphans.length === 0 ? <p className="empty">{l.noOrphans}</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>{l.run}</th><th>{l.containers}</th><th>{l.networks}</th><th /></tr></thead>
              <tbody>
                {orphans.map((o) => (
                  <tr key={o.runId}>
                    <td><code style={{ fontFamily: 'var(--mono)' }}>{o.runId}</code></td>
                    <td>{count(o.containers)}</td>
                    <td>{count(o.networks)}</td>
                    <td>{confirmButtons(o.runId)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section>
        <h3>{l.audit}</h3>
        {audit.length === 0 ? <p className="empty">{l.noAudit}</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>{l.time}</th><th>{l.actor}</th><th>{l.action}</th><th>{l.target}</th></tr></thead>
              <tbody>
                {audit.map((a, i) => (
                  <tr key={a._id || a.id || i}>
                    <td>{fmt(a.at) || l.none}</td>
                    <td>{a.actor?.email || a.actor?.userId || l.none}</td>
                    <td><Pill value={a.action}>{a.action}</Pill></td>
                    <td>{a.target ? `${a.target.kind || ''}${a.target.id ? `: ${a.target.id}` : ''}` : l.none}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
