// Zoom of a topology diagram: zoom out, the current size, zoom in, 1:1.
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { getLanguage, useLang } from '../i18n.js';

const L = {
  ko: { group: '확대/축소', zoomIn: '확대', zoomOut: '축소', actual: '실제 크기(1:1)로 보기', fit: '맞춤' },
  en: { group: 'Zoom', zoomIn: 'Zoom in', zoomOut: 'Zoom out', actual: 'View at actual size (1:1)', fit: 'Fit' },
};
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const EPS = 0.001;

/**
 * Zoom state of a diagram in a scrolling box. Changing it keeps the middle of what is shown in the middle of the box.
 * @param {number|null} initial null: the diagram fits its box until a button is used.
 * @param {() => number} [measure] The factor the diagram is drawn at while it fits.
 * @returns {{ zoom: number|null, scrollRef: object, controls: object }}
 */
export function useZoom(initial = 1, measure = () => 1) {
  const [zoom, setZoom] = useState(initial);
  const scrollRef = useRef(null);
  const middle = useRef(null);
  const change = useCallback((next) => {
    const el = scrollRef.current;
    middle.current = el?.scrollWidth ? (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth : null;
    setZoom(next);
  }, []);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && middle.current !== null) el.scrollLeft = middle.current * el.scrollWidth - el.clientWidth / 2;
    middle.current = null;
  }, [zoom]);
  const now = zoom ?? (measure() || 1);
  const zoomIn = ZOOM_STEPS.find((s) => s > now + EPS);
  const zoomOut = [...ZOOM_STEPS].reverse().find((s) => s < now - EPS);
  return { zoom, scrollRef, controls: { zoom, zoomIn, zoomOut, set: change } };
}

export function ZoomControls({ controls }) {
  useLang();
  const l = L[getLanguage()] || L.ko;
  const { zoom, zoomIn, zoomOut, set } = controls;
  return (
    <div className="topo-zoom" role="group" aria-label={l.group} data-testid="topo-zoom">
      <button type="button" className="btn btn-sm" data-testid="topo-zoom-out" aria-label={l.zoomOut} title={l.zoomOut} disabled={zoomOut === undefined} onClick={() => set(zoomOut)}>−</button>
      <span className="topo-zoom-value" data-testid="topo-zoom-value" aria-live="polite">{zoom === null ? l.fit : `${Math.round(zoom * 100)}%`}</span>
      <button type="button" className="btn btn-sm" data-testid="topo-zoom-in" aria-label={l.zoomIn} title={l.zoomIn} disabled={zoomIn === undefined} onClick={() => set(zoomIn)}>+</button>
      <button type="button" className={`btn btn-sm${zoom === 1 ? ' btn-primary' : ''}`} data-testid="topo-zoom-actual" aria-pressed={zoom === 1} title={l.actual} onClick={() => set(1)}>1:1</button>
    </div>
  );
}
