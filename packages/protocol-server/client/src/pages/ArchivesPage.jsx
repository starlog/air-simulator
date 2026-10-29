import { addMessages, t, useLang } from '../i18n.js';

export const messages = {
  ko: { 'archives.title': '아카이브', 'archives.stub': '준비 중' },
  en: { 'archives.title': 'Archives', 'archives.stub': 'Coming soon' },
};
addMessages(messages);

/** Stub page; the feature task replaces the body. */
export default function ArchivesPage(props) {
  useLang();
  return (
    <section>
      <h2>{t('archives.title')}</h2>
      <p className="empty">{t('archives.stub')}</p>
    </section>
  );
}
