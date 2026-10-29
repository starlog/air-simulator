import { addMessages, t, useLang } from '../i18n.js';

export const messages = {
  ko: { 'trace.title': '트레이스', 'trace.stub': '준비 중' },
  en: { 'trace.title': 'Trace', 'trace.stub': 'Coming soon' },
};
addMessages(messages);

/** Stub page; the feature task replaces the body. */
export default function TracePage(props) {
  useLang();
  return (
    <section>
      <h2>{t('trace.title')}</h2>
      <p className="empty">{t('trace.stub')}</p>
    </section>
  );
}
