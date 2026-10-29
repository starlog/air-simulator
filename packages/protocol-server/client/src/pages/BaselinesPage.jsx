import { EmptyState } from '../components/ui.jsx';
import { getLanguage, useLang } from '../i18n.js';

const L = {
  ko: { title: 'Baseline', body: '준비 중입니다.' },
  en: { title: 'Baselines', body: 'Coming soon.' },
};

// Placeholder; replaced by a later task.
export default function BaselinesPage() {
  useLang();
  const l = L[getLanguage()] || L.ko;
  return (
    <EmptyState title={l.title}>
      <p>{l.body}</p>
    </EmptyState>
  );
}
