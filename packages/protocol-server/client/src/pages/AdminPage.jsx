import { useCallback, useEffect, useState } from 'react';
import { getLanguage, useLang } from '../i18n.js';
import { apiDelete, getJSON, postJSON, request } from '../api.js';
import { EmptyState, ErrorBanner, Pill } from '../components/ui.jsx';

const L = {
  ko: {
    title: '관리', forbidden: '접근 권한이 없습니다 (403)', forbiddenBody: '관리자만 이 페이지를 볼 수 있습니다.',
    users: '사용자', email: '이메일', name: '이름', role: '역할', maxRuns: '최대 실행 수', active: '실행 중', lastLogin: '마지막 로그인',
    save: '저장', saved: '저장됨', none: '-', noUsers: '사용자가 없습니다.',
    orphans: '고아 리소스', noOrphans: '고아 리소스가 없습니다.', run: 'Run', containers: '컨테이너', networks: '네트워크',
    prune: '정리', pruneAll: '모두 정리', confirm: '정말 정리', cancel: '취소',
    audit: '최근 감사 기록', time: '시간', actor: '행위자', action: '동작', target: '대상', noAudit: '기록이 없습니다.',
    filterActor: '행위자 (이메일 또는 ID)', filterAction: '동작 (예: service-token.create)', filterFrom: '시작 시각', filterTo: '종료 시각',
    apply: '필터 적용', reset: '초기화',
    capacity: '용량', capReserved: '예약 메모리', capLimit: '한도', capTotal: '호스트 메모리', capRuns: '실행별 예약', capUsage: '실제 사용량',
    capMem: '메모리', capCpu: 'CPU', capNone: '예약된 실행이 없습니다.', capUnavailable: '용량 정보를 가져올 수 없습니다.', owner: '소유자', status: '상태',
    tokens: '서비스 토큰', tokenName: '이름', tokenMaintainers: '관리자 (쉼표로 구분한 이메일)', tokenCreate: '토큰 생성',
    tokenShown: '토큰은 지금 한 번만 표시됩니다. 안전한 곳에 복사해 두세요.', tokenDismiss: '닫기', tokenCopy: '복사',
    tokenMaint: '관리자', tokenCreated: '생성', tokenLastUsed: '마지막 사용', tokenState: '상태', tokenRevoked: '폐기됨', tokenActive: '사용 중',
    tokenRevoke: '폐기', noTokens: '서비스 토큰이 없습니다.', nameRequired: '이름을 입력하세요.',
  },
  en: {
    title: 'Admin', forbidden: 'Access denied (403)', forbiddenBody: 'Only admins can view this page.',
    users: 'Users', email: 'Email', name: 'Name', role: 'Role', maxRuns: 'Max runs', active: 'Active runs', lastLogin: 'Last login',
    save: 'Save', saved: 'Saved', none: '-', noUsers: 'No users.',
    orphans: 'Orphan resources', noOrphans: 'No orphan resources.', run: 'Run', containers: 'Containers', networks: 'Networks',
    prune: 'Prune', pruneAll: 'Prune all', confirm: 'Confirm prune', cancel: 'Cancel',
    audit: 'Recent audit entries', time: 'Time', actor: 'Actor', action: 'Action', target: 'Target', noAudit: 'No entries.',
    filterActor: 'Actor (email or ID)', filterAction: 'Action (e.g. service-token.create)', filterFrom: 'From', filterTo: 'To',
    apply: 'Apply filters', reset: 'Reset',
    capacity: 'Capacity', capReserved: 'Reserved memory', capLimit: 'Limit', capTotal: 'Host memory', capRuns: 'Reservations per run', capUsage: 'Actual usage',
    capMem: 'Memory', capCpu: 'CPU', capNone: 'No reserved runs.', capUnavailable: 'Capacity information is unavailable.', owner: 'Owner', status: 'Status',
    tokens: 'Service tokens', tokenName: 'Name', tokenMaintainers: 'Maintainers (comma-separated emails)', tokenCreate: 'Create token',
    tokenShown: 'The token is shown only once. Copy it to a safe place now.', tokenDismiss: 'Dismiss', tokenCopy: 'Copy',
    tokenMaint: 'Maintainers', tokenCreated: 'Created', tokenLastUsed: 'Last used', tokenState: 'State', tokenRevoked: 'Revoked', tokenActive: 'Active',
    tokenRevoke: 'Revoke', noTokens: 'No service tokens.', nameRequired: 'Enter a name.',
  },
};

const fmt = (v) => (v ? new Date(v).toLocaleString() : null);
const MIB = 1024 * 1024;
const fmtBytes = (n) => {
  const v = Number(n) || 0;
  return v >= 1024 * MIB ? `${(v / (1024 * MIB)).toFixed(1)} GiB` : `${Math.round(v / MIB)} MiB`;
};
const toIso = (local) => (local ? new Date(local).toISOString() : '');
const EMPTY_FILTERS = { actor: '', action: '', from: '', to: '' };
const str = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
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

function CapacityPanel({ cap, l }) {
  if (!cap) return <p className="empty">{l.capUnavailable}</p>;
  const limit = Number(cap.limit) || 0;
  const reserved = Number(cap.reserved) || 0;
  const pct = limit > 0 ? Math.min(100, Math.round((reserved / limit) * 100)) : 0;
  const over = limit > 0 && reserved > limit;
  const runs = Array.isArray(cap.runs) ? cap.runs : [];
  return (
    <div data-testid="capacity" style={{ display: 'grid', gap: 8 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, color: 'var(--muted)' }}>
        <span>{l.capTotal}: <b>{fmtBytes(cap.memTotal)}</b></span>
        <span>{l.capLimit}: <b>{fmtBytes(limit)}</b></span>
        <span data-testid="cap-reserved">{l.capReserved}: <b>{fmtBytes(reserved)}</b> / {fmtBytes(limit)} ({pct}%)</span>
      </div>
      <div role="progressbar" aria-label={l.capReserved} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={reserved}
        style={{ height: 12, borderRadius: 6, background: 'var(--border)', overflow: 'hidden', maxWidth: 640 }}>
        <div style={{ width: `${pct}%`, height: '100%', background: over || pct >= 90 ? 'var(--danger, #d33)' : 'var(--accent, #3b82f6)' }} />
      </div>
      {cap.usage && (
        <div data-testid="cap-usage" style={{ color: 'var(--muted)' }}>
          {l.capUsage}: {l.capMem} <b>{fmtBytes(cap.usage.memBytes)}</b>, {l.capCpu} <b>{Number(cap.usage.cpuPercent) || 0}%</b>
        </div>
      )}
      <h4 style={{ margin: '4px 0' }}>{l.capRuns}</h4>
      {runs.length === 0 ? <p className="empty">{l.capNone}</p> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>{l.run}</th><th>{l.owner}</th><th>{l.capReserved}</th><th>{l.status}</th></tr></thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.runId}>
                  <td><code style={{ fontFamily: 'var(--mono)' }}>{r.runId}</code></td>
                  <td>{str(r.owner?.email) || str(r.owner?.id) || l.none}</td>
                  <td>{fmtBytes(r.reservationBytes)}</td>
                  <td><Pill value={r.status}>{str(r.status)}</Pill></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ServiceTokens({ l, onError }) {
  const [items, setItems] = useState([]);
  const [name, setName] = useState('');
  const [maintainers, setMaintainers] = useState('');
  const [created, setCreated] = useState(null);
  const [formError, setFormError] = useState('');
  const [confirmId, setConfirmId] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await getJSON('/admin/service-tokens');
      setItems(res.items || []);
    } catch (e) {
      onError(e);
    }
  }, [onError]);
  useEffect(() => { load(); }, [load]);

  const create = async (ev) => {
    ev.preventDefault();
    if (!name.trim()) {
      setFormError(l.nameRequired);
      return;
    }
    setFormError('');
    setBusy(true);
    try {
      const list = maintainers.split(/[,\s]+/).map((m) => m.trim()).filter(Boolean);
      const res = await postJSON('/admin/service-tokens', { name: name.trim(), maintainers: list });
      setCreated(res);
      setName('');
      setMaintainers('');
      await load();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (id) => {
    setBusy(true);
    try {
      await apiDelete(`/admin/service-tokens/${encodeURIComponent(id)}`);
      setConfirmId(null);
      await load();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };
  const copy = () => {
    try { navigator.clipboard?.writeText(created.token); } catch { /* clipboard unavailable */ }
  };

  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <form onSubmit={create} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <input type="text" aria-label={l.tokenName} placeholder={l.tokenName} value={name} onChange={(e) => setName(e.target.value)} />
        <input type="text" aria-label={l.tokenMaintainers} placeholder={l.tokenMaintainers} style={{ minWidth: 220, flex: '1 1 220px' }}
          value={maintainers} onChange={(e) => setMaintainers(e.target.value)} />
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy}>{l.tokenCreate}</button>
        {formError && <span role="alert" style={{ color: 'var(--danger, #d33)' }}>{formError}</span>}
      </form>
      {created && (
        <div role="status" data-testid="token-once" style={{ border: '1px solid var(--border)', borderRadius: 6, padding: 8, display: 'grid', gap: 6 }}>
          <span>{l.tokenShown}</span>
          <code data-testid="token-value" style={{ fontFamily: 'var(--mono)', wordBreak: 'break-all' }}>{created.token}</code>
          <span style={{ display: 'inline-flex', gap: 6 }}>
            <button type="button" className="btn btn-sm" onClick={copy}>{l.tokenCopy}</button>
            <button type="button" className="btn btn-sm" onClick={() => setCreated(null)}>{l.tokenDismiss}</button>
          </span>
        </div>
      )}
      {items.length === 0 ? <p className="empty">{l.noTokens}</p> : (
        <div className="table-wrap">
          <table className="table" data-testid="token-table">
            <thead><tr><th>{l.tokenName}</th><th>{l.tokenMaint}</th><th>{l.tokenCreated}</th><th>{l.tokenLastUsed}</th><th>{l.tokenState}</th><th /></tr></thead>
            <tbody>
              {items.map((t) => (
                <tr key={t.id} data-revoked={t.revokedAt ? 'true' : 'false'}>
                  <td>{str(t.name)}</td>
                  <td>{Array.isArray(t.maintainers) && t.maintainers.length ? t.maintainers.map(str).join(', ') : l.none}</td>
                  <td>{fmt(t.createdAt) || l.none}</td>
                  <td>{fmt(t.lastUsedAt) || l.none}</td>
                  <td>{t.revokedAt ? l.tokenRevoked : l.tokenActive}</td>
                  <td>
                    {!t.revokedAt && (confirmId === t.id ? (
                      <span style={{ display: 'inline-flex', gap: 4 }}>
                        <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => revoke(t.id)}>{l.confirm}</button>
                        <button type="button" className="btn btn-sm" onClick={() => setConfirmId(null)}>{l.cancel}</button>
                      </span>
                    ) : (
                      <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirmId(t.id)}>{l.tokenRevoke}</button>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function AdminPage() {
  useLang();
  const l = L[getLanguage()] || L.ko;
  const [allowed, setAllowed] = useState(null);
  const [users, setUsers] = useState([]);
  const [orphans, setOrphans] = useState([]);
  const [audit, setAudit] = useState([]);
  const [cap, setCap] = useState(null);
  const [draft, setDraft] = useState(EMPTY_FILTERS);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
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
      const [u, o, c] = await Promise.all([
        getJSON('/admin/users'),
        getJSON('/orphans'),
        getJSON('/admin/capacity').catch(() => null),
      ]);
      setUsers(u.items || []);
      setOrphans(o.items || []);
      setCap(c);
      setError(null);
    } catch (e) {
      if (e.status === 403) setAllowed(false);
      else setError(e);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (allowed !== true) return;
    let live = true;
    getJSON('/admin/audit', {
      limit: 50, actor: filters.actor.trim(), action: filters.action.trim(), from: toIso(filters.from), to: toIso(filters.to),
    }).then((a) => { if (live) setAudit(a.items || []); }).catch((e) => { if (live) setError(e); });
    return () => { live = false; };
  }, [allowed, filters]);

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

  if (allowed === null) return null;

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
        <h3>{l.capacity}</h3>
        <CapacityPanel cap={cap} l={l} />
      </section>

      <section>
        <h3>{l.tokens}</h3>
        <ServiceTokens l={l} onError={setError} />
      </section>

      <section>
        <h3>{l.audit}</h3>
        <form onSubmit={(e) => { e.preventDefault(); setFilters(draft); }} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 8 }}>
          <input type="text" aria-label={l.filterActor} placeholder={l.filterActor} value={draft.actor} onChange={(e) => setDraft({ ...draft, actor: e.target.value })} />
          <input type="text" aria-label={l.filterAction} placeholder={l.filterAction} value={draft.action} onChange={(e) => setDraft({ ...draft, action: e.target.value })} />
          <input type="datetime-local" aria-label={l.filterFrom} value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />
          <input type="datetime-local" aria-label={l.filterTo} value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
          <button type="submit" className="btn btn-sm btn-primary">{l.apply}</button>
          <button type="button" className="btn btn-sm" onClick={() => { setDraft(EMPTY_FILTERS); setFilters(EMPTY_FILTERS); }}>{l.reset}</button>
        </form>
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
