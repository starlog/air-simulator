import { t } from '../i18n.js';

/** Placeholder page; implemented by another task. */
export default function RunDashboardPage({ runId }) {
  return (
    <section className="page">
      <h1 className="page-title">{t('run.title')}</h1>
      <p className="empty">{t('common.notImplemented')}</p>
    </section>
  );
}
