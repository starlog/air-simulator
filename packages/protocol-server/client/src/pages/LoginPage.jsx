import { getLanguage, useLang } from '../i18n.js';

const L = {
  ko: {
    title: '로그인',
    hint: '회사 Google 계정으로 로그인해 주세요.',
    button: 'Google로 로그인',
    'domain-not-allowed': '이 Google 계정의 도메인은 허용되지 않습니다. 허용된 회사 계정으로 다시 시도해 주세요.',
    other: '로그인에 실패했습니다.',
  },
  en: {
    title: 'Sign in',
    hint: 'Sign in with your company Google account.',
    button: 'Sign in with Google',
    'domain-not-allowed': 'The domain of this Google account is not allowed. Please retry with an allowed company account.',
    other: 'Sign-in failed.',
  },
};

function hashError() {
  const q = String(window.location.hash).split('?')[1] || '';
  return new URLSearchParams(q).get('error');
}

export default function LoginPage() {
  useLang();
  const l = L[getLanguage()] || L.ko;
  const error = hashError();
  const login = () => {
    // Come back to the page the user was on, unless that was the login page itself.
    const h = window.location.hash;
    const returnTo = h.startsWith('#/login') || !h ? '/#/me' : `/${h}`;
    window.location = `/api/sim/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
  };
  return (
    <div style={{ maxWidth: 420, margin: '64px auto', textAlign: 'center' }}>
      <h2>{l.title}</h2>
      <p style={{ color: 'var(--muted)' }}>{l.hint}</p>
      {error && (
        <div role="alert" style={{ border: '1px solid var(--bad)', color: 'var(--bad)', borderRadius: 'var(--radius)', padding: '8px 12px', margin: '12px 0' }}>
          {l[error] || l.other}
        </div>
      )}
      <button type="button" className="btn btn-primary" onClick={login}>{l.button}</button>
    </div>
  );
}
