import { useEffect, useState } from 'react';
import { t, useLang } from '../i18n.js';

/** Status/decision pill; the value doubles as the CSS modifier (pill-<value>). */
export function Pill({ value, children, title }) {
  const key = String(value ?? 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return (
    <span className={`pill pill-${key}`} title={title}>
      {children ?? String(value ?? '')}
    </span>
  );
}

/** Definition list from `items` ([[label, value]] or { label: value }). */
export function KeyValue({ items, className = '' }) {
  const entries = Array.isArray(items) ? items : Object.entries(items || {});
  return (
    <dl className={`kv ${className}`}>
      {entries.map(([k, v]) => (
        <div key={k} style={{ display: 'contents' }}>
          <dt>{k}</dt>
          <dd>{v ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Toolbar({ children, className = '' }) {
  return <div className={`toolbar ${className}`}>{children}</div>;
}

export function EmptyState({ title, children }) {
  useLang();
  return (
    <div className="empty-state">
      <div className="title">{title ?? t('common.empty')}</div>
      {children}
    </div>
  );
}

/** Shows an ApiError/Error (with optional `errors` list) and an optional retry button. */
export function ErrorBanner({ error, onRetry }) {
  useLang();
  if (!error) return null;
  const list = Array.isArray(error.errors) ? error.errors : [];
  return (
    <div className="error-banner" role="alert">
      <div className="grow">
        <div>{error.message || t('common.error')}{error.code ? ` (${error.code})` : ''}</div>
        {list.length > 0 && (
          <ul>
            {list.map((e, i) => (
              <li key={i}>{typeof e === 'string' ? e : e.message || JSON.stringify(e)}</li>
            ))}
          </ul>
        )}
      </div>
      {onRetry && (
        <button type="button" className="btn btn-sm" onClick={onRetry}>{t('common.retry')}</button>
      )}
    </div>
  );
}

/** Right-side drawer; closes on Escape or backdrop click. */
export function Drawer({ open, title, onClose, children }) {
  useLang();
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <>
      <div className="drawer-backdrop" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true">
        <div className="drawer-head">
          <h2>{title}</h2>
          <button type="button" className="btn btn-sm" onClick={onClose}>{t('common.close')}</button>
        </div>
        <div className="drawer-body">{children}</div>
      </aside>
    </>
  );
}

/** Controlled tabs: tabs = [{ id, label }]. */
export function Tabs({ tabs, active, onChange }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={tab.id === active}
          className={`tab${tab.id === active ? ' active' : ''}`}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

function JsonNode({ name, value, depth, defaultOpen }) {
  const isArr = Array.isArray(value);
  const isObj = value !== null && typeof value === 'object';
  const [open, setOpen] = useState(depth < defaultOpen);
  const label = name !== undefined && <><span className="jv-key">{JSON.stringify(String(name))}</span>: </>;
  if (!isObj) {
    let cls = 'jv-null';
    if (typeof value === 'string') cls = 'jv-string';
    else if (typeof value === 'number') cls = 'jv-number';
    else if (typeof value === 'boolean') cls = 'jv-bool';
    return (
      <div>{label}<span className={cls}>{value === undefined ? 'undefined' : JSON.stringify(value)}</span></div>
    );
  }
  const keys = isArr ? value.map((_, i) => i) : Object.keys(value);
  const [openCh, closeCh] = isArr ? ['[', ']'] : ['{', '}'];
  return (
    <div>
      <button type="button" className="jv-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? '▾' : '▸'}
      </button>
      {label}{openCh}
      {!open && <span className="jv-meta"> {keys.length} … </span>}
      {!open && closeCh}
      {open && keys.length > 0 && (
        <div className="jv-children">
          {keys.map((k) => (
            <JsonNode key={k} name={isArr ? undefined : k} value={value[k]} depth={depth + 1} defaultOpen={defaultOpen} />
          ))}
        </div>
      )}
      {open && closeCh}
    </div>
  );
}

/** Collapsible JSON tree. Strings that parse as JSON objects are shown parsed. */
export function JsonView({ value, defaultOpen = 2 }) {
  let v = value;
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      if (parsed !== null && typeof parsed === 'object') v = parsed;
    } catch {
      // plain string
    }
  }
  return (
    <div className="json-view">
      <JsonNode value={v} depth={0} defaultOpen={defaultOpen} />
    </div>
  );
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

/** Copies `text` (string, or a function returning a string) to the clipboard. */
export function CopyButton({ text, label, className = 'btn btn-sm' }) {
  useLang();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return undefined;
    const id = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(id);
  }, [done]);
  const onClick = async () => {
    const s = typeof text === 'function' ? text() : text;
    setDone(await copyText(String(s ?? '')));
  };
  return (
    <button type="button" className={className} onClick={onClick}>
      {done ? t('common.copied') : label ?? t('common.copy')}
    </button>
  );
}
