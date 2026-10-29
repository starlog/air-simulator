import { addMessages, t, useLang } from '../i18n.js';

export const messages = {
  ko: { 'readiness.title': '준비도', 'readiness.stub': '준비 중' },
  en: { 'readiness.title': 'Readiness', 'readiness.stub': 'Coming soon' },
};
addMessages(messages);

/** Stub page; the feature task replaces the body. */
export default function ReadinessPage(props) {
  useLang();
  return (
    <section>
      <h2>{t('readiness.title')}</h2>
      <p className="empty">{t('readiness.stub')}</p>
    </section>
  );
}
