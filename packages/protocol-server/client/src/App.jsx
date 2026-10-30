import { useEffect, useState } from 'react';
import { t, setLanguage, useLang, getLanguage } from './i18n.js';
import { getJSON, postJSON } from './api.js';
import { Pill } from './components/ui.jsx';
import LoginPage from './pages/LoginPage.jsx';
import MePage from './pages/MePage.jsx';
import ImagesPage from './pages/ImagesPage.jsx';
import BaselinesPage from './pages/BaselinesPage.jsx';
import AdminPage from './pages/AdminPage.jsx';
import RunsPage from './pages/RunsPage.jsx';
import RunDashboardPage from './pages/RunDashboardPage.jsx';
import ServicePage from './pages/ServicePage.jsx';
import LogsPage from './pages/LogsPage.jsx';
import ConformancePage from './pages/ConformancePage.jsx';
import ReadinessPage from './pages/ReadinessPage.jsx';
import CompatPage from './pages/CompatPage.jsx';
import TracePage from './pages/TracePage.jsx';
import ArchivesPage from './pages/ArchivesPage.jsx';
import PlanGapPage from './pages/PlanGapPage.jsx';
import ProtocolPage from './pages/ProtocolPage.jsx';

/**
 * Parses a location hash into a route.
 * @param {string} hash e.g. '#/runs/abc/services/api'
 * @returns {{ name: string, params: Record<string, string> }}
 */
export function parseRoute(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  const [pathPart] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
  if (parts[0] === 'login') return { name: 'login', params: {} };
  if (parts[0] === 'me') return { name: 'me', params: {} };
  if (parts[0] === 'images') return { name: 'images', params: {} };
  if (parts[0] === 'readiness') return { name: 'readiness', params: {} };
  if (parts[0] === 'compat') return { name: 'compat', params: {} };
  if (parts[0] === 'archives') return { name: 'archives', params: {} };
  if (parts[0] === 'admin') return { name: 'admin', params: {} };
  if (parts[0] === 'baselines') {
    return parts[1] ? { name: 'baseline', params: { name: parts.slice(1).join('/') } } : { name: 'baselines', params: {} };
  }
  if (parts[0] === 'protocols' && parts[1] && parts[2] === 'versions' && parts[3] && parts.length === 4) {
    return { name: 'protocol', params: { ref: parts[1], version: parts[3] } };
  }
  if (parts[0] !== 'runs') return { name: 'runs', params: {} };
  if (parts.length === 1) return { name: 'runs', params: {} };
  const runId = parts[1];
  if (parts.length === 2) return { name: 'run', params: { runId } };
  if (parts[2] === 'services' && parts[3] && parts[4] === 'plan' && parts.length === 5) {
    return { name: 'planGap', params: { runId, serviceId: parts[3] } };
  }
  if (parts[2] === 'traces' && parts[3]) return { name: 'trace', params: { runId, traceId: parts[3] } };
  if (parts[2] === 'services' && parts[3]) return { name: 'service', params: { runId, serviceId: parts[3] } };
  if (parts[2] === 'logs') return { name: 'logs', params: { runId } };
  if (parts[2] === 'conformance' && parts[3]) return { name: 'conformance', params: { runId, reportId: parts[3] } };
  return { name: 'notFound', params: {} };
}

function useHashRoute() {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

function useHealth() {
  const [state, setState] = useState('unknown');
  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const h = await getJSON('/health');
        if (alive) setState(h && h.ok === false ? 'down' : 'ok');
      } catch {
        if (alive) setState('down');
      }
    };
    poll();
    const id = setInterval(poll, 10000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);
  return state;
}

const NAV = {
  ko: { images: '이미지', baselines: 'Baseline', readiness: '준비도', compat: '호환성', archives: '아카이브', admin: '관리', logout: '로그아웃' },
  en: { images: 'Images', baselines: 'Baselines', readiness: 'Readiness', compat: 'Compat', archives: 'Archives', admin: 'Admin', logout: 'Log out' },
};

function useMe(routeName) {
  const [me, setMe] = useState(null);
  useEffect(() => {
    let alive = true;
    getJSON('/me')
      .then((m) => alive && setMe(m))
      .catch(() => alive && setMe(null));
    return () => {
      alive = false;
    };
  }, [routeName === 'login']);
  return [me, setMe];
}

export default function App() {
  const route = useHashRoute();
  const lang = useLang();
  const health = useHealth();
  const [me, setMe] = useMe(route.name);
  const L = NAV[getLanguage()] || NAV.ko;
  const authMode = me?.server?.authMode;
  const isAdmin = me?.user?.role === 'admin';

  const logout = async () => {
    try {
      await postJSON('/auth/logout');
    } catch {
      // ignore: leave to login page anyway
    }
    setMe(null);
    window.location.hash = '#/login';
  };

  const toggleLanguage = () => setLanguage(lang === 'ko' ? 'en' : 'ko');

  let page;
  switch (route.name) {
    case 'run':
      page = <RunDashboardPage runId={route.params.runId} me={me?.user} />;
      break;
    case 'service':
      page = <ServicePage runId={route.params.runId} serviceId={route.params.serviceId} me={me?.user} />;
      break;
    case 'logs':
      page = <LogsPage runId={route.params.runId} />;
      break;
    case 'conformance':
      page = <ConformancePage runId={route.params.runId} reportId={route.params.reportId} />;
      break;
    case 'readiness':
      page = <ReadinessPage />;
      break;
    case 'compat':
      page = <CompatPage />;
      break;
    case 'archives':
      page = <ArchivesPage />;
      break;
    case 'trace':
      page = <TracePage runId={route.params.runId} traceId={route.params.traceId} />;
      break;
    case 'planGap':
      page = <PlanGapPage runId={route.params.runId} serviceId={route.params.serviceId} />;
      break;
    case 'protocol':
      page = <ProtocolPage protocolRef={route.params.ref} version={route.params.version} />;
      break;
    case 'login':
      page = <LoginPage />;
      break;
    case 'me':
      page = <MePage />;
      break;
    case 'images':
      page = <ImagesPage />;
      break;
    case 'baselines':
    case 'baseline':
      page = <BaselinesPage name={route.params.name} />;
      break;
    case 'admin':
      page = <AdminPage />;
      break;
    case 'notFound':
      page = <p className="empty">{t('common.notFound')}</p>;
      break;
    default:
      page = <RunsPage />;
  }

  return (
    <div className="app" key={lang}>
      <header className="app-header">
        <a className="brand" href="#/runs">{t('app.title')}</a>
        <nav>
          <a href="#/runs">{t('nav.runs')}</a>
          <a href="#/images">{L.images}</a>
          <a href="#/baselines">{L.baselines}</a>
          <a href="#/readiness">{L.readiness}</a>
          <a href="#/compat">{L.compat}</a>
          <a href="#/archives">{L.archives}</a>
          {isAdmin && <a href="#/admin">{L.admin}</a>}
        </nav>
        {me?.user && (
          <a className="app-user" href="#/me" title={me.user.name}>
            {me.user.email} <Pill value={me.user.role}>{me.user.role}</Pill>
          </a>
        )}
        {me && authMode === 'google' && (
          <button type="button" className="lang-toggle" onClick={logout}>{L.logout}</button>
        )}
        <span className={`health health-${health}`} title={t(`health.${health}`)}>
          <span className="dot" />
          {t(`health.${health}`)}
        </span>
        <button type="button" className="lang-toggle" onClick={toggleLanguage}>
          {lang === 'ko' ? 'English' : '한국어'}
        </button>
      </header>
      <main className="app-main">{page}</main>
    </div>
  );
}
