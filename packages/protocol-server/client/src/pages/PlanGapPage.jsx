import { addMessages, t, useLang } from '../i18n.js';

export const messages = {
  ko: { 'plangap.title': 'Plan 격차', 'plangap.stub': '준비 중' },
  en: { 'plangap.title': 'Plan gap', 'plangap.stub': 'Coming soon' },
};
addMessages(messages);

/** Stub page; the feature task replaces the body. */
export default function PlanGapPage(props) {
  useLang();
  return (
    <section>
      <h2>{t('plangap.title')}</h2>
      <p className="empty">{t('plangap.stub')}</p>
    </section>
  );
}
