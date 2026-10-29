import { addMessages, t, useLang } from '../i18n.js';

export const messages = {
  ko: { 'compat.title': '호환성', 'compat.stub': '준비 중' },
  en: { 'compat.title': 'Compatibility', 'compat.stub': 'Coming soon' },
};
addMessages(messages);

/** Stub page; the feature task replaces the body. */
export default function CompatPage(props) {
  useLang();
  return (
    <section>
      <h2>{t('compat.title')}</h2>
      <p className="empty">{t('compat.stub')}</p>
    </section>
  );
}
