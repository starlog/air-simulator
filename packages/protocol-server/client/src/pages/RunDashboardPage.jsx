import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { addMessages, t, useLang } from '../i18n.js';
import { apiPut, getJSON, postJSON, openStream } from '../api.js';
import { ErrorBanner, EmptyState, Pill } from '../components/ui.jsx';
import { Topology } from '../components/Topology.jsx';
import { ContainerTopology } from '../components/ContainerTopology.jsx';
import { Widget } from '../components/widgets.jsx';
import './dashboard.css';

// Run dashboard (FR-8.2, FR-8-B): built only from the Layout document (GET /runs/:id/layout):
// KPI row (layout.kpis), topology panel, then one section per layout group with service cards
// (or a dense list when layout.mode is 'compact').

export const messages = {
  ko: {
    'dash.rps': '총 RPS',
    'dash.errorRate': '오류율',
    'dash.p95': 'p95 지연',
    'dash.ratio': '결정 비율',
    'dash.ingestLag': '수집 지연',
    'dash.ingestLagSub': '프록시 대기 이벤트',
    'dash.dropped': '유실 이벤트',
    'dash.violations': '감사 위반',
    'dash.validationViolations': '스키마 검증 위반 {n}건',
    'dash.bypass': '우회',
    'dash.simulate': '시뮬레이션',
    'dash.reject': '거부',
    'dash.timeline': '상태 이력',
    'dash.expose': '노출 URL',
    'dash.logs': '로그',
    'dash.group.infra': '인프라',
    'dash.group.clients': '클라이언트',
    'dash.detail': '상세',
    'dash.restart': '재시작',
    'dash.stop': 'Run 중지',
    'dash.rerun': '다시 실행',
    'dash.loadConfig': '설정 불러오기',
    'dash.stopConfirm': '이 Run을 중지할까요?',
    'dash.gap': '시뮬레이션 {simulate} / 거부 {reject} (전체 {total})',
    'dash.gapShort': '{simulate}/{reject}/{total}',
    'dash.noGap': '격차 없음',
    'dash.calls': '받은 호출',
    'dash.sent': '보낸 호출',
    'dash.sentErrors': '오류 {n}',
    'dash.errors': '오류',
    'dash.virtual': '가상',
    'dash.replicas': '복제본 {ready}/{n}',
    'dash.replicas.title': '복제본 상태',
    'dash.egress': '외부 egress',
    'dash.egress.title': '허용된 외부 호스트: {hosts}',
    'dash.egress.panel': '외부 egress 허용',
    'dash.tls': 'TLS',
    'dash.tls.title': 'TLS {mode} (포트 {port})',
    'dash.noServices': '서비스가 없습니다.',
    'dash.live': '실시간',
    'dash.offline': '연결 끊김',
    'dash.expiryWarn': '이 Run은 {time} 후 만료됩니다.',
    'dash.idleWarn': '활동이 없어 {time} 후 자동 중지될 수 있습니다.',
    'dash.extend': '연장',
    'dash.expired': '만료 임박',
    'dash.topology': '토폴로지',
    'dash.topoView': '토폴로지 보기',
    'dash.topoView.services': '서비스',
    'dash.topoView.containers': '컨테이너',
    'dash.loading': '레이아웃을 불러오는 중…',
    'dash.col.service': '서비스',
    'dash.col.status': '상태',
    'dash.col.image': '이미지',
    'dash.col.versions': '버전 (S → T)',
    'dash.col.gap': '격차 (시뮬/거부/전체)',
    'dash.col.calls': '호출',
    'dash.col.errorRate': '오류율',
    'dash.col.p95': 'p95',
    'dash.col.links': '바로가기',
    'dash.noTabs': '표시할 위젯이 없습니다.',
    'dash.swap': '교체',
    'dash.swap.title': 'Target 교체 ({service})',
    'dash.swap.image': '새 이미지',
    'dash.swap.start': '교체 시작',
    'dash.swap.toVirtual': '가상으로 전환',
    'dash.swap.status.running': '교체 중',
    'dash.swap.status.done': '교체 완료',
    'dash.swap.status.failed': '교체 실패',
    'dash.swap.status.rolled-back': '교체 롤백됨',
    'dash.swaps': '교체 이력',
    'dash.swaps.col.time': '시작',
    'dash.swaps.col.service': '서비스',
    'dash.swaps.col.change': '변경',
    'dash.swaps.col.status': '결과',
    'dash.swaps.col.actor': '실행자',
    'dash.swaps.col.error': '오류',
    'dash.cancel': '취소',
    'dash.tUpdate': 'T 갱신 가능',
    'dash.tUpdate.approve': '승인',
    'dash.tUpdate.draft': '작업본 {version}',
    'dash.tUpdate.approved': '{service}: 새 T 적용 완료 (플랜 rev {revision})',
    'dash.layout.edit': '레이아웃 편집',
    'dash.layout.title': '레이아웃 편집',
    'dash.layout.size': '크기',
    'dash.layout.size.s': '작게',
    'dash.layout.size.m': '보통',
    'dash.layout.size.l': '한 줄 전체',
    'dash.layout.hidden': '숨김',
    'dash.layout.up': '{service} 위로',
    'dash.layout.down': '{service} 아래로',
    'dash.layout.reuse': '이 구성 이름({name})에 재사용',
    'dash.layout.save': '저장',
    'dash.layout.saved': '레이아웃을 저장했습니다.',
  },
  en: {
    'dash.rps': 'Total RPS',
    'dash.errorRate': 'Error rate',
    'dash.p95': 'p95 latency',
    'dash.ratio': 'Decision ratio',
    'dash.ingestLag': 'Ingest lag',
    'dash.ingestLagSub': 'events queued at proxies',
    'dash.dropped': 'Dropped events',
    'dash.violations': 'Audit violations',
    'dash.validationViolations': '{n} schema validation violations',
    'dash.bypass': 'bypass',
    'dash.simulate': 'simulate',
    'dash.reject': 'reject',
    'dash.timeline': 'Status history',
    'dash.expose': 'Exposed URLs',
    'dash.logs': 'Logs',
    'dash.group.infra': 'Infrastructure',
    'dash.group.clients': 'Clients',
    'dash.detail': 'Detail',
    'dash.restart': 'Restart',
    'dash.stop': 'Stop run',
    'dash.rerun': 'Run again',
    'dash.loadConfig': 'Load config',
    'dash.stopConfirm': 'Stop this run?',
    'dash.gap': 'simulate {simulate} / reject {reject} of {total}',
    'dash.gapShort': '{simulate}/{reject}/{total}',
    'dash.noGap': 'No gap',
    'dash.calls': 'Calls received',
    'dash.sent': 'Calls sent',
    'dash.sentErrors': '{n} errors',
    'dash.errors': 'Errors',
    'dash.virtual': 'virtual',
    'dash.replicas': 'Replicas {ready}/{n}',
    'dash.replicas.title': 'Replica states',
    'dash.egress': 'External egress',
    'dash.egress.title': 'Allowed external hosts: {hosts}',
    'dash.egress.panel': 'External egress allowed',
    'dash.tls': 'TLS',
    'dash.tls.title': 'TLS {mode} (port {port})',
    'dash.noServices': 'No services.',
    'dash.live': 'Live',
    'dash.offline': 'Disconnected',
    'dash.expiryWarn': 'This run expires in {time}.',
    'dash.idleWarn': 'Due to inactivity this run may be stopped in {time}.',
    'dash.extend': 'Extend',
    'dash.expired': 'about to expire',
    'dash.topology': 'Topology',
    'dash.topoView': 'Topology view',
    'dash.topoView.services': 'Services',
    'dash.topoView.containers': 'Containers',
    'dash.loading': 'Loading the layout…',
    'dash.col.service': 'Service',
    'dash.col.status': 'Status',
    'dash.col.image': 'Image',
    'dash.col.versions': 'Versions (S → T)',
    'dash.col.gap': 'Gap (sim/rej/total)',
    'dash.col.calls': 'Calls',
    'dash.col.errorRate': 'Error rate',
    'dash.col.p95': 'p95',
    'dash.col.links': 'Links',
    'dash.noTabs': 'No widgets to show.',
    'dash.swap': 'Swap',
    'dash.swap.title': 'Swap Target ({service})',
    'dash.swap.image': 'New image',
    'dash.swap.start': 'Start swap',
    'dash.swap.toVirtual': 'Make virtual',
    'dash.swap.status.running': 'Swapping',
    'dash.swap.status.done': 'Swapped',
    'dash.swap.status.failed': 'Swap failed',
    'dash.swap.status.rolled-back': 'Swap rolled back',
    'dash.swaps': 'Swap history',
    'dash.swaps.col.time': 'Started',
    'dash.swaps.col.service': 'Service',
    'dash.swaps.col.change': 'Change',
    'dash.swaps.col.status': 'Result',
    'dash.swaps.col.actor': 'By',
    'dash.swaps.col.error': 'Error',
    'dash.cancel': 'Cancel',
    'dash.tUpdate': 'T update available',
    'dash.tUpdate.approve': 'Approve',
    'dash.tUpdate.draft': 'working copy {version}',
    'dash.tUpdate.approved': '{service}: new T applied (plan rev {revision})',
    'dash.layout.edit': 'Edit layout',
    'dash.layout.title': 'Edit layout',
    'dash.layout.size': 'Size',
    'dash.layout.size.s': 'Small',
    'dash.layout.size.m': 'Medium',
    'dash.layout.size.l': 'Full row',
    'dash.layout.hidden': 'Hidden',
    'dash.layout.up': 'Move {service} up',
    'dash.layout.down': 'Move {service} down',
    'dash.layout.reuse': 'Reuse for this config name ({name})',
    'dash.layout.save': 'Save',
    'dash.layout.saved': 'Layout saved.',
  },
};
addMessages(messages);

const WINDOW_MS = 5 * 60 * 1000;
// Topology view of the dashboard ('services' | 'containers'), remembered per browser.
const TOPO_VIEW_KEY = 'airsim.dashboard.topologyView';
const TOPO_VIEWS = ['services', 'containers'];
function readTopoView() {
  try {
    const v = globalThis.localStorage?.getItem(TOPO_VIEW_KEY);
    return TOPO_VIEWS.includes(v) ? v : 'services';
  } catch {
    return 'services';
  }
}
function writeTopoView(v) {
  try {
    globalThis.localStorage?.setItem(TOPO_VIEW_KEY, v);
  } catch {
    // storage unavailable (private mode, quota): the choice lasts for this page only
  }
}
const FINISHED = new Set(['stopped', 'failed']);
const RATE_WINDOW_S = 30;
const DEFAULT_KPIS = ['rps', 'errorRate', 'p95', 'decisionRatio', 'ingestLag', 'dropped', 'auditViolations'];
const OPS_GROUP_BY = 'serviceId,operationKey,decision,statusClass,direction';
const PEERS_GROUP_BY = 'serviceId,peer,direction';
/** A call this service made through its proxy, not one it received. */
const isSent = (row) => row.group?.direction === 'egress';
const STEP_SECONDS = { '5s': 5, '1m': 60, '5m': 300 };

const WARN_MS = 15 * 60 * 1000;
const enc = encodeURIComponent;
/** String form of a server value (objects/arrays are never rendered as React children). */
const str = (v) => (v === null || v === undefined || typeof v === 'object' ? '' : String(v));
const arr = (v) => (Array.isArray(v) ? v : []);
const fmtRemaining = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const fmtPct = (v) => `${((v || 0) * 100).toFixed(v > 0 && v < 0.001 ? 2 : 1)}%`;
const fmtMs = (v) => (Number.isFinite(v) && v > 0 ? `${v >= 100 ? Math.round(v) : v.toFixed(1)} ms` : '—');
const fmtTime = (v) => (v ? new Date(v).toLocaleTimeString() : '');
const tagOf = (image) => (image ? image.split('/').pop() : '');

/** Grid columns for a viewport width: 4 at >= 1920px, 3 at >= 1280px, 1 below 768px, else 2. */
export function columnsFor(width) {
  const w = Number(width) || 0;
  if (w >= 1920) return 4;
  if (w >= 1280) return 3;
  if (w >= 768) return 2;
  return 1;
}

/** Columns a card of `size` spans (s = 1, m = 2, l = full row), clamped to the column count. */
/**
 * Columns a group section takes in the dashboard grid: what its cards need, at most the whole row. Groups share
 * one grid so that small groups sit side by side instead of stacking with an empty right half.
 */
export function groupSpan(cards, cols) {
  const need = arr(cards).reduce((sum, c) => sum + spanFor(str(c?.size), cols), 0);
  return Math.max(1, Math.min(need, cols));
}

export function spanFor(size, cols) {
  const want = size === 'l' ? cols : size === 'm' ? 2 : 1;
  return Math.max(1, Math.min(want, cols));
}

/**
 * Aggregates metric rows (grouped by service and decision, ...) into KPI values and per-service counters. A service's
 * count, errors and p95 are about the calls it received; the calls it made are kept apart in sent / sentErrors.
 */
export function summarizeMetrics(rows, now = Date.now()) {
  const decisions = { bypass: 0, simulate: 0, reject: 0 };
  const perService = {};
  let count = 0;
  let errors = 0;
  let recent = 0;
  let p95 = 0;
  for (const r of rows || []) {
    const c = r.count || 0;
    const tMs = r.t ? new Date(r.t).getTime() : now;
    count += c;
    errors += r.errors || 0;
    if (tMs >= now - RATE_WINDOW_S * 1000 - 5000) recent += c;
    if (r.p95 > p95) p95 = r.p95;
    const d = r.group?.decision;
    if (d in decisions) decisions[d] += c;
    const sid = r.group?.service ?? r.group?.serviceId;
    if (sid) {
      const s = (perService[sid] ||= { count: 0, errors: 0, p95: 0, sent: 0, sentErrors: 0 });
      if (isSent(r)) {
        s.sent += c;
        s.sentErrors += r.errors || 0;
      } else {
        s.count += c;
        s.errors += r.errors || 0;
        if (c > 0 && r.p95 > s.p95) s.p95 = r.p95;
      }
    }
  }
  return {
    rps: recent / RATE_WINDOW_S,
    errorRate: count ? errors / count : 0,
    p95,
    decisions,
    decisionTotal: decisions.bypass + decisions.simulate + decisions.reject,
    perService,
  };
}

/** Orders services by ui.order, then so that dependencies come first. */
export function orderServices(list) {
  const byId = new Map(list.map((s) => [s.serviceId, s]));
  const sorted = [...list].sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || a.serviceId.localeCompare(b.serviceId));
  const out = [];
  const seen = new Set();
  const visit = (s) => {
    if (seen.has(s.serviceId)) return;
    seen.add(s.serviceId);
    for (const d of s.dependsOn || []) {
      const dep = byId.get(d);
      if (dep) visit(dep);
    }
    out.push(s);
  };
  sorted.forEach(visit);
  return out;
}

/** Viewport width, updated on resize. */
function useViewportWidth() {
  const read = () => (typeof window !== 'undefined' ? window.innerWidth : 1920);
  const [width, setWidth] = useState(read);
  useEffect(() => {
    const on = () => setWidth(read());
    on();
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return width;
}

/** Groups metric rows by group.serviceId. */
function byService(rows) {
  const out = new Map();
  for (const r of rows) {
    const sid = str(r?.group?.serviceId);
    if (!sid) continue;
    if (!out.has(sid)) out.set(sid, []);
    out.get(sid).push(r);
  }
  return out;
}

function Kpi({ type, label, value, sub, children }) {
  return (
    <div className="dash-kpi" data-kpi={type}>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {sub && <div className="sub">{sub}</div>}
      {children}
    </div>
  );
}

function GapBadge({ gap }) {
  const total = Number(gap?.total) || 0;
  if (!total) return null;
  const simulate = Number(gap?.simulate) || 0;
  const reject = Number(gap?.reject) || 0;
  if (simulate + reject === 0) return <span className="badge dash-gap">{t('dash.noGap')}</span>;
  const text = t('dash.gap', { simulate, reject, total });
  return <span className="badge badge-warn dash-gap" title={text}>{text}</span>;
}

function VersionList({ versions }) {
  return arr(versions).map((v, i) => (
    <div className="row dash-version" key={`${str(v?.protocol)}-${i}`}>
      <span>{str(v?.protocol)}</span>
      <span className="mono">{str(v?.supported) || '—'} → {str(v?.target) || '—'}</span>
    </div>
  ));
}

const SWAP_STATUSES = new Set(['running', 'done', 'failed', 'rolled-back']);
const SIZES = ['s', 'm', 'l'];

/** Message text of a server error object ({ code, message }) or an ApiError. */
const errText = (e) => {
  if (!e || typeof e !== 'object') return str(e);
  const msg = str(e.message) || str(e.error);
  const code = str(e.code);
  return code && msg && !msg.includes(code) ? `${msg} (${code})` : msg || code;
};

/** Target update entries of a service document: targetUpdates[] (one per protocol) or targetUpdate. */
export function storedTargetUpdates(svc) {
  const list = Array.isArray(svc?.targetUpdates) ? svc.targetUpdates : svc?.targetUpdate ? [svc.targetUpdate] : [];
  return list.filter((u) => u && typeof u === 'object' && str(u.protocolId) && str(u.available));
}

/** Merges stored and live (SSE alert) target updates of a service, one entry per protocol (the live one wins). */
export function mergeTargetUpdates(stored, live) {
  const by = new Map();
  for (const u of arr(stored)) by.set(str(u.protocolId), u);
  for (const u of arr(live)) if (u && str(u.protocolId) && str(u.available)) by.set(str(u.protocolId), u);
  return [...by.values()];
}

/** Request body of the approve action: POST .../plan/recompile { targetVersions: { protocolId: available } }. */
export function approveBody(updates) {
  const targetVersions = {};
  for (const u of arr(updates)) targetVersions[str(u.protocolId)] = str(u.available);
  return { targetVersions };
}

/**
 * PUT layout/overrides body from the editor state.
 * @param {{ ids: string[], sizes: Record<string,string>, hidden: Record<string,boolean>, touched: string[],
 *   moved: boolean, reuse: boolean }} draft
 * @param {Record<string, object>} existing run.layoutOverrides.cards (kept unless edited)
 */
export function overridesBody(draft, existing = {}) {
  const cards = {};
  const touched = new Set(arr(draft?.touched));
  arr(draft?.ids).forEach((id, i) => {
    const prev = existing && typeof existing[id] === 'object' && existing[id] ? existing[id] : {};
    const c = {};
    if (SIZES.includes(prev.size)) c.size = prev.size;
    if (typeof prev.order === 'number' && Number.isFinite(prev.order)) c.order = prev.order;
    if (touched.has(id) && SIZES.includes(draft.sizes?.[id])) c.size = draft.sizes[id];
    if (draft.moved) c.order = i + 1;
    const hidden = draft.hidden?.[id] === true;
    if (hidden || prev.hidden === true) c.hidden = hidden;
    if (Object.keys(c).length) cards[id] = c;
  });
  return { cards, reuseForName: draft?.reuse === true };
}

function swapLabel(status) {
  return SWAP_STATUSES.has(status) ? t(`dash.swap.status.${status}`) : status;
}

/** Image tag of a swap side ('virtual' for a virtual service). */
function swapSide(side) {
  if (side?.virtual === true) return t('dash.virtual');
  return tagOf(str(side?.image)) || '—';
}

function SwapForm({ serviceId, virtual, onSwap, onClose }) {
  const [image, setImage] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const submit = async (to) => {
    setBusy(true);
    setErr(null);
    try {
      await onSwap(serviceId, to);
      onClose();
    } catch (e) {
      setErr(e);
      setBusy(false);
    }
  };
  return (
    <form
      className="dash-swap-form"
      data-testid="swap-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (image.trim()) submit({ image: image.trim() });
      }}
    >
      <div className="dash-swap-title">{t('dash.swap.title', { service: serviceId })}</div>
      <div className="dash-swap-row">
        <input
          className="dash-input mono"
          name="image"
          aria-label={t('dash.swap.image')}
          placeholder="registry/repo:tag"
          value={image}
          disabled={busy}
          onChange={(e) => setImage(e.target.value)}
        />
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !image.trim()}>{t('dash.swap.start')}</button>
        {!virtual && (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => submit({ virtual: true })}>{t('dash.swap.toVirtual')}</button>
        )}
        <button type="button" className="btn btn-sm" disabled={busy} onClick={onClose}>{t('dash.cancel')}</button>
      </div>
      {err && <div className="dash-swap-error" role="alert">{errText(err)}</div>}
    </form>
  );
}

/** 'T 갱신 가능' badge with the versions and the approve button (FR-1.x §S7). */
function TargetUpdate({ updates, protoName, canApprove, busy, onApprove }) {
  if (!updates.length) return null;
  const versionText = (u) => {
    const avail = str(u.available);
    const draft = avail === 'current' && u.draft && typeof u.draft === 'object' ? t('dash.tUpdate.draft', { version: str(u.draft.version) }) : avail;
    return `${protoName(str(u.protocolId))} ${str(u.current) || '—'} → ${draft}`;
  };
  return (
    <div className="dash-tupdate" data-testid="target-update">
      <span className="badge badge-tupdate">{t('dash.tUpdate')}</span>
      <span className="dash-tupdate-versions">
        {updates.map((u) => <span key={str(u.protocolId)} className="mono">{versionText(u)}</span>)}
      </span>
      {canApprove && (
        <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={onApprove}>{t('dash.tUpdate.approve')}</button>
      )}
    </div>
  );
}

const SWAP_ROW_H = 34;
const SWAP_ROW_H_NARROW = 62;
const SWAP_VISIBLE_ROWS = 8;

/** Swap history of the run (run.swaps), newest first, virtualized. */
function SwapTimeline({ swaps, narrow }) {
  const rows = useMemo(
    () => [...swaps].filter((s) => s && typeof s === 'object').sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? ''))),
    [swaps],
  );
  const scrollRef = useRef(null);
  const rowH = narrow ? SWAP_ROW_H_NARROW : SWAP_ROW_H;
  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => rowH, overscan: 8 });
  useEffect(() => {
    virt.measure();
  }, [rowH, virt]);
  if (!rows.length) return null;
  const height = Math.min(rows.length, SWAP_VISIBLE_ROWS) * rowH;
  return (
    <section className={`dash-swaps${narrow ? ' narrow' : ''}`} data-testid="swap-timeline">
      <h2>{t('dash.swaps')} <span className="muted">{rows.length}</span></h2>
      {!narrow && (
        <div className="dash-srow dash-shead" role="row">
          <span>{t('dash.swaps.col.time')}</span>
          <span>{t('dash.swaps.col.service')}</span>
          <span>{t('dash.swaps.col.change')}</span>
          <span>{t('dash.swaps.col.status')}</span>
          <span>{t('dash.swaps.col.actor')}</span>
          <span>{t('dash.swaps.col.error')}</span>
        </div>
      )}
      <div className="dash-swaps-scroll" ref={scrollRef} style={{ height: `${height}px` }}>
        <div style={{ height: virt.getTotalSize(), position: 'relative', width: '100%' }}>
          {virt.getVirtualItems().map((v) => {
            const s = rows[v.index];
            const status = str(s.status);
            const rev = Number.isFinite(s.from?.planRevision) && Number.isFinite(s.to?.planRevision) ? ` (rev ${s.from.planRevision} → ${s.to.planRevision})` : '';
            const change = `${swapSide(s.from)} → ${swapSide(s.to)}`;
            const changeTitle = `${str(s.from?.image) || t('dash.virtual')} → ${str(s.to?.image) || t('dash.virtual')}${rev}`;
            const actor = str(s.actor?.email) || str(s.actor?.name) || str(s.actor?.id);
            const error = s.error && typeof s.error === 'object' ? errText(s.error) : str(s.error);
            return (
              <div
                key={str(s.swapId) || v.index}
                className="dash-srow"
                role="row"
                data-swap={str(s.swapId)}
                data-status={status}
                style={{ position: 'absolute', top: 0, left: 0, right: 0, height: v.size, transform: `translateY(${v.start}px)` }}
              >
                <span className="s-time" title={str(s.startedAt)}>{fmtTime(s.startedAt)}</span>
                <span className="s-service" title={str(s.serviceId)}><b>{str(s.serviceId)}</b></span>
                <span className="s-change mono" title={changeTitle}>{change}</span>
                <span className="s-status"><Pill value={status || 'unknown'}>{swapLabel(status) || '—'}</Pill></span>
                <span className="s-actor muted" title={actor}>{actor || '—'}</span>
                <span className={`s-error${error ? ' bad' : ''}`} title={error}>{error || '—'}</span>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

/** Layout editing mode (§S13): card size, order, hidden, 'reuse for this config name'. */
function LayoutEditor({ draft, setDraft, configName, saving, error, onSave, onCancel }) {
  const move = (i, d) => setDraft((prev) => {
    const j = i + d;
    if (j < 0 || j >= prev.ids.length) return prev;
    const ids = [...prev.ids];
    [ids[i], ids[j]] = [ids[j], ids[i]];
    return { ...prev, ids, moved: true };
  });
  return (
    <section className="dash-layout-editor" data-testid="layout-editor">
      <div className="dash-le-head">
        <h2>{t('dash.layout.title')}</h2>
        <span className="spacer" />
        {configName && (
          <label className="dash-le-reuse">
            <input
              type="checkbox"
              name="reuseForName"
              checked={draft.reuse}
              disabled={saving}
              onChange={(e) => {
                const reuse = e.target.checked;
                setDraft((prev) => ({ ...prev, reuse }));
              }}
            />
            <span>{t('dash.layout.reuse', { name: configName })}</span>
          </label>
        )}
        <button type="button" className="btn btn-sm btn-primary" disabled={saving} onClick={onSave}>{t('dash.layout.save')}</button>
        <button type="button" className="btn btn-sm" disabled={saving} onClick={onCancel}>{t('dash.cancel')}</button>
      </div>
      {error && <div className="dash-swap-error" role="alert">{errText(error)}</div>}
      <ol className="dash-le-list">
        {draft.ids.map((id, i) => (
          <li key={id} className={`dash-le-row${draft.hidden[id] ? ' is-hidden' : ''}`} data-service={id}>
            <span className="dash-le-name" title={id}>{id}</span>
            <label className="dash-le-size">
              <span className="muted">{t('dash.layout.size')}</span>
              <select
                name={`size-${id}`}
                value={draft.sizes[id] || 's'}
                disabled={saving}
                onChange={(e) => {
                  const size = e.target.value;
                  setDraft((prev) => ({ ...prev, sizes: { ...prev.sizes, [id]: size }, touched: [...new Set([...prev.touched, id])] }));
                }}
              >
                {SIZES.map((s) => <option key={s} value={s}>{t(`dash.layout.size.${s}`)}</option>)}
              </select>
            </label>
            <span className="dash-le-move">
              <button type="button" className="btn btn-sm" aria-label={t('dash.layout.up', { service: id })} title={t('dash.layout.up', { service: id })} disabled={saving || i === 0} onClick={() => move(i, -1)}>↑</button>
              <button type="button" className="btn btn-sm" aria-label={t('dash.layout.down', { service: id })} title={t('dash.layout.down', { service: id })} disabled={saving || i === draft.ids.length - 1} onClick={() => move(i, 1)}>↓</button>
            </span>
            <label className="dash-le-hidden">
              <input
                type="checkbox"
                name={`hidden-${id}`}
                checked={draft.hidden[id] === true}
                disabled={saving}
                onChange={(e) => {
                  const hidden = e.target.checked;
                  setDraft((prev) => ({ ...prev, hidden: { ...prev.hidden, [id]: hidden } }));
                }}
              />
              <span>{t('dash.layout.hidden')}</span>
            </label>
          </li>
        ))}
      </ol>
    </section>
  );
}

function ServiceLinks({ runId, serviceId, canControl, busy, onRestart }) {
  return (
    <>
      <a className="btn btn-sm" href={`#/runs/${enc(runId)}/services/${enc(serviceId)}`}>{t('dash.detail')}</a>
      <a className="btn btn-sm" href={`#/runs/${enc(runId)}/logs?service=${enc(serviceId)}`}>{t('dash.logs')}</a>
      {canControl && (
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onRestart(serviceId)}>{t('dash.restart')}</button>
      )}
    </>
  );
}

/** Replica rows of a service doc (M4 §S5): only present for services with more than one Target. */
function replicasOf(svc) {
  return arr(svc?.replicas)
    .filter((r) => r && typeof r === 'object')
    .map((r, i) => ({ replica: Number.isInteger(r.replica) ? r.replica : i, state: str(r.state) || 'unknown', ip: str(r.ip), restarts: Number(r.restarts) || 0 }));
}

/** TLS serves of a service: the run config is the source (the service doc keeps no `tls` per serve). */
function tlsServesOf(config, svc, serviceId) {
  const fromDoc = arr(svc?.serves).filter((x) => x && typeof x === 'object' && str(x.tls));
  const cfg = arr(config?.services).find((c) => str(c?.id) === serviceId);
  const fromCfg = arr(cfg?.serves).filter((x) => x && typeof x === 'object' && str(x.tls));
  return (fromDoc.length ? fromDoc : fromCfg).map((x) => ({ port: str(x.port), mode: str(x.tls) }));
}

/** Allowed external hosts of a service (run.externalEgress = [{ serviceId, hosts }]). */
function egressHostsOf(run, serviceId) {
  return arr(run?.externalEgress)
    .filter((e) => str(e?.serviceId) === serviceId)
    .flatMap((e) => arr(e.hosts).map((h) => str(h)).filter(Boolean));
}

/** Replica count / TLS / external egress badges of a service (card header and compact row). */
function ServiceBadges({ replicas, tls, egress }) {
  useLang();
  const ready = replicas.filter((r) => r.state === 'healthy').length;
  const states = replicas.map((r) => `#${r.replica} ${r.state}`).join(', ');
  return (
    <>
      {replicas.length > 1 && (
        <span
          className={`badge dash-replicas-badge${ready < replicas.length ? ' badge-warn' : ''}`}
          data-replicas={replicas.length}
          title={`${t('dash.replicas.title')}: ${states}`}
        >
          {t('dash.replicas', { ready, n: replicas.length })}
        </span>
      )}
      {tls.length > 0 && (
        <span className="badge dash-tls-badge" title={tls.map((x) => t('dash.tls.title', { mode: x.mode, port: x.port })).join('\n')}>
          {t('dash.tls')}{tls.every((x) => x.mode === tls[0].mode) ? ` ${tls[0].mode}` : ''}
        </span>
      )}
      {egress.length > 0 && (
        <span className="badge badge-warn dash-egress-badge" title={t('dash.egress.title', { hosts: egress.join(', ') })}>
          {t('dash.egress')}
        </span>
      )}
    </>
  );
}

/** Per-replica state chips on the service card. */
function ReplicaList({ replicas }) {
  useLang();
  if (replicas.length < 2) return null;
  return (
    <div className="row dash-replicas" data-testid="dash-replicas" aria-label={t('dash.replicas.title')} style={{ display: 'flex', flexWrap: 'wrap', gap: 4, minWidth: 0 }}>
      {replicas.map((r) => (
        <span key={r.replica} className="dash-replica" data-replica={r.replica} data-state={r.state} title={`${r.ip}${r.restarts ? ` · ${r.restarts}` : ''}`}>
          <Pill value={r.state}>{`#${r.replica} ${r.state}`}</Pill>
        </span>
      ))}
    </div>
  );
}

/** Run-level list of the services that may reach external hosts (egress.allow). */
function EgressPanel({ items }) {
  useLang();
  const list = arr(items).filter((e) => str(e?.serviceId));
  if (!list.length) return null;
  return (
    <div className="dash-egress" data-testid="dash-egress" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', minWidth: 0 }}>
      <strong>{t('dash.egress.panel')}</strong>
      {list.map((e) => (
        <span key={str(e.serviceId)} className="dash-egress-item" data-service={str(e.serviceId)} style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          <span className="badge badge-warn dash-egress-badge">{str(e.serviceId)}</span>{' '}
          {arr(e.hosts).map((h) => <span key={str(h)} className="badge mono dash-egress-host">{str(h)}</span>)}
        </span>
      ))}
    </div>
  );
}

function ServiceCard({
  runId, card, status, span, full, svc, counters, data, onRestart, busy, canControl,
  actionsEnabled, swap, updates, protoName, onSwap, onApprove, approving, replicas = [], tls = [], egress = [],
}) {
  const header = card.header || {};
  const [swapOpen, setSwapOpen] = useState(false);
  const swapStatus = str(swap?.status);
  const swapError = swap?.error ? errText(swap.error) : '';
  const image = str(header.image);
  const tabs = arr(card.tabs);
  const [active, setActive] = useState(() => str(tabs[0]?.key));
  const current = tabs.find((tb) => str(tb.key) === active) || tabs[0] || null;
  const titleOf = (tb, i) => str(tb.title) || str(arr(header.versions)[i]?.protocol) || str(tb.key);
  const dropped = Number(svc?.proxy?.dropped) || 0;
  const color = str(card.color);
  return (
    <article
      className={`dash-card size-${str(card.size) || 's'}${color ? ' has-color' : ''}`}
      data-service={str(card.serviceId)}
      data-size={str(card.size)}
      data-span={full ? 'full' : String(span)}
      style={{ gridColumn: full ? '1 / -1' : `span ${span}`, ...(color ? { borderTopColor: color } : {}) }}
    >
      <header>
        <h3>{str(card.serviceId)}</h3>
        <Pill value={status || 'unknown'}>{status || 'unknown'}</Pill>
        {card.virtual === true && <span className="badge badge-virtual">{t('dash.virtual')}</span>}
        <GapBadge gap={header.gap} />
        <ServiceBadges replicas={replicas} tls={tls} egress={egress} />
        {swapStatus && (
          <span className={`badge dash-swap-badge swap-${swapStatus}`} data-swap-status={swapStatus} title={str(swap?.swapId)}>{swapLabel(swapStatus)}</span>
        )}
      </header>
      {image && <div className="row mono muted dash-image" title={image}>{tagOf(image)}</div>}
      <VersionList versions={header.versions} />
      <ReplicaList replicas={replicas} />
      <TargetUpdate
        updates={updates || []}
        protoName={protoName}
        canApprove={actionsEnabled}
        busy={approving}
        onApprove={() => onApprove(str(card.serviceId))}
      />
      {swapError && swapStatus !== 'running' && <div className="dash-swap-error" role="alert">{swapError}</div>}
      <div className="dash-counters">
        <span>{t('dash.calls')} <b>{counters?.count ?? 0}</b></span>
        <span>{t('dash.errors')} <b>{counters?.errors ?? 0}</b></span>
        {counters?.sent > 0 && (
          <span data-testid="dash-sent">
            {t('dash.sent')} <b>{counters.sent}</b>
            {counters.sentErrors > 0 && <> ({t('dash.sentErrors', { n: counters.sentErrors })})</>}
          </span>
        )}
        {dropped > 0 && <span className="badge badge-warn">{t('dash.dropped')} {dropped}</span>}
      </div>
      {tabs.length > 0 ? (
        <div className="dash-tabs-box">
          <div className="dash-tabs" role="tablist">
            {tabs.map((tb, i) => {
              const key = str(tb.key) || String(i);
              const selected = current === tb;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`dash-tab${selected ? ' active' : ''}`}
                  title={titleOf(tb, i)}
                  onClick={() => setActive(str(tb.key))}
                >
                  {titleOf(tb, i)}
                </button>
              );
            })}
          </div>
          {current && (
            <div className="dash-tab-panel" role="tabpanel" data-tab={str(current.key)}>
              {arr(current.widgets).map((w, i) => (
                <div className="dash-widget" key={`${str(w?.type)}-${i}`} data-widget-type={str(w?.type)}>
                  <Widget type={str(w?.type)} params={w?.params} serviceId={str(card.serviceId)} data={data} />
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="muted dash-notabs">{t('dash.noTabs')}</div>
      )}
      {swapOpen && actionsEnabled && (
        <SwapForm serviceId={str(card.serviceId)} virtual={card.virtual === true} onSwap={onSwap} onClose={() => setSwapOpen(false)} />
      )}
      <div className="actions">
        <ServiceLinks runId={runId} serviceId={str(card.serviceId)} canControl={canControl} busy={busy} onRestart={onRestart} />
        {actionsEnabled && !swapOpen && (
          <button type="button" className="btn btn-sm" disabled={busy || swapStatus === 'running'} onClick={() => setSwapOpen(true)}>{t('dash.swap')}</button>
        )}
      </div>
    </article>
  );
}

const COMPACT_ROW_H = 38;
const COMPACT_ROW_H_NARROW = 66;
const COMPACT_GROUP_H = 34;

/** Dense list of every service (layout.mode 'compact'), virtualized. */
function CompactList({ runId, groups, statusOf, perService, canControl, busy, onRestart, narrow, updatesOf, extrasOf }) {
  const items = useMemo(() => {
    const out = [];
    for (const g of groups) {
      out.push({ kind: 'group', group: g });
      for (const card of arr(g.cards)) out.push({ kind: 'svc', card });
    }
    return out;
  }, [groups]);
  const scrollRef = useRef(null);
  const rowH = narrow ? COMPACT_ROW_H_NARROW : COMPACT_ROW_H;
  const virt = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (items[i]?.kind === 'group' ? COMPACT_GROUP_H : rowH),
    overscan: 10,
  });
  useEffect(() => {
    virt.measure();
  }, [rowH, virt]);
  return (
    <div className={`dash-compact${narrow ? ' narrow' : ''}`} data-testid="dash-compact">
      {!narrow && (
        <div className="dash-crow dash-chead" role="row">
          <span>{t('dash.col.service')}</span>
          <span>{t('dash.col.status')}</span>
          <span>{t('dash.col.image')}</span>
          <span>{t('dash.col.versions')}</span>
          <span>{t('dash.col.gap')}</span>
          <span className="num">{t('dash.col.calls')}</span>
          <span className="num">{t('dash.col.errorRate')}</span>
          <span className="num">{t('dash.col.p95')}</span>
          <span>{t('dash.col.links')}</span>
        </div>
      )}
      <div className="dash-compact-scroll" ref={scrollRef}>
        <div style={{ height: virt.getTotalSize(), position: 'relative', width: '100%' }}>
          {virt.getVirtualItems().map((v) => {
            const item = items[v.index];
            const style = { position: 'absolute', top: 0, left: 0, right: 0, height: v.size, transform: `translateY(${v.start}px)` };
            if (item.kind === 'group') {
              return (
                <div key={`g:${str(item.group.id)}`} className="dash-cgroup" data-group={str(item.group.id)} style={style}>
                  <h2>{groupTitle(item.group)}</h2>
                  <span className="muted">{arr(item.group.cards).length}</span>
                </div>
              );
            }
            const { card } = item;
            const sid = str(card.serviceId);
            const header = card.header || {};
            const image = str(header.image);
            const status = statusOf(card);
            const c = perService[sid];
            const versions = arr(header.versions).map((x) => `${str(x?.supported) || '—'} → ${str(x?.target) || '—'}`).join(', ');
            const versionsTitle = arr(header.versions).map((x) => `${str(x?.protocol)}: ${str(x?.supported) || '—'} → ${str(x?.target) || '—'}`).join('\n');
            const gap = header.gap || {};
            const gapText = Number(gap.total) > 0 ? t('dash.gapShort', { simulate: Number(gap.simulate) || 0, reject: Number(gap.reject) || 0, total: Number(gap.total) || 0 }) : '—';
            return (
              <div key={`s:${sid}`} className="dash-crow" role="row" data-service={sid} style={style}>
                <span className="c-name" title={sid}>
                  <b>{sid}</b>
                  {card.virtual === true && <span className="badge badge-virtual">{t('dash.virtual')}</span>}
                  {updatesOf?.(sid)?.length > 0 && <span className="badge badge-tupdate">{t('dash.tUpdate')}</span>}
                  {extrasOf && <ServiceBadges {...extrasOf(sid)} />}
                </span>
                <span className="c-status"><Pill value={status || 'unknown'}>{status || 'unknown'}</Pill></span>
                <span className="c-image mono muted" title={image}>{tagOf(image) || '—'}</span>
                <span className="c-versions mono" title={versionsTitle}>{versions || '—'}</span>
                <span
                  className={`c-gap${Number(gap.simulate) + Number(gap.reject) > 0 ? ' warn' : ''}`}
                  title={Number(gap.total) > 0 ? t('dash.gap', { simulate: Number(gap.simulate) || 0, reject: Number(gap.reject) || 0, total: Number(gap.total) || 0 }) : ''}
                >
                  {gapText}
                </span>
                <span className="c-calls num" title={t('dash.col.calls')}>{c?.count ?? 0}</span>
                <span className="c-err num" title={t('dash.col.errorRate')}>{fmtPct(c?.count ? c.errors / c.count : 0)}</span>
                <span className="c-p95 num" title={t('dash.col.p95')}>{fmtMs(c?.p95)}</span>
                <span className="c-links">
                  <ServiceLinks runId={runId} serviceId={sid} canControl={canControl} busy={busy === sid} onRestart={onRestart} />
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Built-in layout groups ('infra', 'clients' - FR-8.11) are translated; config and protocol names are shown as is. */
function groupTitle(g) {
  const id = str(g?.id);
  if ((id === 'infra' || id === 'clients') && str(g?.title) === id) return t(`dash.group.${id}`);
  return str(g?.title) || id;
}

export default function RunDashboardPage({ runId, me }) {
  useLang();
  const [run, setRun] = useState(null);
  // Same rule as the server (auth.canControlRun): admins and the run owner; local mode has no `me` limits.
  const canControl = !me || me.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === me.id);
  const [layout, setLayout] = useState(null);
  const [rows, setRows] = useState([]);
  const [peers, setPeers] = useState([]);
  const [rerunning, setRerunning] = useState(false);
  const [step, setStep] = useState('5s');
  const [ticks, setTicks] = useState({});
  const [overrides, setOverrides] = useState({});
  const [coverage, setCoverage] = useState([]);
  const [error, setError] = useState(null);
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(null);
  const [tickAt, setTickAt] = useState(0);
  const [warnKind, setWarnKind] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const [extending, setExtending] = useState(false);
  // null = not toggled yet: open by default, collapsed in compact mode (many services, mostly a long column).
  const [topoOpen, setTopoOpen] = useState(null);
  const [topoView, setTopoViewState] = useState(readTopoView);
  const setTopoView = useCallback((v) => {
    setTopoViewState(v);
    writeTopoView(v);
  }, []);
  // M3: live swap progress per service (POST swap / SSE 'swap'), Designer target updates received over SSE
  // (alert target-update; the run document is authoritative once reloaded), approve and layout editing state.
  const [swapLive, setSwapLive] = useState({});
  const [liveUpdates, setLiveUpdates] = useState({});
  const [approving, setApproving] = useState(null);
  const [notice, setNotice] = useState('');
  const [editDraft, setEditDraft] = useState(null);
  const [savingLayout, setSavingLayout] = useState(false);
  const [layoutError, setLayoutError] = useState(null);
  const width = useViewportWidth();
  const cols = columnsFor(width);
  const timers = useRef({});
  const runRef = useRef(null);
  const disconnected = useRef(false);
  runRef.current = run;
  const finished = !!run && FINISHED.has(run.status);

  const loadRun = useCallback(async () => {
    try {
      const started = Date.now();
      setRun(await getJSON(`/runs/${enc(runId)}`));
      // Target updates received before this request are part of the run document now.
      setLiveUpdates((prev) => {
        let changed = false;
        const next = {};
        for (const [sid, list] of Object.entries(prev)) {
          const keep = list.filter((u) => u.receivedAt >= started);
          if (keep.length !== list.length) changed = true;
          if (keep.length) next[sid] = keep;
        }
        return changed ? next : prev;
      });
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, [runId]);
  const loadLayout = useCallback(async () => {
    try {
      const doc = await getJSON(`/runs/${enc(runId)}/layout`);
      setLayout(doc);
      // A layout that already reports the live status replaces the SSE override of that service.
      const statuses = new Map(arr(doc?.groups).flatMap((g) => arr(g?.cards)).map((c) => [str(c?.serviceId), str(c?.header?.status)]));
      setOverrides((prev) => {
        const next = {};
        let changed = false;
        for (const [sid, st] of Object.entries(prev)) {
          if (statuses.get(sid) === st) changed = true;
          else next[sid] = st;
        }
        return changed ? next : prev;
      });
    } catch (e) {
      setError(e);
    }
  }, [runId]);
  const loadMetrics = useCallback(async () => {
    try {
      // Active run: the last few minutes. Finished run: its whole lifetime, so the KPIs stay meaningful.
      const r = runRef.current;
      const params = { step: '5s', from: new Date(Date.now() - WINDOW_MS).toISOString() };
      if (r && FINISHED.has(r.status)) {
        const start = r.startedAt || r.createdAt;
        const end = r.stoppedAt || r.updatedAt;
        if (start) params.from = start;
        if (end) params.to = end;
        if (start && end && new Date(end) - new Date(start) > 30 * 60 * 1000) params.step = '1m';
      }
      const [ops, prs] = await Promise.all([
        getJSON(`/runs/${enc(runId)}/metrics`, { ...params, groupBy: OPS_GROUP_BY }),
        getJSON(`/runs/${enc(runId)}/metrics`, { ...params, groupBy: PEERS_GROUP_BY }),
      ]);
      setRows(arr(ops?.series));
      setPeers(arr(prs?.series));
      setStep(str(ops?.step) || params.step);
    } catch (e) {
      setError(e);
    }
  }, [runId]);
  const loadCoverage = useCallback(async () => {
    try {
      setCoverage((await getJSON(`/runs/${enc(runId)}/coverage`))?.items || []);
    } catch {
      // coverage is optional on the dashboard
    }
  }, [runId]);

  // Throttle refreshes triggered by stream events (one pending refresh per key).
  const later = useCallback((key, fn, ms) => {
    if (timers.current[key]) return;
    timers.current[key] = setTimeout(() => {
      timers.current[key] = null;
      fn();
    }, ms);
  }, []);

  useEffect(() => {
    loadRun();
    loadLayout();
    loadMetrics();
    loadCoverage();
    const close = openStream(runId, {
      open: () => {
        setLive(true);
        if (disconnected.current) {
          // Events may have been missed while disconnected: drop the SSE overrides and reload.
          disconnected.current = false;
          setOverrides({});
          later('r', loadRun, 100);
          later('l', loadLayout, 100);
        }
      },
      error: () => {
        disconnected.current = true;
        setLive(false);
      },
      'metrics.tick': (data) => {
        setTickAt(Date.now());
        const sid = str(data?.serviceId);
        if (sid) setTicks((prev) => ({ ...prev, [sid]: data }));
        later('m', loadMetrics, 1000);
      },
      'run.status': () => later('r', loadRun, 300),
      'service.status': (data) => {
        // Show the new status at once; the layout follows with 'layout.updated'.
        const sid = str(data?.serviceId);
        const st = str(data?.status);
        if (sid && st) setOverrides((prev) => (prev[sid] === st ? prev : { ...prev, [sid]: st }));
        later('r', loadRun, 300);
      },
      'layout.updated': () => later('l', loadLayout, 150),
      'plan.updated': () => {
        later('c', loadCoverage, 500);
        // A recompile (approve) or swap changes the service's T / plan revision.
        later('r', loadRun, 300);
      },
      // Live Target swap progress (§S6): { serviceId, swapId, status, error? }.
      swap: (data) => {
        const sid = str(data?.serviceId);
        const status = str(data?.status);
        if (!sid || !status) return;
        setSwapLive((prev) => ({ ...prev, [sid]: { swapId: str(data.swapId), status, error: data.error && typeof data.error === 'object' ? data.error : null } }));
        later('r', loadRun, 300);
      },
      alert: (data) => {
        if (data?.kind === 'ttl-warning' || data?.kind === 'idle-warning') {
          setWarnKind(data.kind);
          if (data.expiresAt) setRun((r) => (r ? { ...r, expiresAt: data.expiresAt } : r));
        }
        if (data?.kind === 'target-update') {
          // Designer watcher (§S7): { serviceId, protocolId, current, available, draft? }.
          const sid = str(data.serviceId);
          const pid = str(data.protocolId);
          if (sid && pid && str(data.available)) {
            const entry = {
              protocolId: pid,
              current: str(data.current),
              available: str(data.available),
              ...(data.draft && typeof data.draft === 'object' ? { draft: { version: str(data.draft.version), revision: data.draft.revision } } : {}),
              receivedAt: Date.now(),
            };
            setLiveUpdates((prev) => ({ ...prev, [sid]: [...arr(prev[sid]).filter((u) => u.protocolId !== pid), entry] }));
          }
        }
        later('r', loadRun, 300);
      },
    });
    const timersRef = timers.current;
    return () => {
      close();
      Object.keys(timersRef).forEach((k) => {
        if (timersRef[k]) clearTimeout(timersRef[k]);
        timersRef[k] = null;
      });
    };
  }, [runId, loadRun, loadLayout, loadMetrics, loadCoverage, later]);

  const summary = useMemo(() => summarizeMetrics(rows, tickAt || Date.now()), [rows, tickAt]);
  const validationViolations = useMemo(() => coverage.reduce((n, c) => n + (Number(c?.violations) || 0), 0), [coverage]);
  const opsBy = useMemo(() => byService(rows.filter((r) => !isSent(r))), [rows]);
  const peersBy = useMemo(() => byService(peers), [peers]);
  const stepSeconds = STEP_SECONDS[step] || 5;
  const svcById = useMemo(() => new Map(arr(run?.services).map((s) => [str(s?.serviceId), s])), [run]);
  const groups = useMemo(() => arr(layout?.groups).filter((g) => g && typeof g === 'object'), [layout]);
  const statusOf = useCallback((card) => overrides[str(card?.serviceId)] || str(card?.header?.status), [overrides]);
  // The topology shows the live statuses too.
  const topoShown = topoOpen ?? layout?.mode !== 'compact';
  const topoLayout = useMemo(() => {
    if (!layout?.topology) return layout;
    const nodes = arr(layout.topology.nodes).map((n) => (overrides[str(n?.serviceId)] ? { ...n, status: overrides[n.serviceId] } : n));
    return { ...layout, topology: { ...layout.topology, nodes } };
  }, [layout, overrides]);

  const services = arr(run?.services);
  const updatesOf = useCallback(
    (sid) => mergeTargetUpdates(storedTargetUpdates(svcById.get(sid)), liveUpdates[sid]),
    [svcById, liveUpdates],
  );
  /** Protocol name of a protocolId from the service serve records (falls back to the id). */
  const protoName = useCallback((pid) => {
    for (const s of services) {
      const rec = arr(s?.serves).find((r) => str(r?.protocolId) === pid);
      if (rec) return str(rec.name) || str(rec.protocol) || pid;
    }
    return pid;
  }, [services]);
  /** Live swap of a service: SSE / POST state, else an in-progress run.swaps entry (page opened mid-swap). */
  const swapOf = (sid) => {
    if (swapLive[sid]) return swapLive[sid];
    const running = arr(run?.swaps).filter((x) => str(x?.serviceId) === sid && x?.status === 'running').pop();
    return running ? { swapId: str(running.swapId), status: 'running', error: null } : null;
  };
  const extrasOf = (sid) => ({
    replicas: replicasOf(svcById.get(sid)),
    tls: tlsServesOf(run?.config, svcById.get(sid), sid),
    egress: egressHostsOf(run, sid),
  });
  const dropped = services.reduce((n, s) => n + (Number(s?.proxy?.dropped) || 0), 0);
  const queued = services.reduce((n, s) => n + (Number(s?.proxy?.queue) || 0), 0);
  // Audit = network-isolation audit (services stopped in 'violation'); schema-validation
  // violations from coverage are a different thing and are shown as the tile's sub line.
  const auditViolations = services.filter((s) => s?.status === 'violation').length;
  const total = summary.decisionTotal || 1;

  const restart = async (sid) => {
    setBusy(sid);
    try {
      await postJSON(`/runs/${enc(runId)}/services/${enc(sid)}/restart`, {});
      await loadRun();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  const swap = async (sid, to) => {
    const res = await postJSON(`/runs/${enc(runId)}/services/${enc(sid)}/swap`, to);
    const swapId = str(res?.swapId);
    // SSE frames of this swap may already have arrived (they win).
    setSwapLive((prev) => (prev[sid]?.swapId === swapId ? prev : { ...prev, [sid]: { swapId, status: 'running', error: null } }));
    later('r', loadRun, 100);
  };
  const approve = async (sid) => {
    const updates = updatesOf(sid);
    if (!updates.length) return;
    setApproving(sid);
    setNotice('');
    try {
      const res = await postJSON(`/runs/${enc(runId)}/services/${enc(sid)}/plan/recompile`, approveBody(updates));
      setLiveUpdates((prev) => {
        if (!prev[sid]) return prev;
        const next = { ...prev };
        delete next[sid];
        return next;
      });
      setNotice(t('dash.tUpdate.approved', { service: sid, revision: str(res?.revision) }));
      setError(null);
      await loadRun();
      loadLayout();
      loadCoverage();
    } catch (e) {
      setError(e);
    } finally {
      setApproving(null);
    }
  };
  const startEdit = () => {
    const visible = groups.flatMap((g) => arr(g.cards)).map((c) => str(c?.serviceId)).filter(Boolean);
    const cfgIds = arr(run?.config?.services).map((c) => str(c?.id)).filter(Boolean);
    const docIds = services.map((s) => str(s?.serviceId)).filter((id) => id && id !== 'driver');
    const all = [...new Set([...visible, ...(cfgIds.length ? cfgIds : docIds)])];
    const existing = run?.layoutOverrides?.cards && typeof run.layoutOverrides.cards === 'object' ? run.layoutOverrides.cards : {};
    const sizeOf = new Map(groups.flatMap((g) => arr(g.cards)).map((c) => [str(c?.serviceId), str(c?.size)]));
    const sizes = {};
    const hidden = {};
    for (const id of all) {
      sizes[id] = SIZES.includes(sizeOf.get(id)) ? sizeOf.get(id) : SIZES.includes(existing[id]?.size) ? existing[id].size : 's';
      hidden[id] = !visible.includes(id);
    }
    setLayoutError(null);
    setEditDraft({ ids: all, sizes, hidden, touched: [], moved: false, reuse: run?.layoutOverrides?.reuseForName === true });
  };
  const saveLayout = async () => {
    if (!editDraft) return;
    setSavingLayout(true);
    setLayoutError(null);
    try {
      const existing = run?.layoutOverrides?.cards && typeof run.layoutOverrides.cards === 'object' ? run.layoutOverrides.cards : {};
      const res = await apiPut(`/runs/${enc(runId)}/layout/overrides`, overridesBody(editDraft, existing));
      if (res?.layout && typeof res.layout === 'object') setLayout(res.layout);
      if (res?.layoutOverrides) setRun((r) => (r ? { ...r, layoutOverrides: res.layoutOverrides } : r));
      setEditDraft(null);
      setNotice(t('dash.layout.saved'));
    } catch (e) {
      setLayoutError(e);
    } finally {
      setSavingLayout(false);
    }
  };

  const stop = async () => {
    if (!window.confirm(t('dash.stopConfirm'))) return;
    try {
      await postJSON(`/runs/${enc(runId)}/stop`, {});
      await loadRun();
    } catch (e) {
      setError(e);
    }
  };

  const rerun = async () => {
    setRerunning(true);
    try {
      const res = await postJSON(`/runs/${enc(runId)}/rerun`, {});
      if (res?.runId) window.location.hash = `#/runs/${enc(res.runId)}`;
    } catch (e) {
      setError(e);
    }
    setRerunning(false);
  };

  const expiresMs = run?.expiresAt ? new Date(run.expiresAt).getTime() : null;
  const active = !!run && !finished;
  const nearExpiry = active && expiresMs !== null && expiresMs - now <= WARN_MS;
  const showWarn = active && (nearExpiry || !!warnKind);
  useEffect(() => {
    if (!showWarn) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [showWarn]);
  const extend = async () => {
    setExtending(true);
    try {
      const res = await postJSON(`/runs/${enc(runId)}/extend`, {});
      if (res?.expiresAt) setRun((r) => (r ? { ...r, expiresAt: res.expiresAt } : r));
      setWarnKind(null);
      setNow(Date.now());
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      setExtending(false);
    }
  };
  // A successful extension beyond the warning window clears the banner.
  const warnVisible = showWarn && (nearExpiry || (warnKind && (expiresMs === null || expiresMs - now <= WARN_MS)));

  // Reload KPIs over the full run window once the run has finished.
  useEffect(() => {
    if (finished) loadMetrics();
  }, [finished, loadMetrics]);

  const kpiRenderers = {
    rps: () => <Kpi key="rps" type="rps" label={t('dash.rps')} value={finished ? '—' : summary.rps.toFixed(1)} />,
    errorRate: () => <Kpi key="errorRate" type="errorRate" label={t('dash.errorRate')} value={fmtPct(summary.errorRate)} />,
    p95: () => <Kpi key="p95" type="p95" label={t('dash.p95')} value={fmtMs(summary.p95)} />,
    decisionRatio: () => (
      <Kpi
        key="decisionRatio"
        type="decisionRatio"
        label={t('dash.ratio')}
        value={`${Math.round((summary.decisions.bypass / total) * 100)} / ${Math.round((summary.decisions.simulate / total) * 100)} / ${Math.round((summary.decisions.reject / total) * 100)}`}
        sub={`${t('dash.bypass')} / ${t('dash.simulate')} / ${t('dash.reject')} (%)`}
      >
        <div className="dash-ratio" aria-hidden="true">
          <span className="r-bypass" style={{ width: `${(summary.decisions.bypass / total) * 100}%` }} />
          <span className="r-simulate" style={{ width: `${(summary.decisions.simulate / total) * 100}%` }} />
          <span className="r-reject" style={{ width: `${(summary.decisions.reject / total) * 100}%` }} />
        </div>
      </Kpi>
    ),
    ingestLag: () => <Kpi key="ingestLag" type="ingestLag" label={t('dash.ingestLag')} value={queued} sub={t('dash.ingestLagSub')} />,
    dropped: () => <Kpi key="dropped" type="dropped" label={t('dash.dropped')} value={dropped} />,
    auditViolations: () => (
      <Kpi key="auditViolations" type="auditViolations" label={t('dash.violations')} value={auditViolations} sub={t('dash.validationViolations', { n: validationViolations })} />
    ),
  };
  const kpiTypes = arr(layout?.kpis).map((k) => str(k?.type)).filter((k) => Object.hasOwn(kpiRenderers, k));
  const kpiOrder = [...new Set(kpiTypes.length ? kpiTypes : DEFAULT_KPIS)];

  const history = arr(run?.statusHistory);
  const compact = layout?.mode === 'compact';
  return (
    <section className="page dash-page">
      <div className="toolbar">
        <h1 className="page-title">{str(run?.name) || runId}</h1>
        {run && <Pill value={str(run.status)}>{str(run.status)}</Pill>}
        {str(run?.owner?.email) && <span className="muted" title={run.owner.email}>{run.owner.email}</span>}
        {!finished && <span className={`badge${live ? '' : ' badge-warn'}`}>{live ? t('dash.live') : t('dash.offline')}</span>}
        <span className="spacer" />
        <a className="btn btn-sm" href={`#/runs/${enc(runId)}/logs`}>{t('dash.logs')}</a>
        <a className="btn btn-sm" href={`#/runs?from=${enc(runId)}`}>{t('dash.loadConfig')}</a>
        {run && layout && canControl && !editDraft && (
          <button type="button" className="btn btn-sm" onClick={startEdit}>{t('dash.layout.edit')}</button>
        )}
        {run && canControl && ['running', 'starting', 'degraded'].includes(run.status) && (
          <button type="button" className="btn btn-sm btn-danger" onClick={stop}>{t('dash.stop')}</button>
        )}
        {run && canControl && finished && !run.archived && (
          <button type="button" className="btn btn-sm btn-primary" disabled={rerunning} onClick={rerun}>{t('dash.rerun')}</button>
        )}
      </div>
      <ErrorBanner error={error} onRetry={() => { loadRun(); loadLayout(); loadMetrics(); }} />
      {warnVisible && canControl && (
        <div className="error-banner" role="alert" style={{ alignItems: 'center' }}>
          <div className="grow">
            {t(warnKind === 'idle-warning' && !nearExpiry ? 'dash.idleWarn' : 'dash.expiryWarn', {
              time: expiresMs !== null ? fmtRemaining(expiresMs - now) : t('dash.expired'),
            })}
          </div>
          <button type="button" className="btn btn-sm btn-primary" disabled={extending} onClick={extend}>{t('dash.extend')}</button>
        </div>
      )}

      {notice && <div className="dash-notice" role="status">{notice}</div>}

      <div className="dash-kpis">{kpiOrder.map((type) => kpiRenderers[type]())}</div>

      {history.length > 0 && (
        <div>
          <strong>{t('dash.timeline')}</strong>
          <ul className="dash-timeline">
            {history.map((h, i) => (
              <li key={i} title={str(h?.reason)}>
                <Pill value={str(h?.status)}>{str(h?.status)}</Pill>
                <span>{fmtTime(h?.at)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {arr(run?.expose).length > 0 && (
        <div className="dash-expose">
          <strong>{t('dash.expose')}</strong>
          {run.expose.map((e) => (
            <span key={`${str(e?.serviceId)}:${str(e?.port)}`}>
              {str(e?.serviceId)}: <a className="dash-link mono" href={str(e?.url)} target="_blank" rel="noreferrer">{str(e?.url)}</a>
            </span>
          ))}
        </div>
      )}

      <EgressPanel items={run?.externalEgress} />

      <SwapTimeline swaps={arr(run?.swaps)} narrow={width < 1100} />

      {editDraft && (
        <LayoutEditor
          draft={editDraft}
          setDraft={setEditDraft}
          configName={str(run?.config?.name) || str(run?.name)}
          saving={savingLayout}
          error={layoutError}
          onSave={saveLayout}
          onCancel={() => { setEditDraft(null); setLayoutError(null); }}
        />
      )}

      {layout && (
        <details className="dash-topology" open={topoShown} onToggle={(e) => { if (e.currentTarget.open !== topoShown) setTopoOpen(e.currentTarget.open); }}>
          <summary>{t('dash.topology')}</summary>
          {topoShown && (
            <>
              <div className="ctopo-switch" role="group" aria-label={t('dash.topoView')} data-testid="topo-view-switch">
                {TOPO_VIEWS.map((v) => (
                  <button
                    key={v}
                    type="button"
                    className={`btn btn-sm${topoView === v ? ' btn-primary' : ''}`}
                    aria-pressed={topoView === v}
                    data-view={v}
                    onClick={() => setTopoView(v)}
                  >
                    {t(`dash.topoView.${v}`)}
                  </button>
                ))}
              </div>
              {topoView === 'containers'
                ? <ContainerTopology runId={runId} run={run} layout={topoLayout} peers={peers} statusOverrides={overrides} me={me} />
                : <Topology runId={runId} run={run} layout={topoLayout} peers={peers} />}
            </>
          )}
        </details>
      )}

      {!layout && !error && <div className="muted dash-loading">{t('dash.loading')}</div>}
      {layout && groups.length === 0 && <EmptyState title={t('dash.noServices')} />}

      {layout && compact && groups.length > 0 && (
        <CompactList
          runId={runId}
          groups={groups}
          statusOf={statusOf}
          perService={summary.perService}
          canControl={canControl}
          busy={busy}
          onRestart={restart}
          narrow={width < 1100}
          updatesOf={updatesOf}
          extrasOf={extrasOf}
        />
      )}

      {layout && !compact && (
      <div className="dash-groups" data-cols={cols} style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {groups.map((g) => {
        const gSpan = groupSpan(g.cards, cols);
        return (
        <section className="dash-group" key={str(g.id)} data-group={str(g.id)} data-span={gSpan} style={{ gridColumn: `span ${gSpan}` }}>
          <h2>{groupTitle(g)}</h2>
          <div className="dash-cards" data-cols={cols} style={{ gridTemplateColumns: `repeat(${gSpan}, minmax(0, 1fr))` }}>
            {arr(g.cards).map((card) => {
              const sid = str(card?.serviceId);
              const size = str(card?.size);
              return (
                <ServiceCard
                  key={sid}
                  runId={runId}
                  card={card}
                  status={statusOf(card)}
                  span={spanFor(size, cols)}
                  full={size === 'l'}
                  svc={svcById.get(sid)}
                  {...extrasOf(sid)}
                  counters={summary.perService[sid]}
                  data={{ ops: opsBy.get(sid) || [], peers: peersBy.get(sid) || [], live: ticks[sid] || null, stepSeconds }}
                  onRestart={restart}
                  busy={busy === sid}
                  canControl={canControl}
                  actionsEnabled={canControl && active}
                  swap={swapOf(sid)}
                  updates={updatesOf(sid)}
                  protoName={protoName}
                  onSwap={swap}
                  onApprove={approve}
                  approving={approving === sid}
                />
              );
            })}
          </div>
        </section>
        );
      })}
      </div>
      )}
    </section>
  );
}
