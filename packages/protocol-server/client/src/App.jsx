import { useEffect, useState } from 'react';
import { t, getLanguage, setLanguage } from './i18n.js';
import RunsPage from './pages/RunsPage.jsx';
import RunDashboardPage from './pages/RunDashboardPage.jsx';
import ServicePage from './pages/ServicePage.jsx';
import LogsPage from './pages/LogsPage.jsx';
import ConformancePage from './pages/ConformancePage.jsx';

/**
 * Parses a location hash into a route.
 * @param {string} hash e.g. '#/runs/abc/services/api'
 * @returns {{ name: string, params: Record<string, string> }}
 */
export function parseRoute(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  const [pathPart] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
  if (parts[0] !== 'runs') return { name: 'runs', params: {} };
  if (parts.length === 1) return { name: 'runs', params: {} };
  const runId = parts[1];
  if (parts.length === 2) return { name: 'run', params: { runId } };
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

export default function App() {
  const route = useHashRoute();
  const [lang, setLang] = useState(getLanguage());

  const toggleLanguage = () => {
    const next = lang === 'ko' ? 'en' : 'ko';
    setLanguage(next);
    setLang(next);
  };

  let page;
  switch (route.name) {
    case 'run':
      page = <RunDashboardPage runId={route.params.runId} />;
      break;
    case 'service':
      page = <ServicePage runId={route.params.runId} serviceId={route.params.serviceId} />;
      break;
    case 'logs':
      page = <LogsPage runId={route.params.runId} />;
      break;
    case 'conformance':
      page = <ConformancePage runId={route.params.runId} reportId={route.params.reportId} />;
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
        </nav>
        <button type="button" className="lang-toggle" onClick={toggleLanguage}>
          {lang === 'ko' ? 'English' : '한국어'}
        </button>
      </header>
      <main className="app-main">{page}</main>
    </div>
  );
}
