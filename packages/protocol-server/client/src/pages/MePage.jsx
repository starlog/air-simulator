import { useCallback, useEffect, useState } from 'react';
import { getLanguage, useLang } from '../i18n.js';
import { getJSON, postJSON, del } from '../api.js';
import { CopyButton, ErrorBanner, KeyValue, Pill } from '../components/ui.jsx';

const L = {
  ko: {
    title: '내 정보', profile: '프로필', email: '이메일', name: '이름', role: '역할', quota: '실행 할당량',
    quotaVal: '{a} / {m} 실행 중', tokens: '개인 API 토큰', name2: '이름', created: '생성', expires: '만료',
    lastUsed: '마지막 사용', revoked: '폐기', none: '-', issue: '토큰 발급', days: '유효 기간(일)', tokName: '토큰 이름',
    newToken: '새 토큰 (지금만 표시됩니다)', hint: 'CLI에서 로그인하려면:', revoke: '폐기', confirm: '정말 폐기', cancel: '취소',
    noTokens: '발급된 토큰이 없습니다.', active: '활성',
  },
  en: {
    title: 'My account', profile: 'Profile', email: 'Email', name: 'Name', role: 'Role', quota: 'Run quota',
    quotaVal: '{a} / {m} active', tokens: 'Personal API tokens', name2: 'Name', created: 'Created', expires: 'Expires',
    lastUsed: 'Last used', revoked: 'Revoked', none: '-', issue: 'Issue token', days: 'Valid days', tokName: 'Token name',
    newToken: 'New token (shown only once)', hint: 'To log in from the CLI:', revoke: 'Revoke', confirm: 'Confirm revoke', cancel: 'Cancel',
    noTokens: 'No tokens issued.', active: 'active',
  },
};

const fmt = (v) => (v ? new Date(v).toLocaleString() : null);

export default function MePage() {
  useLang();
  const l = L[getLanguage()] || L.ko;
  const [me, setMe] = useState(null);
  const [tokens, setTokens] = useState([]);
  const [error, setError] = useState(null);
  const [name, setName] = useState('');
  const [days, setDays] = useState(90);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState(null);
  const [confirmId, setConfirmId] = useState(null);

  const load = useCallback(async () => {
    try {
      const [m, tk] = await Promise.all([getJSON('/me'), getJSON('/me/tokens')]);
      setMe(m);
      setTokens(tk.items || []);
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const issue = async (ev) => {
    ev.preventDefault();
    setBusy(true);
    try {
      const res = await postJSON('/me/tokens', { name: name.trim(), expiresInDays: Number(days) });
      setFresh(res);
      setName('');
      await load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id) => {
    try {
      await del(`/me/tokens/${encodeURIComponent(id)}`);
      setConfirmId(null);
      await load();
    } catch (e) {
      setError(e);
    }
  };

  const user = me?.user;
  const hint = fresh ? `airsim login --server ${window.location.origin} --token ${fresh.token}` : '';

  return (
    <div className="me-page" style={{ display: 'grid', gap: 16 }}>
      <h2>{l.title}</h2>
      {error && <ErrorBanner error={error} onRetry={load} />}
      {user && (
        <section>
          <h3>{l.profile}</h3>
          <KeyValue
            items={[
              [l.email, user.email],
              [l.name, user.name],
              [l.role, <Pill key="r" value={user.role}>{user.role}</Pill>],
              [l.quota, l.quotaVal.replace('{a}', me.quota?.activeRuns ?? 0).replace('{m}', me.quota?.maxRuns ?? '-')],
            ]}
          />
        </section>
      )}
      <section>
        <h3>{l.tokens}</h3>
        <form onSubmit={issue} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', margin: '8px 0' }}>
          <input required maxLength={80} placeholder={l.tokName} aria-label={l.tokName} value={name} onChange={(e) => setName(e.target.value)} />
          <input type="number" min={1} max={365} aria-label={l.days} title={l.days} value={days} onChange={(e) => setDays(e.target.value)} style={{ width: 80 }} />
          <button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>{l.issue}</button>
        </form>
        {fresh && (
          <div style={{ border: '1px solid var(--accent)', borderRadius: 'var(--radius)', padding: 12, margin: '8px 0' }}>
            <strong>{l.newToken}</strong>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '6px 0' }}>
              <code style={{ fontFamily: 'var(--mono)', wordBreak: 'break-all' }}>{fresh.token}</code>
              <CopyButton text={fresh.token} />
            </div>
            <div style={{ color: 'var(--muted)' }}>{l.hint}</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <code style={{ fontFamily: 'var(--mono)', wordBreak: 'break-all' }}>{hint}</code>
              <CopyButton text={hint} />
            </div>
          </div>
        )}
        {tokens.length === 0 ? (
          <p className="empty">{l.noTokens}</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>{l.name2}</th><th>{l.created}</th><th>{l.expires}</th><th>{l.lastUsed}</th><th>{l.revoked}</th><th /></tr>
              </thead>
              <tbody>
                {tokens.map((tk) => (
                  <tr key={tk.id}>
                    <td>{tk.name}</td>
                    <td>{fmt(tk.createdAt) || l.none}</td>
                    <td>{fmt(tk.expiresAt) || l.none}</td>
                    <td>{fmt(tk.lastUsedAt) || l.none}</td>
                    <td>{fmt(tk.revokedAt) || l.none}</td>
                    <td>
                      {!tk.revokedAt && (confirmId === tk.id ? (
                        <span style={{ display: 'inline-flex', gap: 4 }}>
                          <button type="button" className="btn btn-sm btn-danger" onClick={() => revoke(tk.id)}>{l.confirm}</button>
                          <button type="button" className="btn btn-sm" onClick={() => setConfirmId(null)}>{l.cancel}</button>
                        </span>
                      ) : (
                        <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirmId(tk.id)}>{l.revoke}</button>
                      ))}
                    </td>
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
