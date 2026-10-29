// Plan / gap view of one service (FR-8.7, §S7): S <-> T diff per protocol (catalog diff API, Designer DiffView
// colours), cause -> affected operations matrix from the plan causes, and a policy editor with a dryRun preview of
// the decisions and an apply button (POST .../plan/recompile; run owner / admin only).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { addMessages, getLanguage, useLang } from '../i18n.js';
import { getJSON, openStream, postJSON } from '../api.js';
import { EmptyState, ErrorBanner, Pill, Tabs } from '../components/ui.jsx';

// Kept for the shell (the stub registered these keys); the page strings live in L below.
export const messages = {
  ko: { 'plangap.title': 'Plan 격차', 'plangap.stub': '준비 중' },
  en: { 'plangap.title': 'Plan gap', 'plangap.stub': 'Coming soon' },
};
addMessages(messages);

/** Editable policies and their allowed values (packages/shared config-schema simulation block). */
export const POLICY_FIELDS = [
  { key: 'changedPolicy', values: ['simulate', 'bypass', 'adapt'] },
  { key: 'addedPolicy', values: ['simulate', 'reject'] },
  { key: 'removedPolicy', values: ['reject', 'bypass'] },
  { key: 'unknownPolicy', values: ['bypass', 'reject'] },
  { key: 'changeSensitivity', values: ['any', 'impact'] },
];
/** Compiler defaults (server/compiler/plan.js POLICY_DEFAULTS) used when a plan lacks a policy. */
const POLICY_DEFAULTS = { changedPolicy: 'simulate', addedPolicy: 'simulate', removedPolicy: 'reject', unknownPolicy: 'bypass', changeSensitivity: 'any' };
const DECISIONS = ['bypass', 'simulate', 'adapt', 'reject'];

const L = {
  ko: {
    title: 'Plan 격차', back: '← 서비스', revision: '리비전 {n}', loading: '불러오는 중…', noPlan: '이 서비스의 Plan이 없습니다.',
    protocol: '프로토콜', s: 'S (구현)', t: 'T (목표)', relation: '관계', draft: '작업본', ops: 'operation {n}개',
    rel: { equal: '동일', upgrade: '업그레이드 필요', 'server-ahead': '서버가 앞섬', none: 'S 없음' },
    diffTitle: 'S ↔ T 차이', added: '추가 {n}', removed: '삭제 {n}', changed: '변경 {n}', breakingN: '호환성 깨짐 {n}',
    breaking: '호환성 깨짐', onlyBreaking: '호환성 깨짐만', same: '두 버전의 계약이 같습니다.', comparing: '비교 중…',
    noS: 'S(구현 버전)가 없어 비교할 수 없습니다. 모든 operation이 T 기준으로 시뮬레이션됩니다.',
    kind: { added: '추가', removed: '삭제', changed: '변경' },
    section: {
      Info: '정보', Servers: '서버', Auth: '인증', Endpoints: '엔드포인트', Methods: '메서드', Channels: '채널', Models: '모델',
      'Wire format': '와이어 형식', Settings: '설정',
    },
    matrixTitle: '원인 → 영향 operation', causeFilter: '원인 검색', opAll: 'Operation: 전체', cause: '원인', detail: '내용',
    via: '경로', affected: '영향', viaModel: '모델 {name}', viaGlobal: '전역', viaDirect: '직접', cosmetic: '표기만',
    impact: '서버 영향', noCauses: '원인이 기록된 operation이 없습니다.', pick: '원인을 선택하면 영향받는 operation이 표시됩니다.',
    affectedOps: '영향받는 operation ({n})', classification: '분류', decision: '판정', decidedBy: '판정 근거', causesN: '원인 {n}개',
    policyTitle: '정책 편집', preview: '판정 미리보기', apply: '적용 (재컴파일)', reset: '되돌리기', previewing: '미리보는 중…',
    applying: '적용 중…', ownerOnly: '실행 소유자 또는 관리자만 정책을 미리보고 적용할 수 있습니다.', noChange: '바뀐 정책이 없습니다.',
    pending: '바뀐 정책: {list}', applied: '리비전 {n}으로 적용했습니다.',
    confirm: '바뀐 정책으로 Plan을 다시 컴파일해 실행 중인 프록시에 적용할까요?',
    policy: {
      changedPolicy: '변경된 operation', addedPolicy: '추가된 operation', removedPolicy: '삭제된 operation',
      unknownPolicy: '알 수 없는 요청', changeSensitivity: '변경 민감도',
    },
    value: {
      simulate: 'simulate (시뮬레이션)', bypass: 'bypass (실제 서버로)', adapt: 'adapt (변환, REST/JSON-RPC)', reject: 'reject (거부)',
      any: 'any (모든 기능 변경)', impact: 'impact (서버 영향만)',
    },
    previewTitle: '판정 미리보기 (dryRun)', changedOps: '판정이 바뀌는 operation: {n}개', onlyChanged: '바뀐 항목만',
    now: '현재', after: '적용 후', counts: '판정 분포', warnings: '경고', noDiff: '판정이 바뀌는 operation이 없습니다.',
    operation: 'Operation', total: '합계',
  },
  en: {
    title: 'Plan gap', back: '← Service', revision: 'Revision {n}', loading: 'Loading…', noPlan: 'This service has no plan.',
    protocol: 'Protocol', s: 'S (implemented)', t: 'T (target)', relation: 'Relation', draft: 'working copy', ops: '{n} operations',
    rel: { equal: 'Equal', upgrade: 'Upgrade needed', 'server-ahead': 'Server ahead', none: 'No S' },
    diffTitle: 'S ↔ T diff', added: '{n} added', removed: '{n} removed', changed: '{n} changed', breakingN: '{n} breaking',
    breaking: 'Breaking', onlyBreaking: 'Breaking only', same: 'Both versions have the same contract.', comparing: 'Comparing…',
    noS: 'No S (implemented version) to compare: every operation is simulated from T.',
    kind: { added: 'Added', removed: 'Removed', changed: 'Changed' },
    section: {
      Info: 'Info', Servers: 'Servers', Auth: 'Auth', Endpoints: 'Endpoints', Methods: 'Methods', Channels: 'Channels', Models: 'Models',
      'Wire format': 'Wire format', Settings: 'Settings',
    },
    matrixTitle: 'Cause → affected operations', causeFilter: 'Search causes', opAll: 'Operation: all', cause: 'Cause', detail: 'Detail',
    via: 'Via', affected: 'Affected', viaModel: 'model {name}', viaGlobal: 'global', viaDirect: 'direct', cosmetic: 'cosmetic',
    impact: 'server impact', noCauses: 'No operation has recorded causes.', pick: 'Select a cause to see the operations it affects.',
    affectedOps: 'Affected operations ({n})', classification: 'Classification', decision: 'Decision', decidedBy: 'Decided by', causesN: '{n} causes',
    policyTitle: 'Policy editor', preview: 'Preview decisions', apply: 'Apply (recompile)', reset: 'Reset', previewing: 'Previewing…',
    applying: 'Applying…', ownerOnly: 'Only the run owner or an admin can preview and apply policies.', noChange: 'No policy changed.',
    pending: 'Changed policies: {list}', applied: 'Applied as revision {n}.',
    confirm: 'Recompile the plan with the changed policies and apply it to the running proxy?',
    policy: {
      changedPolicy: 'Changed operations', addedPolicy: 'Added operations', removedPolicy: 'Removed operations',
      unknownPolicy: 'Unknown requests', changeSensitivity: 'Change sensitivity',
    },
    value: {
      simulate: 'simulate', bypass: 'bypass (to the real server)', adapt: 'adapt (transform, REST/JSON-RPC)', reject: 'reject',
      any: 'any (every functional change)', impact: 'impact (server impact only)',
    },
    previewTitle: 'Decision preview (dryRun)', changedOps: 'Operations whose decision changes: {n}', onlyChanged: 'Changed only',
    now: 'Now', after: 'After', counts: 'Decisions', warnings: 'Warnings', noDiff: 'No operation changes its decision.',
    operation: 'Operation', total: 'Total',
  },
};

const CSS = `
.pg-page { display: grid; gap: 12px; min-width: 0; }
.pg-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.pg-head h1 { margin: 0; font-size: 20px; overflow-wrap: anywhere; }
.pg-cols { display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-items: start; }
@media (max-width: 1100px) { .pg-cols { grid-template-columns: minmax(0, 1fr); } }
.pg-card { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); padding: 12px; display: grid; gap: 8px; min-width: 0; }
.pg-card h2 { margin: 0; font-size: 15px; }
.pg-meta { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 13px; }
.pg-meta b { color: var(--muted); font-weight: 600; margin-right: 4px; }
.pg-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.pg-chip { padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
.pg-chip-added { background: color-mix(in srgb, var(--ok) 14%, transparent); color: var(--ok); }
.pg-chip-removed { background: color-mix(in srgb, var(--bad) 14%, transparent); color: var(--bad); }
.pg-chip-changed { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
.pg-chip-breaking { background: var(--bad); color: #fff; }
.pg-list { border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); overflow: auto; }
.pg-row { display: grid; align-items: center; gap: 8px; padding: 0 8px; font-size: 13px; border-bottom: 1px solid var(--line); box-sizing: border-box; }
.pg-row > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.pg-sec { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); background: var(--surface); }
.pg-change { border-left: 4px solid transparent; }
.pg-change-added { background: color-mix(in srgb, var(--ok) 10%, transparent); border-left-color: var(--ok); }
.pg-change-removed { background: color-mix(in srgb, var(--bad) 10%, transparent); border-left-color: var(--bad); }
.pg-change-changed { background: color-mix(in srgb, var(--warn) 12%, transparent); border-left-color: var(--warn); }
.pg-icon { font: 800 14px var(--mono); text-align: center; }
.pg-change-added .pg-icon { color: var(--ok); }
.pg-change-removed .pg-icon { color: var(--bad); }
.pg-change-changed .pg-icon { color: var(--warn); }
.pg-badge { display: inline-block; padding: 0 6px; border-radius: 4px; font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.04em; }
.pg-badge-breaking { background: var(--bad); color: #fff; }
.pg-badge-soft { border: 1px solid var(--line); color: var(--muted); text-transform: none; font-weight: 600; font-size: 11px; }
.pg-cause { cursor: pointer; width: 100%; border: 0; border-bottom: 1px solid var(--line); color: var(--fg); text-align: left; font: inherit; font-size: 13px; }
.pg-cause.sel { outline: 2px solid var(--accent); outline-offset: -2px; }
.pg-head-row { position: sticky; top: 0; z-index: 1; background: var(--surface); color: var(--muted); font-weight: 600; font-size: 12px; }
.pg-tools { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.pg-tools .input { max-width: 100%; }
.pg-policies { display: grid; gap: 10px; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); }
.pg-policies label { display: grid; gap: 2px; font-size: 12px; color: var(--muted); min-width: 0; }
.pg-policies label.dirty { color: var(--accent); font-weight: 600; }
.pg-policies select { width: 100%; }
.pg-note { font-size: 13px; color: var(--muted); }
.pg-ok { color: var(--ok); font-size: 13px; }
.pg-arrow { color: var(--muted); padding: 0 4px; }
.pg-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.pg-table th, .pg-table td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--line); }
.pg-table th { color: var(--muted); font-weight: 600; font-size: 12px; }
.pg-table td.num, .pg-table th.num { text-align: right; }
.pg-table td.up { color: var(--accent); font-weight: 700; }
`;

const str = (v) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v));
const fmt = (s, vars) => String(s).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
const enc = encodeURIComponent;
const ICON = { added: '+', removed: '−', changed: '~' };
const KINDS = ['added', 'removed', 'changed'];
const kindOf = (k) => (KINDS.includes(k) ? k : 'changed');

/** Same rule as the server (auth.canControlRun): admins, the owner, or a maintainer of a service-token owner. */
export function canControlRun(user, run) {
  if (!user || !run) return false;
  if (user.role === 'admin') return true;
  const owner = run.owner;
  if (!owner || owner.id === undefined || owner.id === null) return false;
  if (owner.kind === 'service') {
    const email = String(user.email || '').trim().toLowerCase();
    return !!email && (Array.isArray(owner.maintainers) ? owner.maintainers : []).some((m) => String(m).trim().toLowerCase() === email);
  }
  return owner.id === user.id;
}

/** Current values of the editable policies of a plan. */
export function policiesOf(plan) {
  const p = plan?.policies && typeof plan.policies === 'object' ? plan.policies : {};
  const out = {};
  for (const f of POLICY_FIELDS) out[f.key] = typeof p[f.key] === 'string' ? p[f.key] : POLICY_DEFAULTS[f.key];
  return out;
}

/** Group key of a cause (the same Designer change reached through the same path). */
const causeKey = (c) => [c?.kind, c?.section, c?.location, c?.detail, c?.via ?? ''].map(str).join('\u0000');

/**
 * Cause -> affected operations of one plan protocol.
 * @returns {Array<{ id, kind, section, location, detail, via, breaking, cosmetic, serverImpact, ops: object[] }>}
 */
export function buildCauseMatrix(proto) {
  const map = new Map();
  for (const op of proto?.operations || []) {
    for (const c of Array.isArray(op.causes) ? op.causes : []) {
      if (!c || typeof c !== 'object') continue;
      const id = causeKey(c);
      let row = map.get(id);
      if (!row) {
        row = {
          id,
          kind: kindOf(c.kind),
          section: str(c.section),
          location: str(c.location),
          detail: str(c.detail),
          via: c.via === undefined || c.via === null ? null : str(c.via),
          breaking: !!c.breaking,
          cosmetic: !!c.cosmetic,
          serverImpact: !!c.serverImpact,
          ops: [],
        };
        map.set(id, row);
      }
      if (!row.ops.some((o) => o.key === op.key)) row.ops.push(op);
    }
  }
  return [...map.values()].sort((a, b) => b.ops.length - a.ops.length || a.location.localeCompare(b.location));
}

/** Operation decisions of a plan: `${protocolId}\u0000${key}` -> op. */
function opIndex(plan) {
  const m = new Map();
  for (const p of plan?.protocols || []) for (const op of p.operations || []) m.set(`${p.protocolId}\u0000${op.key}`, { ...op, protocolId: p.protocolId, protocolName: p.name });
  return m;
}

/** Rows of the dryRun comparison (current plan vs preview plan). */
export function compareDecisions(current, preview) {
  const before = opIndex(current);
  const after = opIndex(preview);
  const rows = [];
  for (const [k, op] of after) {
    const old = before.get(k);
    const changed = !old || old.decision !== op.decision || old.classification !== op.classification;
    rows.push({
      id: k,
      protocolName: str(op.protocolName),
      key: str(op.key),
      classificationBefore: old ? str(old.classification) : '',
      classificationAfter: str(op.classification),
      decisionBefore: old ? str(old.decision) : '',
      decisionAfter: str(op.decision),
      decidedBy: str(op.decidedBy),
      changed,
    });
  }
  for (const [k, old] of before) {
    if (after.has(k)) continue;
    rows.push({
      id: k, protocolName: str(old.protocolName), key: str(old.key), classificationBefore: str(old.classification), classificationAfter: '',
      decisionBefore: str(old.decision), decisionAfter: '', decidedBy: '', changed: true,
    });
  }
  return rows;
}

function countDecisions(plan) {
  const out = {};
  for (const p of plan?.protocols || []) for (const op of p.operations || []) out[str(op.decision)] = (out[str(op.decision)] || 0) + 1;
  return out;
}

/** Fixed-height virtualized list (a scroll box of its own; the page never scrolls horizontally). */
function VList({ count, rowHeight = 30, maxHeight = 480, minWidth = 0, header, renderRow, testId }) {
  const parent = useRef(null);
  const height = Math.min(maxHeight, count * rowHeight + (header ? rowHeight : 0) + 2);
  const rv = useVirtualizer({ count, getScrollElement: () => parent.current, estimateSize: () => rowHeight, overscan: 10 });
  return (
    <div className="pg-list" ref={parent} style={{ height }} data-testid={testId}>
      <div style={{ minWidth }}>
        {header}
        <div style={{ height: rv.getTotalSize(), position: 'relative' }}>
          {rv.getVirtualItems().map((vi) => (
            <div key={vi.key} style={{ position: 'absolute', top: 0, left: 0, right: 0, height: vi.size, transform: `translateY(${vi.start}px)` }}>
              {renderRow(vi.index, vi.size)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Chips({ summary, l }) {
  if (!summary) return null;
  return (
    <div className="pg-chips" data-testid="pg-diff-summary">
      <span className="pg-chip pg-chip-added">{fmt(l.added, { n: Number(summary.added) || 0 })}</span>
      <span className="pg-chip pg-chip-removed">{fmt(l.removed, { n: Number(summary.removed) || 0 })}</span>
      <span className="pg-chip pg-chip-changed">{fmt(l.changed, { n: Number(summary.changed) || 0 })}</span>
      {Number(summary.breaking) > 0 && <span className="pg-chip pg-chip-breaking">{fmt(l.breakingN, { n: Number(summary.breaking) })}</span>}
    </div>
  );
}

const DIFF_GRID = { gridTemplateColumns: '18px minmax(140px, 2fr) minmax(120px, 3fr) max-content' };

/** S <-> T change list of one protocol (catalog diff), grouped by section, Designer DiffView colours. */
function DiffPanel({ state, l }) {
  const [onlyBreaking, setOnlyBreaking] = useState(false);
  const changes = Array.isArray(state?.data?.changes) ? state.data.changes : [];
  const rows = useMemo(() => {
    const list = onlyBreaking ? changes.filter((c) => c?.breaking) : changes;
    const bySection = new Map();
    for (const c of list) {
      const s = str(c?.section) || '-';
      if (!bySection.has(s)) bySection.set(s, []);
      bySection.get(s).push(c);
    }
    const out = [];
    for (const [section, items] of bySection) {
      out.push({ type: 'section', section, n: items.length });
      for (const c of items) out.push({ type: 'change', c });
    }
    return out;
  }, [changes, onlyBreaking]);

  if (state?.noSupported) return <p className="pg-note">{l.noS}</p>;
  if (state?.error) return <ErrorBanner error={state.error} />;
  if (!state?.data) return <p className="pg-note">{l.comparing}</p>;
  if (!changes.length) return <p className="pg-ok">{l.same}</p>;
  return (
    <>
      <div className="pg-tools">
        <Chips summary={state.data.summary} l={l} />
        {changes.some((c) => c?.breaking) && (
          <label className="pg-note">
            <input type="checkbox" checked={onlyBreaking} onChange={(e) => setOnlyBreaking(e.target.checked)} /> {l.onlyBreaking}
          </label>
        )}
      </div>
      <VList
        testId="pg-diff"
        count={rows.length}
        rowHeight={28}
        maxHeight={520}
        minWidth={460}
        renderRow={(i, h) => {
          const row = rows[i];
          if (row.type === 'section') {
            return (
              <div className="pg-row pg-sec" style={{ height: h, gridTemplateColumns: '1fr max-content' }}>
                <span>{l.section[row.section] || row.section}</span>
                <span>{row.n}</span>
              </div>
            );
          }
          const c = row.c;
          const kind = kindOf(c?.kind);
          const detail = str(c?.detail);
          return (
            <div className={`pg-row pg-change pg-change-${kind}`} style={{ ...DIFF_GRID, height: h }} title={`${str(c?.location)}${detail ? ` — ${detail}` : ''}`}>
              <span className="pg-icon" aria-label={l.kind[kind]}>{ICON[kind]}</span>
              <span className="mono">{str(c?.location)}</span>
              <span className="muted">{detail}</span>
              <span>{c?.breaking ? <span className="pg-badge pg-badge-breaking">{l.breaking}</span> : null}</span>
            </div>
          );
        }}
      />
    </>
  );
}

const CAUSE_GRID = { gridTemplateColumns: '18px minmax(140px, 2fr) minmax(110px, 2fr) 120px 56px minmax(120px, 2fr)' };

function viaText(via, l) {
  if (via === null) return l.viaDirect;
  if (via === 'global') return l.viaGlobal;
  return fmt(l.viaModel, { name: via });
}

/** Cause -> affected operations matrix of one protocol. */
function CauseMatrix({ proto, l }) {
  const [filter, setFilter] = useState('');
  const [opFilter, setOpFilter] = useState('');
  const [selected, setSelected] = useState(null);
  const all = useMemo(() => buildCauseMatrix(proto), [proto]);
  const opKeys = useMemo(() => (proto?.operations || []).filter((o) => Array.isArray(o.causes) && o.causes.length).map((o) => str(o.key)), [proto]);
  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return all.filter((r) => {
      if (opFilter && !r.ops.some((o) => o.key === opFilter)) return false;
      if (!q) return true;
      return [r.location, r.detail, r.section, r.via ?? '', ...r.ops.map((o) => str(o.key))].some((v) => v.toLowerCase().includes(q));
    });
  }, [all, filter, opFilter]);
  const sel = all.find((r) => r.id === selected) || null;

  useEffect(() => {
    setSelected(null);
    setOpFilter('');
  }, [proto]);

  if (!all.length) return <p className="pg-note">{l.noCauses}</p>;
  return (
    <>
      <div className="pg-tools">
        <input className="input" aria-label={l.causeFilter} placeholder={l.causeFilter} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <select className="input" aria-label={l.operation} value={opFilter} onChange={(e) => setOpFilter(e.target.value)}>
          <option value="">{l.opAll}</option>
          {opKeys.map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
        <span className="pg-note">{rows.length} / {all.length}</span>
      </div>
      <VList
        testId="pg-matrix"
        count={rows.length}
        rowHeight={30}
        maxHeight={420}
        minWidth={620}
        header={(
          <div className="pg-row pg-head-row" style={{ ...CAUSE_GRID, height: 30 }} role="row">
            <span />
            <span>{l.cause}</span>
            <span>{l.detail}</span>
            <span>{l.via}</span>
            <span>{l.affected}</span>
            <span>{l.operation}</span>
          </div>
        )}
        renderRow={(i, h) => {
          const r = rows[i];
          const names = r.ops.map((o) => str(o.key)).join(', ');
          return (
            <button
              type="button"
              className={`pg-row pg-cause pg-change pg-change-${r.kind}${r.id === selected ? ' sel' : ''}`}
              style={{ ...CAUSE_GRID, height: h }}
              title={`${r.location} → ${names}`}
              data-location={r.location}
              onClick={() => setSelected(r.id === selected ? null : r.id)}
            >
              <span className="pg-icon">{ICON[r.kind]}</span>
              <span className="mono">{r.location}</span>
              <span className="muted">{r.detail}</span>
              <span>
                <span className="pg-badge pg-badge-soft">{viaText(r.via, l)}</span>
              </span>
              <span>{r.ops.length}</span>
              <span className="mono muted">{names}</span>
            </button>
          );
        }}
      />
      {sel ? (
        <div data-testid="pg-cause-detail" className="pg-card" style={{ background: 'var(--bg)' }}>
          <div className="pg-chips">
            <span className={`pg-chip pg-chip-${sel.kind}`}>{l.kind[sel.kind]}</span>
            <span className="mono">{sel.location}</span>
            {sel.breaking && <span className="pg-badge pg-badge-breaking">{l.breaking}</span>}
            {sel.cosmetic && <span className="pg-badge pg-badge-soft">{l.cosmetic}</span>}
            {sel.serverImpact && <span className="pg-badge pg-badge-soft">{l.impact}</span>}
            <span className="pg-badge pg-badge-soft">{viaText(sel.via, l)}</span>
          </div>
          {sel.detail && <div className="pg-note">{sel.detail}</div>}
          <strong>{fmt(l.affectedOps, { n: sel.ops.length })}</strong>
          <div className="table-wrap">
            <table className="pg-table">
              <thead>
                <tr><th>{l.operation}</th><th>{l.classification}</th><th>{l.decision}</th><th>{l.decidedBy}</th><th className="num">{l.cause}</th></tr>
              </thead>
              <tbody>
                {sel.ops.map((o) => (
                  <tr key={str(o.key)}>
                    <td className="mono">{str(o.key)}</td>
                    <td><Pill value={str(o.classification) || 'unknown'}>{str(o.classification) || '-'}</Pill></td>
                    <td><Pill value={str(o.decision) || 'unknown'}>{str(o.decision) || '-'}</Pill></td>
                    <td>{str(o.decidedBy) || '-'}</td>
                    <td className="num">{Array.isArray(o.causes) ? o.causes.length : 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : <p className="pg-note">{l.pick}</p>}
    </>
  );
}

const PREVIEW_GRID = { gridTemplateColumns: 'minmax(120px, 1fr) minmax(180px, 2fr) minmax(170px, 1.4fr) minmax(170px, 1.4fr) 100px' };

/** dryRun result: decision counts before/after and the operations whose decision or classification changes. */
function PreviewPanel({ current, preview, l }) {
  const [onlyChanged, setOnlyChanged] = useState(true);
  const rows = useMemo(() => compareDecisions(current, preview), [current, preview]);
  const visible = useMemo(() => (onlyChanged ? rows.filter((r) => r.changed) : rows), [rows, onlyChanged]);
  const changedN = rows.filter((r) => r.changed).length;
  const before = countDecisions(current);
  const after = countDecisions(preview);
  const decisions = [...new Set([...DECISIONS, ...Object.keys(before), ...Object.keys(after)])].filter((d) => before[d] || after[d]);
  const oldWarn = new Set((current?.warnings || []).map((w) => `${str(w?.code)}\u0000${str(w?.message)}`));
  const warnings = (preview?.warnings || []).filter((w) => !oldWarn.has(`${str(w?.code)}\u0000${str(w?.message)}`));
  return (
    <div className="pg-card" data-testid="pg-preview" style={{ background: 'var(--bg)' }}>
      <h2>{l.previewTitle}</h2>
      <div className="pg-tools">
        <strong>{fmt(l.changedOps, { n: changedN })}</strong>
        <label className="pg-note">
          <input type="checkbox" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} /> {l.onlyChanged}
        </label>
      </div>
      <div className="table-wrap">
        <table className="pg-table" data-testid="pg-counts" style={{ maxWidth: 520 }}>
          <thead>
            <tr><th>{l.counts}</th><th className="num">{l.now}</th><th className="num">{l.after}</th></tr>
          </thead>
          <tbody>
            {decisions.map((d) => (
              <tr key={d}>
                <td><Pill value={d}>{d}</Pill></td>
                <td className="num">{before[d] || 0}</td>
                <td className={`num${(after[d] || 0) !== (before[d] || 0) ? ' up' : ''}`}>{after[d] || 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {warnings.length > 0 && (
        <div>
          <strong>{l.warnings}</strong>
          <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
            {warnings.map((w, i) => <li key={i}>{str(w?.message) || str(w?.code)}</li>)}
          </ul>
        </div>
      )}
      {visible.length === 0 ? <p className="pg-note">{l.noDiff}</p> : (
        <VList
          testId="pg-preview-rows"
          count={visible.length}
          rowHeight={30}
          maxHeight={420}
          minWidth={760}
          header={(
            <div className="pg-row pg-head-row" style={{ ...PREVIEW_GRID, height: 30 }} role="row">
              <span>{l.protocol}</span>
              <span>{l.operation}</span>
              <span>{l.classification}</span>
              <span>{l.decision}</span>
              <span>{l.decidedBy}</span>
            </div>
          )}
          renderRow={(i, h) => {
            const r = visible[i];
            return (
              <div className="pg-row" role="row" data-op={r.key} style={{ ...PREVIEW_GRID, height: h }} title={`${r.protocolName} ${r.key}`}>
                <span>{r.protocolName}</span>
                <span className="mono">{r.key}</span>
                <span>
                  {r.classificationBefore !== r.classificationAfter && r.classificationBefore
                    ? <>{r.classificationBefore}<span className="pg-arrow">→</span></>
                    : null}
                  <Pill value={r.classificationAfter || 'unknown'}>{r.classificationAfter || '-'}</Pill>
                </span>
                <span>
                  {r.decisionBefore !== r.decisionAfter
                    ? <><Pill value={r.decisionBefore || 'unknown'}>{r.decisionBefore || '-'}</Pill><span className="pg-arrow">→</span></>
                    : null}
                  <Pill value={r.decisionAfter || 'unknown'}>{r.decisionAfter || '-'}</Pill>
                </span>
                <span className="muted">{r.decidedBy || '-'}</span>
              </div>
            );
          }}
        />
      )}
    </div>
  );
}

/** Policy editor: dryRun preview and apply through POST .../plan/recompile { simulation, dryRun }. */
function PolicyEditor({ runId, serviceId, plan, canControl, onApplied, l }) {
  const current = useMemo(() => policiesOf(plan), [plan]);
  const [draft, setDraft] = useState(current);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState(null);
  const [note, setNote] = useState('');

  useEffect(() => {
    setDraft(current);
    setPreview(null);
  }, [current]);

  const patch = useMemo(() => {
    const out = {};
    for (const f of POLICY_FIELDS) if (draft[f.key] !== current[f.key]) out[f.key] = draft[f.key];
    return out;
  }, [draft, current]);
  const dirty = Object.keys(patch);
  const path = `/runs/${enc(runId)}/services/${enc(serviceId)}/plan/recompile`;

  const change = (key, value) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setPreview(null);
    setNote('');
  };
  const reset = () => {
    setDraft(current);
    setPreview(null);
    setNote('');
  };
  const runPreview = async () => {
    setBusy('preview');
    setError(null);
    setNote('');
    try {
      const out = await postJSON(path, { simulation: patch, dryRun: true });
      setPreview(out?.preview && typeof out.preview === 'object' ? out.preview : null);
    } catch (e) {
      setError(e);
    } finally {
      setBusy('');
    }
  };
  const apply = async () => {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(l.confirm)) return;
    setBusy('apply');
    setError(null);
    try {
      const out = await postJSON(path, { simulation: patch });
      setNote(fmt(l.applied, { n: str(out?.revision) }));
      setPreview(null);
      onApplied?.(out);
    } catch (e) {
      setError(e);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="pg-card" data-testid="pg-policy">
      <h2>{l.policyTitle}</h2>
      {!canControl && <p className="pg-note" data-testid="pg-owner-only">{l.ownerOnly}</p>}
      <div className="pg-policies">
        {POLICY_FIELDS.map((f) => (
          <label key={f.key} className={patch[f.key] !== undefined ? 'dirty' : ''}>
            {l.policy[f.key]} <span className="mono">({f.key})</span>
            <select
              className="input"
              aria-label={f.key}
              value={draft[f.key]}
              disabled={!canControl || !!busy}
              onChange={(e) => change(f.key, e.target.value)}
            >
              {[...new Set([...f.values, current[f.key]])].map((v) => <option key={v} value={v}>{l.value[v] || v}</option>)}
            </select>
          </label>
        ))}
      </div>
      <div className="pg-tools">
        <span className="pg-note">{dirty.length ? fmt(l.pending, { list: dirty.map((k) => `${k}=${patch[k]}`).join(', ') }) : l.noChange}</span>
        <span style={{ flex: 1 }} />
        {canControl && (
          <>
            <button type="button" className="btn" disabled={!!busy || !dirty.length} onClick={reset}>{l.reset}</button>
            <button type="button" className="btn" disabled={!!busy || !dirty.length} onClick={runPreview}>{busy === 'preview' ? l.previewing : l.preview}</button>
            <button type="button" className="btn btn-primary" disabled={!!busy || !dirty.length} onClick={apply}>{busy === 'apply' ? l.applying : l.apply}</button>
          </>
        )}
      </div>
      {note && <p className="pg-ok" role="status">{note}</p>}
      <ErrorBanner error={error} />
      {preview && <PreviewPanel current={plan} preview={preview} l={l} />}
    </div>
  );
}

export default function PlanGapPage({ runId, serviceId }) {
  useLang();
  const l = L[getLanguage()] || L.ko;
  const [run, setRun] = useState(null);
  const [plan, setPlan] = useState(null);
  const [me, setMe] = useState(null);
  const [runError, setRunError] = useState(null);
  const [planError, setPlanError] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [protoId, setProtoId] = useState('');
  const [diffs, setDiffs] = useState({});

  const load = useCallback(async () => {
    const base = `/runs/${enc(runId)}`;
    const [r, p, m] = await Promise.allSettled([
      getJSON(base),
      getJSON(`${base}/services/${enc(serviceId)}/plan`),
      getJSON('/me'),
    ]);
    setRun(r.status === 'fulfilled' ? r.value : null);
    setRunError(r.status === 'rejected' ? r.reason : null);
    setPlan(p.status === 'fulfilled' && p.value && typeof p.value === 'object' ? p.value : null);
    setPlanError(p.status === 'rejected' && p.reason?.status !== 404 ? p.reason : null);
    setMe(m.status === 'fulfilled' ? m.value : null);
    setLoaded(true);
  }, [runId, serviceId]);

  useEffect(() => {
    let alive = true;
    const guarded = () => alive && load();
    guarded();
    const close = openStream(runId, {
      'plan.updated': (d) => {
        if (!d || typeof d !== 'object' || d.serviceId === serviceId) guarded();
      },
    });
    return () => {
      alive = false;
      close();
    };
  }, [runId, serviceId, load]);

  const protocols = Array.isArray(plan?.protocols) ? plan.protocols : [];
  const proto = protocols.find((p) => p.protocolId === protoId) || protocols[0] || null;
  const svc = (Array.isArray(run?.services) ? run.services : []).find((s) => s?.serviceId === serviceId) || null;
  const serve = proto ? (Array.isArray(svc?.serves) ? svc.serves : []).find((s) => s?.protocolId === proto.protocolId) || null : null;
  const canControl = canControlRun(me?.user, run);

  // S / T of the selected protocol: the serve record (draft Targets compare against the working copy), else the plan.
  const sVersion = str(serve?.supportedVersion ?? proto?.supported?.version);
  const tVersion = serve?.targetDraft ? 'current' : str(serve?.targetVersion ?? proto?.target?.version);
  const diffKey = proto ? `${proto.protocolId}\u0000${sVersion}\u0000${tVersion}` : '';
  const noSupported = !!proto && (!sVersion || sVersion === 'none' || !proto.supported);

  useEffect(() => {
    if (!proto || noSupported || !tVersion || diffs[diffKey]) return undefined;
    let alive = true;
    setDiffs((d) => ({ ...d, [diffKey]: { loading: true } }));
    getJSON(`/catalog/protocols/${enc(proto.protocolId)}/diff`, { from: sVersion, to: tVersion })
      .then((data) => alive && setDiffs((d) => ({ ...d, [diffKey]: { data } })))
      .catch((error) => alive && setDiffs((d) => ({ ...d, [diffKey]: { error } })));
    return () => {
      alive = false;
      setDiffs((d) => (d[diffKey]?.loading ? Object.fromEntries(Object.entries(d).filter(([k]) => k !== diffKey)) : d));
    };
  }, [diffKey, noSupported]); // eslint-disable-line react-hooks/exhaustive-deps

  const diffState = noSupported ? { noSupported: true } : diffs[diffKey];
  const tabs = protocols.map((p) => ({ id: p.protocolId, label: `${str(p.name) || str(p.protocolId)} (${str(p.supported?.version) || '-'} → ${str(p.target?.version) || '-'})` }));

  return (
    <section className="pg-page">
      <style>{CSS}</style>
      <div className="pg-head">
        <a className="dash-link" href={`#/runs/${enc(runId)}/services/${enc(serviceId)}`}>{l.back}</a>
        <h1>{l.title} · {str(serviceId)}</h1>
        {plan && <span className="pg-badge pg-badge-soft" data-testid="pg-revision">{fmt(l.revision, { n: str(plan.revision) })}</span>}
        {run?.status && <Pill value={str(run.status)}>{str(run.status)}</Pill>}
      </div>
      <ErrorBanner error={runError} onRetry={load} />
      <ErrorBanner error={planError} onRetry={load} />
      {!loaded && <EmptyState title={l.loading} />}
      {loaded && !plan && !planError && <EmptyState title={l.noPlan} />}
      {plan && protocols.length > 1 && <Tabs tabs={tabs} active={proto?.protocolId} onChange={setProtoId} />}
      {proto && (
        <>
          <div className="pg-meta" data-testid="pg-meta">
            <span><b>{l.protocol}</b>{str(proto.name)} <span className="muted">({str(proto.type)})</span></span>
            <span><b>{l.s}</b><span className="mono">{sVersion || '-'}</span></span>
            <span><b>{l.t}</b><span className="mono">{str(proto.target?.version) || '-'}</span>{serve?.targetDraft ? ` (${l.draft})` : ''}</span>
            <span><b>{l.relation}</b>{l.rel[str(proto.relation)] || str(proto.relation) || '-'}</span>
            <span className="muted">{fmt(l.ops, { n: (proto.operations || []).length })}</span>
          </div>
          <div className="pg-cols">
            <div className="pg-card" data-testid="pg-diff-card">
              <h2>{l.diffTitle} <span className="mono muted">{sVersion || '-'} → {tVersion || '-'}</span></h2>
              <DiffPanel key={diffKey} state={diffState} l={l} />
            </div>
            <div className="pg-card" data-testid="pg-matrix-card">
              <h2>{l.matrixTitle}</h2>
              <CauseMatrix proto={proto} l={l} />
            </div>
          </div>
        </>
      )}
      {plan && (
        <PolicyEditor runId={runId} serviceId={serviceId} plan={plan} canControl={canControl} onApplied={load} l={l} />
      )}
    </section>
  );
}
