import { t } from '../i18n.js';

/** Placeholder page; implemented by another task. */
export default function ConformancePage({ runId, reportId }) {
  return (
    <section className="page">
      <h1 className="page-title">{t('conformance.title')}</h1>
      <p className="empty">{t('common.notImplemented')}</p>
    </section>
  );
}
