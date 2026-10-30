// Container topology view of a run (run dashboard, "컨테이너" toggle of the topology section).
//
// Draws the real Docker layout of a run as an SVG with computed coordinates, in three horizontal lanes:
//   1. external / control (ctl network): the host (exposed URLs) and the Protocol Server (ingest/control);
//   2. sim network: one card per service proxy plus the driver, callers left -> callees right;
//   3. svc networks: under every proxy its own isolated network holding the Target container(s)
//      (replicas stacked as #0, #1, ...), or a dashed "virtual service" box.
// Edges come from the peers metrics (ingress rows, counted at the callee proxy): host -> proxy,
// driver -> proxy and, for a service-to-service call A -> B, the chain A Target -> A proxy (egress),
// A proxy -> B proxy (sim) and B proxy -> B Target(s) (ingress). Expected edges (config consumes, layout
// expectedEdges, expose) that were not observed are dashed. Control (ctl) connections are optional.
//
// A line's colour is the protocol kind of its callee (protocolStyle.js; metrics have no protocol dimension): the
// Target -> proxy segment is split into one parallel line per callee kind. Errors show on the pill, not on the line.
// Arcs on the sim lane are orthogonal with rounded corners: each gets its own level (arcs with overlapping horizontal
// ranges never share one) and its own anchor points on the card edge, and each pill is placed by a collision check
// against the other pills and lines (see computeGeometry).
//
// Every element (proxy, Target, driver, host, Protocol Server, lane labels, svc network boxes, edges) is a
// button: clicking it (or Enter / Space) opens a centered dialog with the details of that element. The view
// never navigates: the dialog's "서비스 화면 열기" / "트래픽 로그 보기" buttons push the real service page /
// traffic log page onto a small view stack INSIDE the dialog ("← 뒤로" pops it), the URL hash stays untouched.
// Only an in-page link of an embedded page (e.g. "Plan 격차", a trace link) navigates; the dialog closes first.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getJSON } from '../api.js';
import { getLanguage } from '../i18n.js';
import ServicePage from '../pages/ServicePage.jsx';
import LogsPage from '../pages/LogsPage.jsx';
import { ProtoLegend, ProtoPill } from './Topology.jsx';
import { KIND_IDS, PILL_H, kindOfService, pillWidth, protocolLegend, protocolText, protocolsOfService } from './protocolStyle.js';
import './container-topology.css';

const L = {
  ko: {
    title: '컨테이너 토폴로지',
    empty: '이 Run에는 컨테이너 토폴로지 정보가 없습니다.',
    explain:
      'Target 컨테이너는 자기 svc 네트워크에만 연결되어 있어 모든 호출이 프록시를 거칩니다. 프록시끼리는 sim 네트워크로 통신하고, Protocol Server와는 ctl 네트워크로 연결됩니다.',
    clickHint: '요소를 클릭하면 상세 정보가 열립니다.',
    showCtl: '제어 연결 보기',
    laneCtl: '외부 / 제어',
    laneSim: 'sim 네트워크 (서비스 간 통신)',
    laneSvc: 'svc 네트워크 (서비스별 격리망)',
    host: '호스트 (개발자 PC)',
    noExpose: '노출된 URL 없음',
    ps: 'Protocol Server',
    psSub: 'ingest :4310 / control',
    proxy: 'proxy',
    driver: 'Driver',
    driverSub: '부하/시나리오 실행 컨테이너',
    virtualA: '가상 서비스 — Target 없음,',
    virtualB: '프록시가 응답(simulate)',
    restarts: '재시작',
    calls: '호출',
    errors: '오류',
    expected: '예상(미관측)',
    legendObserved: '관측된 호출 (숫자 = 호출 수)',
    legendExpected: '예상되었으나 관측되지 않음',
    legendCtl: 'ctl 연결 (이벤트·하트비트·플랜)',
    legendSim: 'sim 네트워크',
    legendSvc: 'svc 네트워크',
    legendPod: '서비스 (프록시 + Target)',
    podLabel: '{id} · 프록시 + Target',
    podLabelVirtual: '{id} · 프록시 (가상)',
    legendProtocols: '프로토콜 범례',
    legendHint: '이 프로토콜의 연결을 강조합니다',
    ingress: '프록시 → Target',
    egress: 'Target → 프록시',
    noSvcNet: 'svc 네트워크 없음',
    container: '컨테이너',
    id: 'ID',
    // Dialog
    close: '닫기',
    closeAria: '대화상자 닫기',
    openService: '서비스 화면 열기',
    openLogs: '트래픽 로그 보기',
    back: '← 뒤로',
    backAria: '요소 정보로 돌아가기',
    serviceViewTitle: (id) => `${id} · 서비스 화면`,
    logsViewTitle: (id) => `${id} · 트래픽 로그`,
    copy: '복사',
    copied: '복사됨',
    yes: '예',
    no: '아니오',
    proxyTitle: (id) => `${id} 프록시`,
    targetTitle: (id, rep) => `${id} Target${rep === null ? '' : ` #${rep}`}`,
    driverTitle: 'Driver 컨테이너',
    hostTitle: '호스트 (개발자 PC)',
    psTitle: 'Protocol Server',
    netTitle: (name) => `네트워크 ${name}`,
    svcNetsTitle: 'svc 네트워크 (서비스별 격리망)',
    edgeTitle: (a, b) => `${a} → ${b}`,
    secContainer: '컨테이너',
    secReady: '프록시 준비 상태',
    secProbe: 'Target 점검 상태',
    probeNote: '프록시가 자기 Target 컨테이너를 점검한 결과입니다. 프록시 자체의 상태가 아닙니다.',
    secNetworks: '네트워크 / IP',
    secListeners: '리스너',
    secCalls: '이 프록시를 거친 관측 호출',
    secHeartbeat: '하트비트',
    secProxyLogs: '프록시 컨테이너 로그 (최근 30줄)',
    secTargetLogs: 'Target 컨테이너 로그 (최근 30줄)',
    secImage: '이미지',
    secNetwork: '네트워크',
    secLabels: '서버 메타데이터 (이미지 라벨)',
    secExpose: '노출 URL',
    secProtocols: '제공 프로토콜',
    secMembers: '연결된 컨테이너',
    secPath: '트래픽 유입 경로',
    secProxies: '연결된 프록시',
    secEdge: '호출 구간',
    fContainerName: '컨테이너 이름',
    fContainerId: '컨테이너 ID',
    fProxyImage: '프록시 이미지',
    fImage: '이미지',
    fImageId: '고정된 이미지 ID',
    fPlatform: '플랫폼',
    fState: '상태',
    fRestarts: '재시작',
    fReady: '준비됨',
    fReadyAt: '준비 시각',
    fVersion: '프록시 버전',
    fEpoch: 'epoch',
    fProbeStatus: 'Target 점검 상태',
    fHealth: '헬스체크 결과',
    fHealthDetail: '헬스체크 상세',
    fIp: 'IP',
    fNetName: 'Docker 네트워크',
    fSubnet: '서브넷',
    fGateway: '게이트웨이',
    fKind: '종류',
    fDirection: '방향',
    fPort: '포트',
    fMode: '모드',
    fBind: '바인드 IP',
    dirIn: 'in (수신)',
    dirOut: 'out (송신)',
    fIn: '들어온 호출',
    fOut: '나간 호출',
    fPeer: '상대',
    fCalls: '호출 수',
    fErrors: '오류',
    fLastHeartbeat: '마지막 하트비트',
    fPlanRevision: '플랜 리비전',
    fQueue: '대기열 (queue)',
    fDropped: '버려진 이벤트 (dropped)',
    fSpoolBytes: '스풀 바이트',
    fSpoolSegments: '스풀 세그먼트',
    fGauge: (k) => `게이지 ${k}`,
    fServerName: '서버 이름',
    fServerVersion: '서버 버전',
    fServerProtocols: '프로토콜 라벨',
    fProtocol: '프로토콜',
    fType: '유형',
    fVersions: '버전 (S → T)',
    fService: '서비스',
    fUrl: 'URL',
    fRoute: '경로',
    fRole: '역할',
    fFromTo: '구간',
    fObserved: '관측 여부',
    observedYes: '관측됨',
    observedNo: '예상되었으나 관측되지 않음',
    fP50: 'p50',
    fP95: 'p95',
    latNote: '대시보드 지표 구간 기준입니다. 여러 버킷이면 p50은 호출 수 가중 평균, p95는 최댓값입니다.',
    roleProxy: '프록시',
    roleTarget: 'Target',
    roleDriver: 'Driver',
    virtualNote: '가상 서비스입니다. Target 컨테이너 없이 프록시가 직접 응답(simulate)합니다.',
    none: '없음',
    noCalls: '관측된 호출이 없습니다.',
    noProxies: '연결된 프록시가 없습니다.',
    logsLoading: '로그를 불러오는 중…',
    logsEmpty: '로그가 없습니다.',
    logsError: '로그를 불러오지 못했습니다',
    refresh: '새로고침',
    kindCtl: 'ctl — 제어 및 외부 노출용 네트워크입니다. 프록시와 Driver가 이 네트워크로 Protocol Server에 이벤트·하트비트를 보내고 플랜을 받습니다. 호스트에 노출된 포트도 이 네트워크의 프록시 IP로 들어옵니다.',
    kindSim: 'sim — 서비스 간 통신 네트워크입니다. 프록시끼리, 그리고 Driver가 프록시로 호출을 주고받습니다.',
    kindSvc: 'svc — 서비스별 격리 네트워크입니다. 해당 서비스의 프록시와 Target 컨테이너만 연결되어 Target의 모든 입출력이 프록시를 거칩니다.',
    driverAbout:
      'Driver 컨테이너는 적합성 검사(conformance), 시나리오, 부하 테스트를 실행합니다. sim 네트워크에서 서비스 프록시를 직접 호출하고, ctl 네트워크로 Protocol Server와 통신합니다.',
    hostAbout:
      'Run의 노출(expose) 포트는 호스트의 127.0.0.1:<호스트 포트>에서 해당 서비스 프록시의 ctl IP로 전달되고, 프록시가 svc 네트워크를 거쳐 Target 컨테이너로 넘깁니다.',
    psAbout:
      'Protocol Server는 ctl 네트워크를 통해 프록시와 Driver로부터 트래픽 이벤트(ingest :4310)와 하트비트를 받고, 플랜과 제어 명령을 내려보냅니다.',
    edgeKind: {
      sim: '프록시 → 프록시 (sim 네트워크)',
      host: '호스트 → 프록시 (노출 포트, ctl 네트워크)',
      driver: 'Driver → 프록시 (sim 네트워크)',
      egress: 'Target → 자기 프록시 (svc 네트워크, 나가는 호출)',
      ingress: '프록시 → 자기 Target (svc 네트워크, 들어온 호출)',
    },
    fPath: '경로 종류',
    psIngest: '이벤트 수집 (ingest)',
    psControl: '제어',
    psControlText: '하트비트 · 플랜 · 제어 명령',
  },
  en: {
    title: 'Container topology',
    empty: 'This run has no container topology.',
    explain:
      'Each Target container is attached only to its own svc network, so every call goes through its proxy. Proxies talk to each other over the sim network and to the Protocol Server over the ctl network.',
    clickHint: 'Click an element to see its details.',
    showCtl: 'Show control connections',
    laneCtl: 'External / control',
    laneSim: 'sim network (service-to-service)',
    laneSvc: 'svc networks (isolated per service)',
    host: 'Host (developer PC)',
    noExpose: 'No exposed URLs',
    ps: 'Protocol Server',
    psSub: 'ingest :4310 / control',
    proxy: 'proxy',
    driver: 'Driver',
    driverSub: 'load / scenario container',
    virtualA: 'Virtual service — no Target,',
    virtualB: 'the proxy answers (simulate)',
    restarts: 'restarts',
    calls: 'calls',
    errors: 'errors',
    expected: 'expected (not observed)',
    legendObserved: 'Observed calls (number = calls)',
    legendExpected: 'Expected but not observed',
    legendCtl: 'ctl connection (events, heartbeat, plan)',
    legendSim: 'sim network',
    legendSvc: 'svc network',
    legendPod: 'Service (proxy + Target)',
    podLabel: '{id} · proxy + Target',
    podLabelVirtual: '{id} · proxy (virtual)',
    legendProtocols: 'Protocol legend',
    legendHint: 'Highlights the links of this protocol',
    ingress: 'proxy → Target',
    egress: 'Target → proxy',
    noSvcNet: 'no svc network',
    container: 'container',
    id: 'ID',
    close: 'Close',
    closeAria: 'Close dialog',
    openService: 'Open service page',
    openLogs: 'View traffic logs',
    back: '← Back',
    backAria: 'Back to the element details',
    serviceViewTitle: (id) => `${id} · service page`,
    logsViewTitle: (id) => `${id} · traffic logs`,
    copy: 'Copy',
    copied: 'Copied',
    yes: 'yes',
    no: 'no',
    proxyTitle: (id) => `${id} proxy`,
    targetTitle: (id, rep) => `${id} Target${rep === null ? '' : ` #${rep}`}`,
    driverTitle: 'Driver container',
    hostTitle: 'Host (developer PC)',
    psTitle: 'Protocol Server',
    netTitle: (name) => `Network ${name}`,
    svcNetsTitle: 'svc networks (isolated per service)',
    edgeTitle: (a, b) => `${a} → ${b}`,
    secContainer: 'Container',
    secReady: 'Proxy readiness',
    secProbe: 'Target probe state',
    probeNote: "The proxy's health probe of its Target container. This is not the state of the proxy itself.",
    secNetworks: 'Networks / IPs',
    secListeners: 'Listeners',
    secCalls: 'Observed calls through this proxy',
    secHeartbeat: 'Heartbeat',
    secProxyLogs: 'Proxy container logs (last 30 lines)',
    secTargetLogs: 'Target container logs (last 30 lines)',
    secImage: 'Image',
    secNetwork: 'Network',
    secLabels: 'Server metadata (image labels)',
    secExpose: 'Exposed URLs',
    secProtocols: 'Protocols served',
    secMembers: 'Attached containers',
    secPath: 'How traffic enters',
    secProxies: 'Connected proxies',
    secEdge: 'Call segment',
    fContainerName: 'Container name',
    fContainerId: 'Container ID',
    fProxyImage: 'Proxy image',
    fImage: 'Image',
    fImageId: 'Pinned image ID',
    fPlatform: 'Platform',
    fState: 'State',
    fRestarts: 'Restarts',
    fReady: 'Ready',
    fReadyAt: 'Ready at',
    fVersion: 'Proxy version',
    fEpoch: 'epoch',
    fProbeStatus: 'Target probe state',
    fHealth: 'Health check result',
    fHealthDetail: 'Health check detail',
    fIp: 'IP',
    fNetName: 'Docker network',
    fSubnet: 'Subnet',
    fGateway: 'Gateway',
    fKind: 'Kind',
    fDirection: 'Direction',
    fPort: 'Port',
    fMode: 'Mode',
    fBind: 'Bind IPs',
    dirIn: 'in (ingress)',
    dirOut: 'out (egress)',
    fIn: 'Incoming calls',
    fOut: 'Outgoing calls',
    fPeer: 'Peer',
    fCalls: 'Calls',
    fErrors: 'Errors',
    fLastHeartbeat: 'Last heartbeat',
    fPlanRevision: 'Plan revision',
    fQueue: 'Queue',
    fDropped: 'Dropped events',
    fSpoolBytes: 'Spool bytes',
    fSpoolSegments: 'Spool segments',
    fGauge: (k) => `Gauge ${k}`,
    fServerName: 'Server name',
    fServerVersion: 'Server version',
    fServerProtocols: 'Protocols label',
    fProtocol: 'Protocol',
    fType: 'Type',
    fVersions: 'Versions (S → T)',
    fService: 'Service',
    fUrl: 'URL',
    fRoute: 'Route',
    fRole: 'Role',
    fFromTo: 'Segment',
    fObserved: 'Observed',
    observedYes: 'observed',
    observedNo: 'expected but not observed',
    fP50: 'p50',
    fP95: 'p95',
    latNote: 'Over the dashboard metrics window. With several buckets p50 is the call-weighted mean and p95 the maximum.',
    roleProxy: 'proxy',
    roleTarget: 'Target',
    roleDriver: 'Driver',
    virtualNote: 'Virtual service: there is no Target container, the proxy answers itself (simulate).',
    none: 'none',
    noCalls: 'No observed calls.',
    noProxies: 'No connected proxies.',
    logsLoading: 'Loading logs…',
    logsEmpty: 'No log lines.',
    logsError: 'Could not load the logs',
    refresh: 'Refresh',
    kindCtl: 'ctl — the control and expose network. Proxies and the driver send events and heartbeats to the Protocol Server and receive plans over it; ports exposed on the host also enter through the proxy IP on this network.',
    kindSim: 'sim — the service-to-service network. Proxies call each other (and the driver calls proxies) over it.',
    kindSvc: "svc — an isolated network per service. Only the service's proxy and Target container(s) are attached, so all Target traffic passes the proxy.",
    driverAbout:
      'The driver container runs conformance checks, scenarios and load tests. It calls the service proxies directly on the sim network and talks to the Protocol Server over the ctl network.',
    hostAbout:
      "A run's exposed ports are forwarded from 127.0.0.1:<host port> on the host to the service proxy's ctl IP; the proxy passes the call over the svc network to the Target container.",
    psAbout:
      'The Protocol Server receives traffic events (ingest :4310) and heartbeats from the proxies and the driver over the ctl network, and sends plans and control commands back.',
    edgeKind: {
      sim: 'proxy → proxy (sim network)',
      host: 'host → proxy (exposed port, ctl network)',
      driver: 'driver → proxy (sim network)',
      egress: 'Target → its proxy (svc network, outgoing calls)',
      ingress: 'proxy → its Target (svc network, incoming calls)',
    },
    fPath: 'Path kind',
    psIngest: 'Event ingest',
    psControl: 'Control',
    psControlText: 'heartbeat · plan · control commands',
  },
};

// Geometry (px). One column per service (plus the driver), the proxy card on the sim lane above its svc box.
const MARGIN = 12;
const COL_W = 216;
const CARD_W = 184;
const HOST_W = 300;
const PS_W = 240;
const PS_H = 50;
const LANE_HEAD = 24;
const ARC_H = 58;
const PROXY_H = 92;
const SIM_BOTTOM = 34;
const SVC_HEAD = 40;
const TARGET_H = 74;
const TARGET_GAP = 8;
const TARGET_INSET = 8;
const TARGET_W = CARD_W - 30;
const VIRTUAL_H = 60;
// Box around one service's proxy and Target(s): the pair runs as one unit.
const POD_PAD = 10;
const POD_LABEL_H = 20;
const POD_TINTS = 8;
/** Pastel tint of a service box: by sorted id, so a service keeps its colour however the columns are ordered. */
export function podTintOf(services, id) {
  const ids = services.map((x) => x.id).sort();
  return Math.max(0, ids.indexOf(id)) % POD_TINTS;
}
const MONO_CHAR = 6.8;
const LOG_TAIL = 30;
// Arc routing on the sim lane. LANE_STEP > PILL_H: pills on different levels can never touch.
const LANE_BASE = 22;
const LANE_STEP = 22;
const ANCHOR_GAP = 26;
const ANCHOR_INSET = 14;
const CORNER = 8;
const PILL_GAP = 2;
const PILL_SHIFT = 8;
// Host edges: one row per edge below the host box (room for a pill) and, around the sim lane title, a return row.
const BUS_STEP = 20;
const BEND_STEP = 10;
const BEND_GAP = 12;
// Chain segments between a proxy card and its svc box. The first row of pills leaves the arrowheads on the card visible.
const CHAIN_FIRST = 25;
const CHAIN_ROW = 19;
const FAN_H = 24;

const arr = (v) => (Array.isArray(v) ? v : []);
const isStr = (v) => typeof v === 'string' && v.length > 0;
const str = (v) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const isNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

/** Maps a container / proxy / service status to a CSS modifier. */
/**
 * State of the proxy CONTAINER: `proxy.status` is the proxy's health probe of its Target (e.g. 'starting' for a
 * Target without a health check), so it must not colour the proxy card. Ready proxy = running.
 */
export function proxyState(doc) {
  if (!doc) return '';
  if (doc.proxy?.ready === true) return 'running';
  if (doc.proxy?.ready === false) return 'starting';
  return str(doc.status);
}

export function statusClass(status) {
  const s = String(status ?? 'pending').toLowerCase();
  if (['running', 'ready', 'healthy'].includes(s)) return 'ok';
  if (['failed', 'error', 'unhealthy', 'crashed', 'dead'].includes(s)) return 'bad';
  if (['stopped', 'exited', 'stopping', 'removed', 'finished'].includes(s)) return 'off';
  return 'warn';
}

/** Shortens a string in the middle so it fits `max` characters. */
function fit(s, max) {
  const v = str(s);
  if (v.length <= max) return v;
  if (max <= 3) return v.slice(0, max);
  const head = Math.ceil((max - 1) / 2);
  const tail = max - 1 - head;
  return `${v.slice(0, head)}…${tail ? v.slice(-tail) : ''}`;
}
const charsFor = (px, charW = MONO_CHAR) => Math.max(4, Math.floor(px / charW));
const shortId = (id) => str(id).slice(0, 12);
/** Approximate rendered width (px) of a 12px label (wide glyphs for Hangul / CJK). */
const labelWidth = (text) => [...str(text)].reduce((w, ch) => w + (ch.codePointAt(0) >= 0x1100 ? 12 : 6.8), 0);

/** Container / network name without the run prefix (`airsim_<runId>_`). */
function stripRun(name, runId) {
  const v = str(name);
  const prefix = `airsim_${str(runId)}_`;
  return runId && v.startsWith(prefix) ? v.slice(prefix.length) : v;
}

/** { from, to } of a peers row group (the peer may be an object { from, to } or a plain string). */
function edgeOf(group) {
  const peer = group?.peer;
  if (peer && typeof peer === 'object') return { from: str(peer.from), to: str(peer.to ?? group?.serviceId) };
  if (isStr(peer)) return { from: peer, to: str(group?.serviceId) };
  return { from: '', to: str(group?.serviceId) };
}

/** Distinct listener ports of a proxy: { in: [...], out: [...] } (from proxy.listeners, else the topology). */
function listenersOf(doc, topo) {
  const ins = new Set();
  const outs = new Set();
  const listeners = arr(doc?.proxy?.listeners);
  if (listeners.length) {
    for (const l of listeners) {
      if (!Number.isFinite(Number(l?.port))) continue;
      if (l?.direction === 'egress') outs.add(Number(l.port));
      else ins.add(Number(l.port));
    }
  } else {
    for (const l of arr(topo?.ingress)) if (Number.isFinite(Number(l?.port))) ins.add(Number(l.port));
    for (const l of arr(topo?.egress)) if (Number.isFinite(Number(l?.port))) outs.add(Number(l.port));
  }
  const sort = (s) => [...s].sort((a, b) => a - b);
  return { in: sort(ins), out: sort(outs) };
}

/** Listener rows of a proxy for the dialog: { direction: 'in'|'out', port, mode, ips[] }. */
function listenerRowsOf(doc, topo) {
  const listeners = arr(doc?.proxy?.listeners);
  if (listeners.length) {
    return listeners
      .filter((l) => isNum(l?.port))
      .map((l) => ({ direction: l.direction === 'egress' ? 'out' : 'in', port: Number(l.port), mode: str(l.mode), ips: arr(l.ips).map(str) }));
  }
  return [
    ...arr(topo?.ingress).filter((l) => isNum(l?.port)).map((l) => ({ direction: 'in', port: Number(l.port), mode: str(l.mode), ips: [] })),
    ...arr(topo?.egress).filter((l) => isNum(l?.port)).map((l) => ({ direction: 'out', port: Number(l.port), mode: str(l.mode), ips: [] })),
  ];
}

/** Target containers of a service: one per replica (topology names/IPs merged with the service doc). */
function targetsOf(topo, doc, image, override) {
  const reps = arr(doc?.replicas);
  const names = arr(topo?.containers?.targets);
  const ips = arr(topo?.networks?.svc?.targetIps);
  const ids = arr(doc?.docker?.targetIds);
  const n = Math.max(reps.length, names.length, ips.length, 1);
  const status = override || doc?.status;
  return Array.from({ length: n }, (_, i) => {
    const rep = reps.find((r) => r?.replica === i) || reps[i] || null;
    return {
      replica: i,
      replicated: n > 1,
      name: str(names[i] ?? (i === 0 ? topo?.containers?.target : '')),
      id: str(rep?.containerId ?? ids[i] ?? (i === 0 ? doc?.docker?.targetId : '')),
      ip: str(rep?.ip ?? ips[i] ?? (i === 0 ? topo?.networks?.svc?.targetIp ?? doc?.docker?.targetIp : '')),
      state: str(n > 1 ? rep?.state ?? status : status ?? rep?.state),
      restarts: num(rep?.restarts ?? doc?.restarts),
      image,
    };
  });
}

/** Adds a peers row's latency to an aggregate (p50 weighted by calls, p95 = max). */
function addLatency(agg, row) {
  const w = Math.max(1, num(row?.count));
  if (isNum(row?.p50)) {
    agg.p50w += Number(row.p50) * w;
    agg.latN += w;
  }
  if (isNum(row?.p95)) agg.p95 = agg.p95 === null ? Number(row.p95) : Math.max(agg.p95, Number(row.p95));
}
const newAgg = () => ({ count: 0, errors: 0, p50w: 0, latN: 0, p95: null });
const p50Of = (agg) => (agg && agg.latN ? agg.p50w / agg.latN : null);

/**
 * Builds the drawing model of a run: services in column order, driver, networks and edges.
 * @param {object} run GET /runs/:id
 * @param {object[]|{series: object[]}} peers GET /runs/:id/metrics?groupBy=serviceId,peer,direction (series)
 * @param {object} [layout] GET /runs/:id/layout (expectedEdges)
 * @param {Record<string,string>} [overrides] live service statuses (SSE)
 */
export function buildContainerModel(run, peers, layout, overrides = {}) {
  const topo = run?.topology;
  if (!topo || !Array.isArray(topo.services)) return null;
  const runId = str(run?.runId ?? topo.runId);
  const docs = new Map(arr(run?.services).map((s) => [str(s?.serviceId), s]));
  const cfg = new Map(arr(run?.config?.services).map((s) => [str(s?.id), s]));
  const nets = arr(topo.networks);
  const ctlNet = nets.find((n) => n?.kind === 'ctl') || null;
  const simNet = nets.find((n) => n?.kind === 'sim') || null;
  const svcNets = new Map(nets.filter((n) => n?.kind === 'svc').map((n) => [str(n.serviceId), n]));

  const services = topo.services.filter((t) => isStr(t?.serviceId)).map((t, index) => {
    const id = t.serviceId;
    const doc = docs.get(id) || {};
    const virtual = !!(t.virtual ?? doc.virtual);
    const image = str(doc?.image?.ref || cfg.get(id)?.image);
    const net = svcNets.get(id) || (t.networks?.svc ? { name: t.networks.svc.name } : null);
    return {
      id,
      index,
      virtual,
      status: str(overrides[id] || doc.status),
      doc,
      topo: t,
      proxy: {
        name: str(t.containers?.proxy),
        id: str(doc?.docker?.proxyId),
        simIp: str(t.networks?.sim?.ip ?? doc?.docker?.simIp ?? doc?.proxy?.ips?.sim),
        ctlIp: str(t.networks?.ctl?.ip ?? doc?.docker?.ctlIp ?? doc?.proxy?.ips?.ctl),
        svcIp: str(t.networks?.svc?.proxyIp ?? doc?.proxy?.ips?.svc),
        status: proxyState(doc),
        listeners: listenersOf(doc, t),
        listenerRows: listenerRowsOf(doc, t),
        nets: {
          ctl: str(t.networks?.ctl?.name ?? ctlNet?.name),
          sim: str(t.networks?.sim?.name ?? simNet?.name),
          svc: str(t.networks?.svc?.name ?? net?.name),
        },
      },
      svcNet: net ? { name: str(net.name), subnet: str(net.subnet), gateway: str(net.gateway) } : null,
      targets: virtual ? [] : targetsOf(t, doc, image, overrides[id]),
    };
  });
  const ids = new Set(services.map((s) => s.id));

  const driverDoc = arr(run?.services).find((s) => s?.role === 'driver') || docs.get('driver') || null;
  const driver = topo.driver
    ? {
        name: str(topo.driver.container),
        id: str(driverDoc?.docker?.proxyId),
        simIp: str(topo.driver.sim?.ip ?? driverDoc?.docker?.simIp),
        ctlIp: str(topo.driver.ctl?.ip ?? driverDoc?.docker?.ctlIp),
        simNet: str(topo.driver.sim?.name ?? simNet?.name),
        ctlNet: str(topo.driver.ctl?.name ?? ctlNet?.name),
        status: proxyState(driverDoc),
        doc: driverDoc,
      }
    : null;

  // Observed edges: ingress rows, counted at the callee proxy. Egress rows give the Target -> proxy latency.
  const rows = Array.isArray(peers) ? peers : arr(peers?.series);
  const edges = new Map();
  const egress = new Map();
  const egressByKind = new Map();
  const add = (kind, from, to, observed) => {
    const key = `${kind}\u0000${from}\u0000${to}`;
    let e = edges.get(key);
    if (!e) {
      e = { key, kind, from, to, observed: false, ...newAgg() };
      edges.set(key, e);
    }
    if (observed) e.observed = true;
    return e;
  };
  for (const row of rows) {
    if (row?.group?.direction === 'egress') {
      const sid = str(row.group.serviceId);
      if (!ids.has(sid)) continue;
      if (!egress.has(sid)) egress.set(sid, newAgg());
      addLatency(egress.get(sid), row);
      const peer = row.group.peer;
      const callee = peer && typeof peer === 'object' ? str(peer.to) : str(peer);
      if (ids.has(callee)) {
        const k = kindOfService(run, callee, layout);
        if (!egressByKind.has(sid)) egressByKind.set(sid, new Map());
        const byKind = egressByKind.get(sid);
        if (!byKind.has(k)) byKind.set(k, newAgg());
        addLatency(byKind.get(k), row);
      }
      continue;
    }
    if (!row || row.group?.direction !== 'ingress') continue;
    const { from, to } = edgeOf(row.group);
    if (!ids.has(to) || !isStr(from) || from === to) continue;
    const kind = from === 'host' ? 'host' : from === 'driver' ? (driver ? 'driver' : null) : ids.has(from) ? 'sim' : null;
    if (!kind) continue;
    const count = num(row.count);
    const e = add(kind, from, to, true);
    e.count += count;
    e.errors += Number.isFinite(Number(row.errors)) ? Number(row.errors) : num(row.errorRate) * count;
    addLatency(e, row);
  }
  // Expected edges: config consumes, the layout's expected edges and the exposed ports.
  for (const [id, c] of cfg) {
    if (!ids.has(id)) continue;
    for (const to of arr(c?.consumes)) {
      const callee = typeof to === 'string' ? to : str(to?.service ?? to?.serviceId);
      if (ids.has(callee) && callee !== id) add('sim', id, callee, false);
    }
  }
  for (const e of arr(layout?.topology?.expectedEdges)) {
    if (ids.has(e?.from) && ids.has(e?.to) && e.from !== e.to) add('sim', e.from, e.to, false);
  }
  const expose = arr(run?.expose).filter((e) => isStr(e?.serviceId));
  for (const e of expose) if (ids.has(e.serviceId)) add('host', 'host', e.serviceId, false);
  for (const e of edges.values()) {
    e.errors = Math.round(e.errors);
    e.proto = kindOfService(run, e.to, layout);
  }

  // Column order: callers left -> callees right (longest path over observed + expected edges, cycles broken).
  const list = [...edges.values()];
  const facing = new Set(list.filter((e) => e.kind !== 'sim').map((e) => e.to));
  const exposed = new Set(expose.map((e) => e.serviceId));
  const succ = new Map(services.map((s) => [s.id, new Set()]));
  for (const e of list) if (e.kind === 'sim') succ.get(e.from).add(e.to);
  const indeg = new Map(services.map((s) => [s.id, 0]));
  for (const set of succ.values()) for (const to of set) indeg.set(to, indeg.get(to) + 1);
  const rank = new Map(services.map((s) => [s.id, 0]));
  const remaining = new Set(services.map((s) => s.id));
  const prefer = (a, b) =>
    Number(exposed.has(b.id)) - Number(exposed.has(a.id)) || Number(facing.has(b.id)) - Number(facing.has(a.id)) || a.index - b.index;
  while (remaining.size) {
    let ready = services.filter((s) => remaining.has(s.id) && indeg.get(s.id) === 0);
    if (!ready.length) {
      const left = services.filter((s) => remaining.has(s.id));
      left.sort((a, b) => indeg.get(a.id) - indeg.get(b.id) || prefer(a, b));
      ready = [left[0]];
    }
    for (const s of ready) {
      remaining.delete(s.id);
      for (const to of succ.get(s.id)) {
        if (!remaining.has(to)) continue;
        indeg.set(to, indeg.get(to) - 1);
        rank.set(to, Math.max(rank.get(to), rank.get(s.id) + 1));
      }
    }
  }
  // Services without any edge go last, so arcs between connected services do not jump over them.
  const linked = new Set(list.flatMap((e) => [e.from, e.to]));
  const maxRank = Math.max(0, ...rank.values());
  for (const s of services) if (!linked.has(s.id)) rank.set(s.id, maxRank + 1);
  const ordered = [...services].sort((a, b) => rank.get(a.id) - rank.get(b.id) || prefer(a, b));

  // Aggregated chain segments: egress per caller (Target -> its proxy) and ingress per callee (proxy -> Target).
  const segIn = new Map();
  const segOut = new Map();
  // Egress split per callee protocol kind: serviceId -> Map(kind -> aggregate + the callees of that kind).
  const segOutKinds = new Map();
  for (const e of list) {
    if (!e.observed) continue;
    const i = segIn.get(e.to) || newAgg();
    i.count += e.count;
    i.errors += e.errors;
    i.p50w += e.p50w;
    i.latN += e.latN;
    if (e.p95 !== null) i.p95 = i.p95 === null ? e.p95 : Math.max(i.p95, e.p95);
    segIn.set(e.to, i);
    if (e.kind === 'sim') {
      const o = segOut.get(e.from) || newAgg();
      o.count += e.count;
      o.errors += e.errors;
      segOut.set(e.from, o);
      if (!segOutKinds.has(e.from)) segOutKinds.set(e.from, new Map());
      const kinds = segOutKinds.get(e.from);
      if (!kinds.has(e.proto)) kinds.set(e.proto, { ...newAgg(), callees: [] });
      const k = kinds.get(e.proto);
      k.count += e.count;
      k.errors += e.errors;
      k.callees.push(e.to);
    }
  }
  const setLatency = (agg, lat) => {
    if (lat) Object.assign(agg, { p50w: lat.p50w, latN: lat.latN, p95: lat.p95 });
  };
  for (const [sid, o] of segOut) setLatency(o, egress.get(sid));
  for (const [sid, kinds] of segOutKinds) {
    // A kind without egress rows (WebSocket traffic has none) simply shows no latency.
    for (const [k, agg] of kinds) setLatency(agg, kinds.size === 1 ? egress.get(sid) : egressByKind.get(sid)?.get(k));
  }

  return { runId, ctlNet, simNet, svcNets, services: ordered, driver, edges: list, expose, segIn, segOut, segOutKinds, kindOf: (id) => kindOfService(run, id, layout) };
}

const round1 = (v) => Math.round(v * 10) / 10;
const rateOf = (e) => (e.count ? e.errors / e.count : 0);

/** Drops zero-length and collinear steps of an orthogonal polyline. */
function cleanLine(points) {
  const out = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && last.x === p.x && last.y === p.y) continue;
    const prev = out[out.length - 2];
    if (prev && last && ((prev.x === last.x && last.x === p.x) || (prev.y === last.y && last.y === p.y))) out.pop();
    out.push(p);
  }
  return out;
}

/** SVG path of an orthogonal polyline with rounded corners. */
function roundedPath(points) {
  let d = `M${points[0].x},${points[0].y}`;
  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    const next = points[i + 1];
    if (!next) {
      d += ` L${p.x},${p.y}`;
      break;
    }
    const prev = points[i - 1];
    const lenA = Math.abs(p.x - prev.x) + Math.abs(p.y - prev.y);
    const lenB = Math.abs(next.x - p.x) + Math.abs(next.y - p.y);
    const r = Math.min(CORNER, lenA / 2, lenB / 2);
    const toward = (from, to, len) => ({ x: round1(from.x + ((to.x - from.x) / len) * r), y: round1(from.y + ((to.y - from.y) / len) * r) });
    const a = toward(p, prev, lenA);
    const b = toward(p, next, lenB);
    d += ` L${a.x},${a.y} Q${p.x},${p.y} ${b.x},${b.y}`;
  }
  return d;
}

const touchesBox = (box, a, b) =>
  Math.max(a.x, b.x) > box.left && Math.min(a.x, b.x) < box.right && Math.max(a.y, b.y) > box.top && Math.min(a.y, b.y) < box.bottom;

/**
 * Places a pill on the row `y` of its line: the position nearest to `x0` within [xMin, xMax] that overlaps no placed
 * pill and is crossed by no other line, else the one with the fewest conflicts. Adds the pill to `placed`.
 */
function placePill({ x0, xMin, xMax, y, w, own }, placed, lines) {
  const conflicts = (x) => {
    const box = { left: x - w / 2 - PILL_GAP, right: x + w / 2 + PILL_GAP, top: y - PILL_H / 2 - 1, bottom: y + PILL_H / 2 + 1 };
    let n = 0;
    for (const o of placed) if (box.left < o.right && box.right > o.left && box.top < o.bottom && box.bottom > o.top) n += 100;
    for (const l of lines) {
      if (l.key === own) continue;
      for (let i = 1; i < l.points.length; i++) if (touchesBox(box, l.points[i - 1], l.points[i])) n += 1;
    }
    return n;
  };
  const lo = Math.min(xMin + w / 2, x0);
  const hi = Math.max(xMax - w / 2, x0);
  const candidates = [x0];
  for (let d = PILL_SHIFT; x0 - d >= lo || x0 + d <= hi; d += PILL_SHIFT) {
    if (x0 - d >= lo) candidates.push(x0 - d);
    if (x0 + d <= hi) candidates.push(x0 + d);
  }
  let best = x0;
  let bestN = Infinity;
  for (const x of candidates) {
    const n = conflicts(x);
    if (n < bestN) {
      best = x;
      bestN = n;
    }
    if (!n) break;
  }
  placed.push({ left: best - w / 2, right: best + w / 2, top: y - PILL_H / 2, bottom: y + PILL_H / 2 });
  return { x: round1(best), y: round1(y) };
}

/**
 * Horizontal layout of the chain segments of a service (x relative to the card): one line per callee kind for the
 * egress, whose pills go row by row wherever they fit next to each other, and the ingress pill at the right edge.
 * The lines leave the Target to the right of the svc network's text and fan out above the svc box.
 */
function chainOf(model, s) {
  if (s.virtual || !s.targets.length) return null;
  const kinds = model.segOutKinds.get(s.id) || new Map();
  const list = KIND_IDS.filter((k) => kinds.get(k)?.count > 0).map((k) => ({ kind: k, agg: kinds.get(k) }));
  const n = list.length;
  const rows = [];
  const fit = (left, right) => {
    let row = rows.findIndex((taken) => taken.every(([a, b]) => right + PILL_GAP < a || left - PILL_GAP > b));
    if (row < 0) {
      row = rows.length;
      rows.push([]);
    }
    rows[row].push([left, right]);
    return row;
  };
  const egress = list.map(({ kind, agg }, i) => {
    const w = pillWidth(kind, agg.count, rateOf(agg));
    const xt = n > 1 ? 34 + (80 * i) / (n - 1) : 84;
    const xb = n > 1 ? 140 + (20 * i) / (n - 1) : 148;
    const px = Math.min(Math.max(xt, w / 2 + 1), CARD_W - w / 2 - 1);
    return { kind, agg, xt, xb, px, row: fit(px - w / 2, px + w / 2) };
  });
  const seg = model.segIn.get(s.id);
  let ingress = null;
  if (seg?.count > 0) {
    const kind = model.kindOf(s.id);
    const w = pillWidth(kind, seg.count, rateOf(seg));
    const gx = CARD_W - 11;
    const px = Math.min(gx, CARD_W - w / 2 - 1);
    ingress = { kind, agg: seg, gx, px, row: fit(px - w / 2, px + w / 2) };
  }
  return { egress, ingress, rows: rows.length };
}

/** Computes the coordinates of every box and line of the model. `simTitleEnd`: right end of the sim lane's title. */
function computeGeometry(model, simTitleEnd) {
  const cols = model.services.length + (model.driver ? 1 : 0);
  const width = Math.max(MARGIN * 2 + cols * COL_W, MARGIN * 2 + HOST_W + PS_W + 80);
  const colX = (i) => MARGIN + i * COL_W + (COL_W - CARD_W) / 2;
  const colOf = new Map(model.driver ? [['driver', 0]] : []);
  model.services.forEach((s, i) => colOf.set(s.id, i + (model.driver ? 1 : 0)));

  // Arcs, shortest first: a short arc sits low, an arc spanning it always above it (every level below is taken).
  const arcs = model.edges
    .filter((e) => e.kind === 'sim' || e.kind === 'driver')
    .map((edge) => ({ edge, span: Math.abs(colOf.get(edge.to) - colOf.get(edge.from)) }))
    .sort((a, b) => a.span - b.span || (a.edge.key < b.edge.key ? -1 : 1));
  const hostEdges = model.edges.filter((e) => e.kind === 'host');

  // Anchors on the top edge of each card: arcs from the left, the host edge, arcs to the right. A longer arc runs
  // higher and anchors nearer the middle, so the arcs of one card nest instead of crossing each other.
  const anchors = new Map();
  for (const [id, col] of colOf) {
    const ends = [];
    for (const { edge } of arcs) {
      if (edge.from === id) ends.push({ key: `${edge.key}>from`, other: colOf.get(edge.to) });
      if (edge.to === id) ends.push({ key: `${edge.key}>to`, other: colOf.get(edge.from) });
    }
    const host = hostEdges.find((e) => e.to === id);
    const seq = [
      ...ends.filter((a) => a.other < col).map((a) => a.key),
      ...(host ? [`${host.key}>to`] : []),
      ...ends.filter((a) => a.other > col).map((a) => a.key).reverse(),
    ];
    const gap = seq.length > 1 ? Math.min(ANCHOR_GAP, (CARD_W - 2 * ANCHOR_INSET) / (seq.length - 1)) : 0;
    seq.forEach((key, i) => anchors.set(key, round1(colX(col) + CARD_W / 2 + (i - (seq.length - 1) / 2) * gap)));
  }

  // Levels: an arc takes the lowest level free over its range, widened to its pill so pills of a level cannot touch.
  const levels = [];
  for (const a of arcs) {
    a.x1 = anchors.get(`${a.edge.key}>from`);
    a.x2 = anchors.get(`${a.edge.key}>to`);
    const w = a.edge.observed ? pillWidth(a.edge.proto, a.edge.count, rateOf(a.edge)) : 0;
    const mid = (a.x1 + a.x2) / 2;
    const lo = Math.min(a.x1, a.x2, mid - w / 2) - PILL_GAP * 2;
    const hi = Math.max(a.x1, a.x2, mid + w / 2) + PILL_GAP * 2;
    let level = levels.findIndex((taken) => taken.every(([p, q]) => hi < p || lo > q));
    if (level < 0) {
      level = levels.length;
      levels.push([]);
    }
    levels[level].push([lo, hi]);
    a.level = level;
    a.w = w;
  }

  // External / control lane: host and Protocol Server, then one row per host edge.
  const hostLines = Math.max(1, model.expose.length);
  const hostH = 30 + 16 * hostLines;
  const host = { x: MARGIN + 8, y: 32, w: HOST_W, h: hostH };
  const ps = { x: width - MARGIN - 8 - PS_W, y: 32, w: PS_W, h: PS_H };
  const boxesBottom = 32 + Math.max(hostH, PS_H);
  const busTop = boxesBottom + 12;
  const lane1 = { top: 0, height: hostEdges.length ? busTop + (hostEdges.length - 1) * BUS_STEP + 12 : boxesBottom + 18 };

  // Sim lane: a host edge whose card lies under the lane title goes around it, over a row above the arcs.
  const byAnchor = [...hostEdges].sort((a, b) => anchors.get(`${a.key}>to`) - anchors.get(`${b.key}>to`));
  const bent = byAnchor.filter((e) => anchors.get(`${e.key}>to`) <= simTitleEnd);
  const arcsTop = lane1.height + LANE_HEAD + (bent.length ? 6 + bent.length * BEND_STEP : 0);
  const arcsH = levels.length ? Math.max(ARC_H, LANE_BASE + (levels.length - 1) * LANE_STEP + 18) : ARC_H;
  const cardTop = arcsTop + arcsH;
  const cardBottom = cardTop + PROXY_H;

  // Lane below the cards: tall enough for the rows of pills of the busiest chain.
  const chains = new Map(model.services.map((s) => [s.id, chainOf(model, s)]));
  const chainRows = Math.max(1, ...[...chains.values()].map((c) => c?.rows || 0));
  const simBottom = Math.max(SIM_BOTTOM, CHAIN_FIRST + (chainRows - 1) * CHAIN_ROW + 10 + FAN_H + 2 - 30);
  const lane2 = { top: lane1.height, height: cardBottom + simBottom - lane1.height };
  const lane3top = lane2.top + lane2.height;
  const boxTop = lane3top + 30;

  let col = 0;
  const driver = model.driver ? { x: colX(col++), y: cardTop, w: CARD_W, h: PROXY_H } : null;
  const cols3 = new Map();
  let maxBox = VIRTUAL_H;
  for (const s of model.services) {
    const x = colX(col++);
    const n = s.targets.length;
    const boxH = s.virtual ? VIRTUAL_H : SVC_HEAD + n * (TARGET_H + TARGET_GAP) + 4;
    maxBox = Math.max(maxBox, boxH);
    cols3.set(s.id, {
      x,
      cx: x + CARD_W / 2,
      card: { x, y: cardTop, w: CARD_W, h: PROXY_H },
      box: { x, y: boxTop, w: CARD_W, h: boxH },
      targets: s.targets.map((_, i) => ({ x: x + TARGET_INSET, y: boxTop + SVC_HEAD + i * (TARGET_H + TARGET_GAP), w: TARGET_W, h: TARGET_H })),
    });
  }
  // All service boxes end on the same line, under the tallest svc network box, with the label row inside.
  const podTop = cardTop - POD_PAD;
  const podBottom = boxTop + maxBox + POD_PAD + POD_LABEL_H;
  for (const c of cols3.values()) c.pod = { x: c.x - POD_PAD, y: podTop, w: CARD_W + POD_PAD * 2, h: podBottom - podTop };
  const lane3 = { top: lane3top, height: podBottom - lane3top + 12 };

  // Lines. Arcs: straight up from the start anchor, over at their level, straight down onto the end anchor.
  const routes = new Map();
  const lines = [];
  for (const a of arcs) {
    a.y = cardTop - LANE_BASE - a.level * LANE_STEP;
    a.points = cleanLine([{ x: a.x1, y: cardTop }, { x: a.x1, y: a.y }, { x: a.x2, y: a.y }, { x: a.x2, y: cardTop - 1 }]);
    lines.push({ key: a.edge.key, points: a.points });
  }
  const hostRoutes = byAnchor.map((e, k) => {
    const sx = round1(host.x + 24 + ((host.w - 48) * (k + 1)) / (byAnchor.length + 1));
    const tx = anchors.get(`${e.key}>to`);
    // The leftmost card takes the lowest row: the host edges nest instead of crossing.
    const busY = busTop + (byAnchor.length - 1 - k) * BUS_STEP;
    const b = bent.indexOf(e);
    const turnX = b < 0 ? tx : round1(simTitleEnd + BEND_GAP + b * BEND_GAP);
    const points = cleanLine([
      { x: sx, y: host.y + host.h },
      { x: sx, y: busY },
      { x: turnX, y: busY },
      ...(b < 0 ? [] : [{ x: turnX, y: lane2.top + LANE_HEAD + 6 + b * BEND_STEP }, { x: tx, y: lane2.top + LANE_HEAD + 6 + b * BEND_STEP }]),
      { x: tx, y: cardTop - 1 },
    ]);
    lines.push({ key: e.key, points });
    return { edge: e, points, busY, xA: Math.min(sx, turnX), xB: Math.max(sx, turnX) };
  });

  // Pills, shortest arc first.
  const placed = [];
  for (const a of arcs) {
    const lo = Math.min(a.x1, a.x2) + CORNER;
    const hi = Math.max(a.x1, a.x2) - CORNER;
    const label = a.w ? placePill({ x0: (a.x1 + a.x2) / 2, xMin: lo, xMax: hi, y: a.y, w: a.w, own: a.edge.key }, placed, lines) : null;
    routes.set(a.edge.key, { d: roundedPath(a.points), label, level: a.level, apexY: a.y, x1: a.x1, x2: a.x2 });
  }
  for (const h of hostRoutes) {
    const w = h.edge.observed ? pillWidth(h.edge.proto, h.edge.count, rateOf(h.edge)) : 0;
    const label = w ? placePill({ x0: (h.xA + h.xB) / 2, xMin: h.xA + CORNER, xMax: h.xB - CORNER, y: h.busY, w, own: h.edge.key }, placed, lines) : null;
    routes.set(h.edge.key, { d: roundedPath(h.points), label });
  }

  // Chain segments: the absolute coordinates of the lines and pills laid out by chainOf.
  const chainY = (row) => cardBottom + CHAIN_FIRST + row * CHAIN_ROW;
  const chainLines = new Map();
  for (const s of model.services) {
    const ch = chains.get(s.id);
    if (!ch) continue;
    const c = cols3.get(s.id);
    const fanFrom = boxTop - 2;
    const fanTo = fanFrom - FAN_H;
    chainLines.set(s.id, {
      egress: ch.egress.map((g) => {
        const xb = c.x + g.xb;
        const xt = c.x + g.xt;
        return {
          kind: g.kind,
          agg: g.agg,
          d: `M${xb},${c.targets[0].y} L${xb},${fanFrom} C${xb},${fanFrom - FAN_H / 2} ${xt},${fanTo + FAN_H / 2} ${xt},${fanTo} L${xt},${cardBottom + 1}`,
          label: { x: round1(c.x + g.px), y: chainY(g.row) },
        };
      }),
      ingress: ch.ingress
        ? {
            kind: ch.ingress.kind,
            agg: ch.ingress.agg,
            gx: c.x + ch.ingress.gx,
            label: { x: round1(c.x + ch.ingress.px), y: chainY(ch.ingress.row) },
          }
        : null,
    });
  }

  return { width, height: lane3.top + lane3.height, lane1, lane2, lane3, host, ps, driver, cols: cols3, cardTop, cardBottom, routes, chains: chainLines };
}

/**
 * 'in :8080 · out :3000 :9000', shortened to `max` characters by replacing trailing ports with '+N'
 * (never cut inside a port number).
 */
function listenerText(listeners, max) {
  const part = (label, ports, k) => (ports.length ? `${label} ${ports.slice(0, k).map((p) => `:${p}`).join(' ')}${k < ports.length ? ` +${ports.length - k}` : ''}` : '');
  const build = (ki, ko) => [part('in', listeners.in, ki), part('out', listeners.out, ko)].filter(Boolean).join(' · ');
  let ki = listeners.in.length;
  let ko = listeners.out.length;
  let text = build(ki, ko);
  while (text.length > max && (ko > 1 || ki > 1)) {
    if (ko > 1 && (ko >= ki || ki <= 1)) ko -= 1;
    else ki -= 1;
    text = build(ki, ko);
  }
  return text;
}

const fmt = (n) => (Math.round(n * 100) / 100).toString();
/** Latency in ms with one decimal ('3.5 ms'); '—' when unknown. */
export const fmtMs = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : `${Math.round(Number(v) * 10) / 10} ms`);

/** One edge: path in the colour of its protocol, optional pill, tooltip; a button that opens the edge dialog. */
function Edge({ edge, proto, d, label, marker, kind, extra = {}, tip, act, pillId, focusKind }) {
  const focusCls = focusKind ? (focusKind === proto ? ' proto-hl' : ' proto-dim') : '';
  return (
    <g
      className={`ctopo-edge ctopo-click proto-${proto}${edge.observed ? ' observed' : ' ctopo-edge-expected expected'}${focusCls}`}
      data-kind={kind}
      data-proto={proto}
      data-from={edge.from}
      data-to={edge.to}
      data-observed={edge.observed ? 'true' : 'false'}
      data-count={String(edge.count)}
      {...extra}
      {...act}
    >
      <title>{tip}</title>
      <path d={d} fill="none" strokeDasharray={edge.observed ? undefined : '6 4'} markerEnd={`url(#${marker}-${proto})`} />
      {/* Wide transparent stroke: an easier click / hover target than the 2px line. */}
      <path className="ctopo-edge-hit" d={d} fill="none" />
      {edge.observed && label ? (
        <ProtoPill id={pillId} className="ctopo-count" kind={proto} count={edge.count} errorRate={rateOf(edge)} x={label.x} y={label.y} />
      ) : null}
    </g>
  );
}

/** Clickable lane title (opens the network dialog). */
function LaneLabel({ x, y, text, act, lane }) {
  const w = labelWidth(text) + 12;
  return (
    <g className="ctopo-lane-label ctopo-click" data-testid={`ctopo-lane-label-${lane}`} data-lane={lane} {...act}>
      <rect className="ctopo-lane-hit" x={x - 6} y={y - 14} width={w} height={20} rx={4} />
      <text x={x} y={y} className="ctopo-lane-title">
        {text}
      </text>
    </g>
  );
}

// ---------------------------------------------------------------------------------------------------------
// Dialog

/**
 * Centered modal dialog: backdrop / Escape / ✕ close, focus moved in and trapped, restored by the caller.
 * `onBack` adds a "← 뒤로" button to the header; `wide` grows the panel for an embedded page; `view` is the kind
 * of the current view ('' = element details) and `viewKey` identifies it in the dialog's stack (focus moves back
 * into the panel when it changes).
 */
function Dialog({ title, kind, onClose, onBack, wide = false, view = '', viewKey = '', children, footer, T }) {
  const panel = useRef(null);
  const titleId = `ctopo-dlg-title-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    // A view change removes the button that pushed / popped it: keep the focus inside the dialog.
    const el = panel.current;
    if (el && !el.contains(document.activeElement)) el.focus();
  }, [viewKey]);
  useEffect(() => {
    const el = panel.current;
    if (el && !el.contains(document.activeElement)) el.focus();
    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        // An inner drawer / dialog of an embedded page (e.g. the logs event drawer) closes itself on Escape
        // (window listener): leave the key to it so only the innermost layer closes.
        if (ev.defaultPrevented || (el && el.querySelector('[role="dialog"], .drawer'))) return;
        ev.preventDefault();
        ev.stopPropagation();
        closeRef.current();
        return;
      }
      if (ev.key !== 'Tab' || !el) return;
      const items = [...el.querySelectorAll('a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])')];
      if (!items.length) {
        ev.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (ev.shiftKey && (active === first || active === el || !el.contains(active))) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && (active === last || !el.contains(active))) {
        ev.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      className="ctopo-dlg-backdrop"
      data-testid="ctopo-dialog-backdrop"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div
        className={`ctopo-dlg${wide ? ' ctopo-dlg-wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        ref={panel}
        data-testid="ctopo-dialog"
        data-kind={kind}
        data-view={view || 'info'}
      >
        <header className="ctopo-dlg-head">
          {onBack ? (
            <button type="button" className="btn btn-sm ctopo-dlg-back" data-action="back" aria-label={T.backAria} title={T.backAria} onClick={onBack}>
              {T.back}
            </button>
          ) : null}
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="ctopo-dlg-x" data-testid="ctopo-dialog-x" aria-label={T.closeAria} title={T.closeAria} onClick={onClose}>
            ✕
          </button>
        </header>
        <div className={`ctopo-dlg-body${wide ? ' ctopo-dlg-body-wide' : ''}`}>{children}</div>
        <footer className="ctopo-dlg-foot">
          {footer}
          <button type="button" className="btn" data-action="close" onClick={onClose}>
            {T.close}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

function Section({ title, children, id }) {
  return (
    <section className="ctopo-dlg-sec" data-section={id}>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

/** Definition list; rows with an empty value are skipped. rows = [[field, label, value], ...] */
function Fields({ rows }) {
  const shown = rows.filter((r) => r && r[2] !== null && r[2] !== undefined && r[2] !== '' && r[2] !== false);
  if (!shown.length) return null;
  return (
    <dl className="ctopo-dl">
      {shown.map(([field, label, value]) => (
        <div className="ctopo-dl-row" key={field} data-field={field}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Table({ head, rows, testId }) {
  return (
    <div className="ctopo-dlg-table-wrap">
      <table className="ctopo-dlg-table" data-testid={testId}>
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((cells, i) => (
            <tr key={i}>
              {cells.map((c, j) => (
                <td key={j}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CopyButton({ text, T }) {
  const [done, setDone] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = () => {
    const clip = globalThis.navigator?.clipboard;
    if (typeof clip?.writeText !== 'function') return;
    Promise.resolve(clip.writeText(text))
      .then(() => {
        setDone(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setDone(false), 1500);
      })
      .catch(() => {});
  };
  return (
    <button type="button" className="btn btn-sm ctopo-copy" data-copy={text} onClick={copy}>
      {done ? T.copied : T.copy}
    </button>
  );
}

/** Short id + full id with a copy button. */
function IdValue({ id, T }) {
  if (!isStr(id)) return null;
  return (
    <span className="ctopo-id">
      <code className="ctopo-id-short">{shortId(id)}</code> <CopyButton text={id} T={T} />
      {id.length > 12 ? <code className="ctopo-id-full">{id}</code> : null}
    </span>
  );
}

function Pill({ state }) {
  if (!isStr(state)) return null;
  return <span className={`ctopo-dlg-pill ctopo-dlg-pill-${statusClass(state)}`}>{state}</span>;
}

const pill = (state) => (isStr(state) ? <Pill state={state} /> : null);
const mono = (v) => (isStr(v) || isNum(v) ? <code>{str(v)}</code> : null);

/** Recent container logs: GET /runs/:id/services/:sid/logs?container=<c>&tail=30 (rows of one replica if given). */
function LogBox({ runId, serviceId, container, replica, T }) {
  const [state, setState] = useState({ loading: true, items: [], error: null });
  const [tick, setTick] = useState(0);
  const box = useRef(null);
  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    getJSON(`/runs/${encodeURIComponent(runId)}/services/${encodeURIComponent(serviceId)}/logs`, { container, tail: LOG_TAIL })
      .then((body) => {
        if (!alive) return;
        let items = arr(body?.items);
        if (replica !== null && replica !== undefined) items = items.filter((x) => typeof x?.replica !== 'number' || x.replica === replica);
        setState({ loading: false, items, error: null });
      })
      .catch((err) => {
        if (alive) setState({ loading: false, items: [], error: err?.message || String(err) });
      });
    return () => {
      alive = false;
    };
  }, [runId, serviceId, container, replica, tick]);
  useEffect(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.items]);
  return (
    <div className="ctopo-logs" data-testid="ctopo-logs" data-container={container}>
      <div className="ctopo-logs-bar">
        <button type="button" className="btn btn-sm" data-action="refresh-logs" onClick={() => setTick((n) => n + 1)} disabled={state.loading}>
          {T.refresh}
        </button>
        {state.loading ? <span className="ctopo-logs-state" data-state="loading">{T.logsLoading}</span> : null}
      </div>
      {state.error ? (
        <div className="ctopo-logs-state ctopo-logs-error" data-state="error" role="alert">
          {`${T.logsError}: ${state.error}`}
        </div>
      ) : !state.loading && !state.items.length ? (
        <div className="ctopo-logs-state" data-state="empty">
          {T.logsEmpty}
        </div>
      ) : state.items.length ? (
        <div className="ctopo-logs-box" ref={box} tabIndex={0}>
          {state.items.map((x, i) => (
            <div key={i} className={`ctopo-log-row${x?.stream === 'stderr' ? ' stderr' : ''}`} data-stream={str(x?.stream)}>
              <span className="ctopo-log-ts" title={str(x?.ts)}>
                {str(x?.ts).slice(11, 19)}
              </span>
              {typeof x?.replica === 'number' ? <span className="ctopo-log-rep">#{x.replica}</span> : null}
              <span className="ctopo-log-line">{str(x?.line)}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Parses the io.aircode.sim.protocols label ('[{"name","version"}]') into 'name version, ...'. */
function protocolsLabel(v) {
  if (!isStr(v)) return '';
  try {
    const list = JSON.parse(v);
    if (Array.isArray(list)) return list.map((p) => [str(p?.name), str(p?.version)].filter(Boolean).join(' ')).filter(Boolean).join(', ');
  } catch {
    // raw label text
  }
  return v;
}

/** Versions (S -> T) per protocol of a service, as the dashboard's service cards show them (layout card header). */
function versionsOf(layout, sid) {
  for (const g of arr(layout?.groups)) {
    for (const c of arr(g?.cards)) if (str(c?.serviceId) === sid) return arr(c?.header?.versions);
  }
  return [];
}

/** Title of a lane: its text, the network name and subnet. */
const laneLabel = (title, net) => `${title}${net?.name ? ` · ${net.name}` : ''}${net?.subnet ? ` · ${net.subnet}` : ''}`;

/** Rendered attributes of an arc: its level, height and anchors. */
const arcAttrs = (route) => ({ 'data-level': String(route.level), 'data-apex-y': String(route.apexY), 'data-x1': String(route.x1), 'data-x2': String(route.x2) });

const pct = (errors, count) => `${fmt(count ? (errors / count) * 100 : 0)}%`;

/** Dialog descriptor -> { title, kind, body, serviceId (for the footer buttons) }. */
function dialogContent(sel, ctx) {
  const { T, model, run, layout, rid, lang } = ctx;
  const svc = (id) => model.services.find((s) => s.id === id) || null;
  const label = (id) => (id === 'host' ? T.host : id === 'driver' ? T.driver : `${id} ${T.proxy}`);

  if (sel.type === 'proxy') {
    const s = svc(sel.sid);
    if (!s) return null;
    const doc = s.doc || {};
    const p = doc.proxy || {};
    const inbound = model.edges.filter((e) => e.observed && e.to === s.id);
    const outbound = model.edges.filter((e) => e.observed && e.kind === 'sim' && e.from === s.id);
    const total = (list) => list.reduce((a, e) => a + e.count, 0);
    const hb = [
      ['lastHeartbeatAt', T.fLastHeartbeat, mono(p.lastHeartbeatAt)],
      ['planRevision', T.fPlanRevision, mono(p.planRevision)],
      ['queue', T.fQueue, mono(p.queue)],
      ['dropped', T.fDropped, mono(p.dropped)],
      ['spoolBytes', T.fSpoolBytes, mono(p.spool?.bytes)],
      ['spoolSegments', T.fSpoolSegments, mono(p.spool?.segments)],
      ...Object.entries(p.gauges && typeof p.gauges === 'object' ? p.gauges : {}).map(([k, v]) => [`gauge-${k}`, T.fGauge(k), mono(v)]),
    ];
    return {
      kind: 'proxy',
      serviceId: s.id,
      title: T.proxyTitle(s.id),
      body: (
        <>
          {s.virtual ? <p className="ctopo-dlg-note">{T.virtualNote}</p> : null}
          <Section title={T.secContainer} id="container">
            <Fields
              rows={[
                ['container', T.fContainerName, mono(s.proxy.name)],
                ['containerId', T.fContainerId, isStr(s.proxy.id) ? <IdValue id={s.proxy.id} T={T} /> : null],
                ['proxyImage', T.fProxyImage, mono(run?.proxyImage?.ref ?? (typeof run?.proxyImage === 'string' ? run.proxyImage : ''))],
                ['proxyImageId', T.fImageId, mono(run?.proxyImage?.id)],
                ['state', T.fState, pill(s.proxy.status)],
              ]}
            />
          </Section>
          <Section title={T.secReady} id="ready">
            <Fields
              rows={[
                ['ready', T.fReady, typeof p.ready === 'boolean' ? (p.ready ? T.yes : T.no) : ''],
                ['readyAt', T.fReadyAt, mono(p.readyAt)],
                ['version', T.fVersion, mono(p.version)],
                ['epoch', T.fEpoch, mono(p.epoch)],
              ]}
            />
          </Section>
          {isStr(p.status) || p.health ? (
            <Section title={T.secProbe} id="probe">
              <p className="ctopo-dlg-note">{T.probeNote}</p>
              <Fields
                rows={[
                  ['probeStatus', T.fProbeStatus, pill(str(p.status))],
                  ['health', T.fHealth, mono(p.health?.status)],
                  ['healthDetail', T.fHealthDetail, mono(p.health?.detail)],
                ]}
              />
            </Section>
          ) : null}
          <Section title={T.secNetworks} id="networks">
            <Table
              testId="ctopo-proxy-ips"
              head={[T.fKind, T.fNetName, T.fIp]}
              rows={[
                ['ctl', s.proxy.nets.ctl, s.proxy.ctlIp],
                ['sim', s.proxy.nets.sim, s.proxy.simIp],
                ['svc', s.proxy.nets.svc, s.proxy.svcIp],
              ]
                .filter((r) => r[2])
                .map(([k, n, ip]) => [k, <code>{n || '—'}</code>, <code>{ip}</code>])}
            />
          </Section>
          <Section title={T.secListeners} id="listeners">
            {s.proxy.listenerRows.length ? (
              <Table
                testId="ctopo-listeners"
                head={[T.fDirection, T.fPort, T.fMode, T.fBind]}
                rows={s.proxy.listenerRows.map((l) => [
                  l.direction === 'out' ? T.dirOut : T.dirIn,
                  <code>{`:${l.port}`}</code>,
                  l.mode || '—',
                  l.ips.length ? <code>{l.ips.join(', ')}</code> : '—',
                ])}
              />
            ) : (
              <p className="ctopo-dlg-muted">{T.none}</p>
            )}
          </Section>
          <Section title={T.secCalls} id="calls">
            <Fields
              rows={[
                ['in', T.fIn, String(total(inbound))],
                ['out', T.fOut, String(total(outbound))],
              ]}
            />
            {inbound.length || outbound.length ? (
              <Table
                testId="ctopo-proxy-calls"
                head={[T.fDirection, T.fPeer, T.fCalls, T.fErrors]}
                rows={[
                  ...inbound.map((e) => [T.dirIn, label(e.from), String(e.count), `${e.errors} (${pct(e.errors, e.count)})`]),
                  ...outbound.map((e) => [T.dirOut, label(e.to), String(e.count), `${e.errors} (${pct(e.errors, e.count)})`]),
                ]}
              />
            ) : (
              <p className="ctopo-dlg-muted">{T.noCalls}</p>
            )}
          </Section>
          {hb.some((r) => r[2]) ? (
            <Section title={T.secHeartbeat} id="heartbeat">
              <Fields rows={hb} />
            </Section>
          ) : null}
          <Section title={T.secProxyLogs} id="logs">
            <LogBox runId={rid} serviceId={s.id} container="proxy" replica={null} T={T} />
          </Section>
        </>
      ),
    };
  }

  if (sel.type === 'target') {
    const s = svc(sel.sid);
    const tg = s?.targets[sel.replica];
    if (!s || !tg) return null;
    const doc = s.doc || {};
    const labels = doc.image?.labels && typeof doc.image.labels === 'object' ? doc.image.labels : {};
    const versions = versionsOf(layout, s.id);
    const serves = arr(doc.serves);
    const vOf = (r, i) => {
      const v = versions.find((x) => str(x?.protocol) === str(r?.protocol) || str(x?.protocol) === str(r?.name)) || (serves.length === versions.length ? versions[i] : null);
      const sup = str(r?.supportedVersion) || str(v?.supported);
      const tgt = str(r?.targetVersion) || str(v?.target);
      return sup || tgt ? `${sup || '—'} → ${tgt || '—'}` : '—';
    };
    const exposes = model.expose.filter((e) => e.serviceId === s.id);
    return {
      kind: 'target',
      serviceId: s.id,
      title: T.targetTitle(s.id, tg.replicated ? tg.replica : null),
      body: (
        <>
          <Section title={T.secContainer} id="container">
            <Fields
              rows={[
                ['container', T.fContainerName, mono(tg.name)],
                ['containerId', T.fContainerId, isStr(tg.id) ? <IdValue id={tg.id} T={T} /> : null],
                ['state', T.fState, pill(tg.state)],
                ['restarts', T.fRestarts, String(tg.restarts)],
              ]}
            />
          </Section>
          <Section title={T.secImage} id="image">
            <Fields
              rows={[
                ['image', T.fImage, mono(tg.image)],
                ['imageId', T.fImageId, mono(doc.image?.id ?? doc.metadata?.imageId)],
                ['platform', T.fPlatform, mono(doc.image?.platform ?? doc.metadata?.platform)],
              ]}
            />
          </Section>
          <Section title={T.secNetwork} id="network">
            <Fields
              rows={[
                ['ip', T.fIp, mono(tg.ip)],
                ['network', T.fNetName, mono(s.svcNet?.name)],
                ['subnet', T.fSubnet, mono(s.svcNet?.subnet)],
              ]}
            />
          </Section>
          {Object.keys(labels).some((k) => k.startsWith('io.aircode.sim.')) ? (
            <Section title={T.secLabels} id="labels">
              <Fields
                rows={[
                  ['serverName', T.fServerName, mono(labels['io.aircode.sim.server.name'])],
                  ['serverVersion', T.fServerVersion, mono(labels['io.aircode.sim.server.version'])],
                  ['serverProtocols', T.fServerProtocols, protocolsLabel(labels['io.aircode.sim.protocols'])],
                ]}
              />
            </Section>
          ) : null}
          {exposes.length ? (
            <Section title={T.secExpose} id="expose">
              <ul className="ctopo-dlg-list">
                {exposes.map((e, i) => (
                  <li key={i}>
                    <a href={str(e.url)} target="_blank" rel="noopener noreferrer">
                      {str(e.url)}
                    </a>{' '}
                    <span className="ctopo-dlg-muted">{`→ :${str(e.port)}`}</span>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
          {serves.length ? (
            <Section title={T.secProtocols} id="protocols">
              <Table
                testId="ctopo-protocols"
                head={[T.fProtocol, T.fType, T.fPort, T.fVersions]}
                rows={serves.map((r, i) => [str(r?.name) || str(r?.protocol) || '—', str(r?.type) || '—', isNum(r?.port) ? <code>{`:${r.port}`}</code> : '—', <code>{vOf(r, i)}</code>])}
              />
            </Section>
          ) : null}
          <Section title={T.secTargetLogs} id="logs">
            <LogBox runId={rid} serviceId={s.id} container="target" replica={tg.replicated ? tg.replica : null} T={T} />
          </Section>
        </>
      ),
    };
  }

  if (sel.type === 'driver') {
    const d = model.driver;
    if (!d) return null;
    const p = d.doc?.proxy || {};
    const calls = model.edges.filter((e) => e.observed && e.kind === 'driver');
    return {
      kind: 'driver',
      serviceId: null,
      title: T.driverTitle,
      body: (
        <>
          <p className="ctopo-dlg-note">{T.driverAbout}</p>
          <Section title={T.secContainer} id="container">
            <Fields
              rows={[
                ['container', T.fContainerName, mono(d.name)],
                ['containerId', T.fContainerId, isStr(d.id) ? <IdValue id={d.id} T={T} /> : null],
                ['state', T.fState, pill(d.status)],
                ['readyAt', T.fReadyAt, mono(p.readyAt)],
                ['version', T.fVersion, mono(p.version)],
              ]}
            />
          </Section>
          <Section title={T.secNetworks} id="networks">
            <Table
              testId="ctopo-driver-ips"
              head={[T.fKind, T.fNetName, T.fIp]}
              rows={[
                ['ctl', d.ctlNet, d.ctlIp],
                ['sim', d.simNet, d.simIp],
              ]
                .filter((r) => r[2])
                .map(([k, n, ip]) => [k, <code>{n || '—'}</code>, <code>{ip}</code>])}
            />
          </Section>
          <Section title={T.secCalls} id="calls">
            {calls.length ? (
              <Table head={[T.fPeer, T.fCalls, T.fErrors]} rows={calls.map((e) => [label(e.to), String(e.count), `${e.errors} (${pct(e.errors, e.count)})`])} />
            ) : (
              <p className="ctopo-dlg-muted">{T.noCalls}</p>
            )}
          </Section>
        </>
      ),
    };
  }

  if (sel.type === 'host') {
    return {
      kind: 'host',
      serviceId: model.expose.length === 1 ? model.expose[0].serviceId : null,
      title: T.hostTitle,
      body: (
        <>
          <p className="ctopo-dlg-note">{T.hostAbout}</p>
          <Section title={T.secExpose} id="expose">
            {model.expose.length ? (
              <Table
                testId="ctopo-host-expose"
                head={[T.fService, T.fUrl, T.fRoute]}
                rows={model.expose.map((e) => {
                  const s = svc(e.serviceId);
                  const tgIps = (s?.targets || []).map((t) => t.ip).filter(Boolean);
                  const route = [
                    `${T.host} :${str(e.hostPort) || '?'}`,
                    `${e.serviceId} ${T.proxy} ${s?.proxy.ctlIp || '?'}:${str(e.port)}`,
                    s?.virtual ? 'simulate' : `Target ${tgIps.join(' / ') || '?'}:${str(e.port)}`,
                  ].join(' → ');
                  return [
                    e.serviceId,
                    <a href={str(e.url)} target="_blank" rel="noopener noreferrer" data-expose={e.serviceId}>
                      {str(e.url)}
                    </a>,
                    <code>{route}</code>,
                  ];
                })}
              />
            ) : (
              <p className="ctopo-dlg-muted">{T.noExpose}</p>
            )}
          </Section>
        </>
      ),
    };
  }

  if (sel.type === 'ps') {
    const net = model.ctlNet;
    const rows = [
      ...model.services.map((s) => ({ id: s.id, name: s.proxy.name, ip: s.proxy.ctlIp, p: s.doc?.proxy || {} })),
      ...(model.driver ? [{ id: 'driver', name: model.driver.name, ip: model.driver.ctlIp, p: model.driver.doc?.proxy || {} }] : []),
    ];
    return {
      kind: 'ps',
      serviceId: null,
      title: T.psTitle,
      body: (
        <>
          <p className="ctopo-dlg-note">{T.psAbout}</p>
          <Section title={T.secNetwork} id="network">
            <Fields
              rows={[
                ['ingest', T.psIngest, mono(':4310')],
                ['control', T.psControl, T.psControlText],
                ['network', T.fNetName, mono(net?.name)],
                ['subnet', T.fSubnet, mono(net?.subnet)],
                ['gateway', T.fGateway, mono(net?.gateway ?? run?.topology?.ctlGateway)],
              ]}
            />
          </Section>
          <Section title={T.secProxies} id="proxies">
            {rows.length ? (
              <Table
                testId="ctopo-ps-proxies"
                head={[T.fService, T.fContainerName, `ctl ${T.fIp}`, T.fReady, T.fLastHeartbeat]}
                rows={rows.map((r) => [
                  r.id,
                  <code>{stripRun(r.name, model.runId) || '—'}</code>,
                  <code>{r.ip || '—'}</code>,
                  typeof r.p.ready === 'boolean' ? <Pill state={r.p.ready ? 'ready' : 'starting'} /> : '—',
                  r.p.lastHeartbeatAt ? <code>{str(r.p.lastHeartbeatAt)}</code> : '—',
                ])}
              />
            ) : (
              <p className="ctopo-dlg-muted">{T.noProxies}</p>
            )}
          </Section>
        </>
      ),
    };
  }

  if (sel.type === 'net') {
    const kindText = { ctl: T.kindCtl, sim: T.kindSim, svc: T.kindSvc }[sel.kind];
    let netList;
    if (sel.kind === 'ctl' || sel.kind === 'sim') {
      const n = sel.kind === 'ctl' ? model.ctlNet : model.simNet;
      const members = [
        ...(model.driver ? [[T.roleDriver, model.driver.name, sel.kind === 'ctl' ? model.driver.ctlIp : model.driver.simIp]] : []),
        ...model.services.map((s) => [`${T.roleProxy} (${s.id})`, s.proxy.name, sel.kind === 'ctl' ? s.proxy.ctlIp : s.proxy.simIp]),
      ];
      netList = [{ key: sel.kind, name: str(n?.name), subnet: str(n?.subnet), gateway: str(n?.gateway), members }];
    } else {
      const list = sel.sid ? model.services.filter((s) => s.id === sel.sid) : model.services.filter((s) => s.svcNet);
      netList = list.map((s) => {
        const full = model.svcNets.get(s.id);
        return {
          key: s.id,
          name: str(s.svcNet?.name),
          subnet: str(s.svcNet?.subnet),
          gateway: str(full?.gateway ?? s.svcNet?.gateway),
          members: [
            [`${T.roleProxy} (${s.id})`, s.proxy.name, s.proxy.svcIp],
            ...s.targets.map((t) => [`${T.roleTarget}${t.replicated ? ` #${t.replica}` : ''} (${s.id})`, t.name, t.ip]),
          ],
        };
      });
    }
    const single = netList.length === 1 ? netList[0] : null;
    return {
      kind: 'network',
      serviceId: sel.kind === 'svc' && sel.sid ? sel.sid : null,
      title: single && single.name ? T.netTitle(single.name) : sel.kind === 'svc' ? T.svcNetsTitle : T.netTitle(sel.kind),
      body: (
        <>
          <p className="ctopo-dlg-note">{kindText}</p>
          {netList.map((n) => (
            <Section key={n.key} title={n.name || sel.kind} id={`net-${n.key}`}>
              <Fields
                rows={[
                  ['kind', T.fKind, mono(sel.kind)],
                  ['network', T.fNetName, mono(n.name)],
                  ['subnet', T.fSubnet, mono(n.subnet)],
                  ['gateway', T.fGateway, mono(n.gateway)],
                ]}
              />
              <Table
                testId="ctopo-net-members"
                head={[T.fRole, T.fContainerName, T.fIp]}
                rows={n.members.filter((m) => m[2] || m[1]).map(([role, name, ip]) => [role, <code>{name || '—'}</code>, <code>{ip || '—'}</code>])}
              />
            </Section>
          ))}
        </>
      ),
    };
  }

  if (sel.type === 'edge') {
    let e;
    let from;
    let to;
    let serviceId;
    let net;
    let proto;
    if (sel.kind === 'egress' || sel.kind === 'ingress') {
      const s = svc(sel.sid);
      const agg = sel.kind === 'egress' ? model.segOutKinds.get(sel.sid)?.get(sel.proto) : model.segIn.get(sel.sid);
      if (!s || !agg) return null;
      proto = {
        kind: sel.kind === 'egress' ? sel.proto : kindOfService(run, s.id, layout),
        list: (sel.kind === 'egress' ? agg.callees : [s.id]).flatMap((id) => protocolsOfService(run, id, layout)),
      };
      e = { ...agg, observed: true };
      const tg = s.targets[sel.replica ?? 0];
      const tName = tg?.replicated ? `${s.id} Target #${tg.replica}` : `${s.id} Target`;
      from = sel.kind === 'egress' ? tName : `${s.id} ${T.proxy}`;
      to = sel.kind === 'egress' ? `${s.id} ${T.proxy}` : tName;
      serviceId = s.id;
      net = s.svcNet?.name;
    } else {
      e = model.edges.find((x) => x.key === sel.key);
      if (!e) return null;
      from = label(e.from);
      to = label(e.to);
      serviceId = e.to;
      net = e.kind === 'host' ? model.ctlNet?.name : model.simNet?.name;
      proto = { kind: e.proto, list: protocolsOfService(run, e.to, layout) };
    }
    const urls = sel.kind === 'host' ? model.expose.filter((x) => x.serviceId === e.to) : [];
    return {
      kind: 'edge',
      serviceId,
      title: T.edgeTitle(from, to),
      body: (
        <>
          <Section title={T.secEdge} id="edge">
            <Fields
              rows={[
                ['fromTo', T.fFromTo, `${from} → ${to}`],
                ['path', T.fPath, T.edgeKind[sel.kind]],
                ['protocol', T.fProtocol, protocolText(proto.list, proto.kind, lang)],
                ['network', T.fNetName, mono(net)],
                ['observed', T.fObserved, <span className={`ctopo-dlg-obs ${e.observed ? 'yes' : 'no'}`}>{e.observed ? T.observedYes : T.observedNo}</span>],
                ['calls', T.fCalls, e.observed ? String(e.count) : '0'],
                ['errors', T.fErrors, e.observed ? `${e.errors} (${pct(e.errors, e.count)})` : ''],
                ['p50', T.fP50, e.observed && p50Of(e) !== null ? fmtMs(p50Of(e)) : ''],
                ['p95', T.fP95, e.observed && e.p95 !== null ? fmtMs(e.p95) : ''],
                [
                  'urls',
                  T.fUrl,
                  urls.length ? (
                    <span>
                      {urls.map((u, i) => (
                        <a key={i} href={str(u.url)} target="_blank" rel="noopener noreferrer">
                          {str(u.url)}
                        </a>
                      ))}
                    </span>
                  ) : (
                    ''
                  ),
                ],
              ]}
            />
            {e.observed && (p50Of(e) !== null || e.p95 !== null) ? <p className="ctopo-dlg-muted">{T.latNote}</p> : null}
          </Section>
        </>
      ),
    };
  }
  return null;
}

/**
 * Embedded page of the dialog's view stack: the real ServicePage / LogsPage (no URL hash reads or writes). A click on
 * an in-app link (`#/...`) inside it closes the dialog first and then navigates, so no dialog is left over a new page.
 */
function EmbeddedView({ view, runId, me, onNavigate, onPush }) {
  const onClickCapture = (ev) => {
    // Modified clicks (new tab / window) keep the browser default and the dialog.
    if (ev.defaultPrevented || ev.button > 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const a = ev.target?.closest?.('a[href]');
    if (!a || a.hasAttribute('download') || (a.target && a.target !== '_self')) return;
    const href = a.getAttribute('href') || '';
    if (!href.startsWith('#')) return;
    ev.preventDefault();
    onNavigate(href);
  };
  return (
    <div className="ctopo-embed" data-testid="ctopo-embed" data-view={view.type} data-service={view.sid} onClickCapture={onClickCapture}>
      {view.type === 'service' ? (
        <ServicePage runId={runId} serviceId={view.sid} me={me ?? undefined} embedded onOpenLogs={() => onPush({ type: 'logs', sid: view.sid })} />
      ) : (
        <LogsPage runId={runId} embedded initialFilters={{ service: view.sid }} />
      )}
    </div>
  );
}

/** `me` for the embedded service page: the given prop, else GET /me once (like App.jsx) when first needed. */
function useMeFallback(given, needed) {
  const [fetched, setFetched] = useState(undefined);
  const want = given === undefined && needed && fetched === undefined;
  useEffect(() => {
    if (!want) return undefined;
    let alive = true;
    getJSON('/me')
      .then((m) => alive && setFetched(m?.user ?? null))
      .catch(() => alive && setFetched(null));
    return () => {
      alive = false;
    };
  }, [want]);
  return given !== undefined ? given : fetched;
}

/**
 * @param {{ runId: string, run: object, peers: object[]|object, layout?: object, statusOverrides?: Record<string,string>,
 *   me?: object|null }} props `me` = the signed-in user (App's me.user) for the embedded service page; fetched when absent.
 */
export function ContainerTopology({ runId, run, peers, layout, statusOverrides, me }) {
  const lang = getLanguage();
  const T = L[lang] || L.ko;
  const [showCtl, setShowCtl] = useState(false);
  const [focusKind, setFocusKind] = useState(null);
  const [sel, setSel] = useState(null);
  // View stack of the open dialog: [] = the element details, else [{ type: 'service'|'logs', sid }, ...].
  const [stack, setStack] = useState([]);
  const opener = useRef(null);
  const user = useMeFallback(me, stack.some((v) => v.type === 'service'));
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const marker = `ctopo-arrow-${uid}`;
  const model = useMemo(() => buildContainerModel(run, peers, layout, statusOverrides || {}), [run, peers, layout, statusOverrides]);
  const simTitle = model ? laneLabel(T.laneSim, model.simNet) : '';
  const geo = useMemo(() => (model ? computeGeometry(model, MARGIN + labelWidth(simTitle) + 8) : null), [model, simTitle]);
  const legend = useMemo(() => protocolLegend(run, layout, lang), [run, layout, lang]);

  const open = useCallback((desc, el) => {
    opener.current = el || null;
    setStack([]);
    setSel(desc);
  }, []);
  const close = useCallback(() => {
    setSel(null);
    setStack([]);
    const el = opener.current;
    opener.current = null;
    if (el && el.isConnected && typeof el.focus === 'function') el.focus();
  }, []);

  if (!model || !geo) {
    return (
      <div className="ctopo ctopo-empty" data-testid="container-topology">
        {T.empty}
      </div>
    );
  }
  const rid = runId || model.runId;
  /** Button props of a clickable SVG element: click / Enter / Space opens the dialog for `desc`. */
  const act = (desc, ariaLabel) => ({
    role: 'button',
    tabIndex: 0,
    'aria-label': ariaLabel,
    'aria-haspopup': 'dialog',
    onClick: (ev) => open(desc, ev.currentTarget),
    onKeyDown: (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        open(desc, ev.currentTarget);
      }
    },
  });
  const { cols, cardTop, cardBottom } = geo;
  const textOf = (ids, kind) => protocolText(ids.flatMap((id) => protocolsOfService(run, id, layout)), kind, lang);
  const tipOf = (e, a, b, proto) =>
    e.observed
      ? `${a} → ${b} · ${proto} · ${T.calls} ${e.count}, ${T.errors} ${e.errors} (${fmt(e.count ? (e.errors / e.count) * 100 : 0)}%)`
      : `${a} → ${b} · ${proto} · ${T.expected}`;

  /** Pills of all edges, drawn again at the end of the SVG: above every line (SVG paints in document order). */
  const topPills = [];
  const drawEdge = ({ edge, proto, d, label, kind, extra, tip, desc, reactKey }) => {
    const action = act(desc, tip);
    const pillId = edge.observed && label ? `${marker}-pill-${topPills.length}` : undefined;
    if (pillId) {
      topPills.push(
        <use
          key={pillId}
          href={`#${pillId}`}
          className={`ctopo-pill-top${focusKind && focusKind !== proto ? ' proto-dim' : ''}`}
          aria-hidden="true"
          onClick={action.onClick}
        >
          <title>{tip}</title>
        </use>,
      );
    }
    return (
      <Edge key={reactKey} edge={edge} proto={proto} d={d} label={label} marker={marker} kind={kind} extra={extra} tip={tip} act={action} pillId={pillId} focusKind={focusKind} />
    );
  };

  const simEdges = model.edges.filter((e) => e.kind === 'sim');
  const exposeOf = new Map();
  for (const e of model.expose) {
    if (!exposeOf.has(e.serviceId)) exposeOf.set(e.serviceId, []);
    exposeOf.get(e.serviceId).push(e);
  }

  const content = sel ? dialogContent(sel, { T, model, run, layout, rid, lang }) : null;
  const push = (v) => setStack((s) => [...s, v]);
  const back = () => setStack((s) => s.slice(0, -1));
  /** Leaves the dashboard for an in-app link of an embedded page: the dialog closes first. */
  const navigate = (hash) => {
    setSel(null);
    setStack([]);
    opener.current = null;
    globalThis.location.hash = hash;
  };
  const top = stack.length ? stack[stack.length - 1] : null;

  return (
    <figure className="ctopo" data-testid="container-topology" aria-label={T.title} style={{ minWidth: 0, maxWidth: '100%' }}>
      <div className="ctopo-head">
        <p className="ctopo-explain">
          {T.explain} <span className="ctopo-hint">{T.clickHint}</span>
        </p>
        <label className="ctopo-ctl-toggle">
          <input type="checkbox" data-testid="ctopo-ctl-toggle" checked={showCtl} onChange={(e) => setShowCtl(e.target.checked)} />
          <span>{T.showCtl}</span>
        </label>
      </div>
      <div className="ctopo-legend">
        <ProtoLegend entries={legend} focus={focusKind} onFocus={setFocusKind} T={T} />
        <span className="lg lg-observed">{T.legendObserved}</span>
        <span className="lg lg-expected">{T.legendExpected}</span>
        <span className="lg lg-ctl">{T.legendCtl}</span>
        <span className="lg-chip lg-chip-sim">{T.legendSim}</span>
        <span className="lg-chip lg-chip-svc">{T.legendSvc}</span>
        <span className="lg-chip lg-chip-pod">{T.legendPod}</span>
      </div>
      <div className="ctopo-scroll" data-testid="ctopo-scroll" style={{ overflowX: 'auto', overflowY: 'hidden', maxWidth: '100%' }}>
        {/* No viewBox: user units are pixels (text never shrinks); the lanes stretch to the box width. */}
        <svg className="ctopo-svg" height={geo.height} style={{ width: '100%', minWidth: geo.width }} data-width={geo.width} role="group">
          <defs>
            {KIND_IDS.map((k) => (
              <marker key={k} id={`${marker}-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className={`proto-arrow proto-${k}`} />
              </marker>
            ))}
          </defs>

          {/* Lanes (the titles open the network dialog) */}
          <g className="ctopo-lane ctopo-lane-ctl" data-lane="ctl">
            <rect x={0} y={geo.lane1.top} width="100%" height={geo.lane1.height} />
            <LaneLabel lane="ctl" x={MARGIN} y={geo.lane1.top + 18} text={laneLabel(T.laneCtl, model.ctlNet)} act={act({ type: 'net', kind: 'ctl' }, laneLabel(T.laneCtl, model.ctlNet))} />
          </g>
          <g className="ctopo-lane ctopo-lane-sim" data-lane="sim">
            <rect x={0} y={geo.lane2.top} width="100%" height={geo.lane2.height} />
            <LaneLabel lane="sim" x={MARGIN} y={geo.lane2.top + 18} text={simTitle} act={act({ type: 'net', kind: 'sim' }, simTitle)} />
          </g>
          <g className="ctopo-lane ctopo-lane-svc" data-lane="svc">
            <rect x={0} y={geo.lane3.top} width="100%" height={geo.lane3.height} />
            <LaneLabel lane="svc" x={MARGIN} y={geo.lane3.top + 18} text={T.laneSvc} act={act({ type: 'net', kind: 'svc' }, T.laneSvc)} />
          </g>

          {/* One box per service: its proxy and Target(s) belong together (drawn under cards and lines). */}
          {model.services.map((s) => {
            const pod = cols.get(s.id).pod;
            return (
              <g key={`pod-${s.id}`} className={`ctopo-pod ctopo-pod-${podTintOf(model.services, s.id)}`} data-testid="ctopo-pod" data-service={s.id} aria-hidden="true">
                <rect x={pod.x} y={pod.y} width={pod.w} height={pod.h} rx={10} />
                <text x={pod.x + pod.w / 2} y={pod.y + pod.h - 7} textAnchor="middle">
                  {(s.virtual ? T.podLabelVirtual : T.podLabel).replace('{id}', s.id)}
                </text>
              </g>
            );
          })}

          {/* Control connections (ctl network): every proxy and the driver to the Protocol Server. */}
          {showCtl
            ? [...(model.driver ? [{ id: 'driver', x: geo.driver.x + CARD_W - 20, ip: model.driver.ctlIp }] : []),
              ...model.services.map((s) => ({ id: s.id, x: cols.get(s.id).x + CARD_W - 20, ip: s.proxy.ctlIp }))].map((c) => {
                const px = geo.ps.x + geo.ps.w / 2;
                const py = geo.ps.y + geo.ps.h;
                return (
                  <path
                    key={`ctl-${c.id}`}
                    className="ctopo-ctl"
                    data-kind="ctl"
                    data-service={c.id}
                    d={`M${c.x},${cardTop} C${c.x},${cardTop - 40} ${px},${py + 40} ${px},${py}`}
                    fill="none"
                    strokeDasharray="3 4"
                  >
                    <title>{`${c.id} ⇄ ${T.ps} (ctl ${c.ip})`}</title>
                  </path>
                );
              })
            : null}

          {/* Host and Protocol Server */}
          <g className="ctopo-box ctopo-host ctopo-click" data-testid="ctopo-host" transform={`translate(${geo.host.x},${geo.host.y})`} {...act({ type: 'host' }, T.host)}>
            <rect width={geo.host.w} height={geo.host.h} rx={6} />
            <text x={10} y={18} className="ctopo-title">
              {T.host}
            </text>
            {model.expose.length ? (
              model.expose.map((e, i) => (
                <text key={`${e.serviceId}:${e.port}:${i}`} x={10} y={36 + 16 * i} className="ctopo-mono" data-expose={e.serviceId}>
                  {fit(`${e.serviceId} → ${str(e.url)}`, charsFor(geo.host.w - 20))}
                  <title>{`${e.serviceId}:${str(e.port)} → ${str(e.url)}`}</title>
                </text>
              ))
            ) : (
              <text x={10} y={36} className="ctopo-muted">
                {T.noExpose}
              </text>
            )}
          </g>
          <g className="ctopo-box ctopo-ps ctopo-click" data-testid="ctopo-ps" transform={`translate(${geo.ps.x},${geo.ps.y})`} {...act({ type: 'ps' }, T.ps)}>
            <rect width={geo.ps.w} height={geo.ps.h} rx={6} />
            <text x={10} y={20} className="ctopo-title">
              {T.ps}
            </text>
            <text x={10} y={38} className="ctopo-muted">
              {T.psSub}
            </text>
          </g>

          {/* svc networks */}
          {model.services.map((s) => {
            const c = cols.get(s.id);
            if (s.virtual) {
              return (
                <g
                  key={`svc-${s.id}`}
                  className="ctopo-virtual ctopo-click"
                  data-service={s.id}
                  transform={`translate(${c.box.x},${c.box.y})`}
                  {...act({ type: 'proxy', sid: s.id }, T.proxyTitle(s.id))}
                >
                  <rect width={c.box.w} height={c.box.h} rx={6} strokeDasharray="5 4" />
                  <text x={10} y={24} className="ctopo-muted">
                    {T.virtualA}
                  </text>
                  <text x={10} y={42} className="ctopo-muted">
                    {T.virtualB}
                  </text>
                </g>
              );
            }
            return (
              <g
                key={`svc-${s.id}`}
                className="ctopo-svcnet ctopo-click"
                data-service={s.id}
                data-network={s.svcNet?.name || ''}
                transform={`translate(${c.box.x},${c.box.y})`}
                {...act({ type: 'net', kind: 'svc', sid: s.id }, s.svcNet?.name || T.noSvcNet)}
              >
                <title>{`${s.svcNet?.name || T.noSvcNet}${s.svcNet?.subnet ? ` · ${s.svcNet.subnet}` : ''}${s.proxy.svcIp ? ` · proxy ${s.proxy.svcIp}` : ''}`}</title>
                <rect width={c.box.w} height={c.box.h} rx={8} />
                <text x={8} y={15} className="ctopo-mono ctopo-svcnet-name">
                  {fit(stripRun(s.svcNet?.name, model.runId) || T.noSvcNet, charsFor(CARD_W - 56))}
                </text>
                <text x={8} y={30} className="ctopo-mono ctopo-muted">
                  {fit(s.svcNet?.subnet || '', charsFor(CARD_W - 56))}
                </text>
              </g>
            );
          })}

          {/* Driver card */}
          {model.driver ? (
            <g
              className={`ctopo-card ctopo-driver ctopo-click ctopo-st-${statusClass(model.driver.status)}`}
              data-testid="ctopo-driver"
              data-container={model.driver.name}
              transform={`translate(${geo.driver.x},${geo.driver.y})`}
              {...act({ type: 'driver' }, T.driverTitle)}
            >
              <title>{`${model.driver.name}\n${T.id} ${shortId(model.driver.id)}`}</title>
              <rect width={CARD_W} height={PROXY_H} rx={6} />
              <circle className="ctopo-dot" cx={12} cy={14} r={4.5} />
              <text x={22} y={18} className="ctopo-title">
                {T.driver}
              </text>
              <text x={10} y={35} className="ctopo-mono">{`sim ${model.driver.simIp}`}</text>
              <text x={10} y={50} className="ctopo-mono ctopo-muted">{`ctl ${model.driver.ctlIp}`}</text>
              <text x={10} y={70} className="ctopo-muted">
                {fit(T.driverSub, 24)}
              </text>
            </g>
          ) : null}

          {/* Proxy cards */}
          {model.services.map((s) => {
            const c = cols.get(s.id);
            const lis = listenerText(s.proxy.listeners, Infinity);
            return (
              <g
                key={`proxy-${s.id}`}
                className={`ctopo-card ctopo-proxy ctopo-click ctopo-st-${statusClass(s.proxy.status)}${s.virtual ? ' virtual' : ''}`}
                data-service={s.id}
                data-container={s.proxy.name}
                transform={`translate(${c.card.x},${c.card.y})`}
                {...act({ type: 'proxy', sid: s.id }, T.proxyTitle(s.id))}
              >
                <title>{`${s.proxy.name}\n${T.id} ${shortId(s.proxy.id)}\nsim ${s.proxy.simIp} · ctl ${s.proxy.ctlIp}${s.proxy.svcIp ? ` · svc ${s.proxy.svcIp}` : ''}\n${lis}`}</title>
                <rect width={CARD_W} height={PROXY_H} rx={6} />
                <circle className="ctopo-dot" cx={12} cy={14} r={4.5} />
                <text x={22} y={18} className="ctopo-title">
                  {fit(`${s.id} ${T.proxy}`, 22)}
                </text>
                <text x={10} y={35} className="ctopo-mono">{`sim ${s.proxy.simIp}`}</text>
                <text x={10} y={50} className="ctopo-mono ctopo-muted">{`ctl ${s.proxy.ctlIp}`}</text>
                {s.proxy.svcIp ? <text x={10} y={65} className="ctopo-mono ctopo-muted">{`svc ${s.proxy.svcIp}`}</text> : null}
                <text x={10} y={82} className="ctopo-mono ctopo-listeners">
                  {listenerText(s.proxy.listeners, charsFor(CARD_W - 20))}
                </text>
              </g>
            );
          })}

          {/* Target cards */}
          {model.services.flatMap((s) => {
            const c = cols.get(s.id);
            return s.targets.map((tg, i) => {
              const box = c.targets[i];
              const st = statusClass(tg.state);
              const label = `${tg.replicated ? `#${tg.replica} ` : ''}${stripRun(tg.name, model.runId) || s.id}`;
              const pillW = Math.max(40, str(tg.state).length * 6.6 + 14);
              return (
                <g
                  key={`target-${s.id}-${i}`}
                  className={`ctopo-card ctopo-target ctopo-click ctopo-st-${st}`}
                  data-service={s.id}
                  data-replica={String(tg.replica)}
                  data-container={tg.name}
                  transform={`translate(${box.x},${box.y})`}
                  {...act({ type: 'target', sid: s.id, replica: tg.replica }, T.targetTitle(s.id, tg.replicated ? tg.replica : null))}
                >
                  <title>{`${tg.name}\n${T.id} ${shortId(tg.id)}\n${tg.image}\nIP ${tg.ip}`}</title>
                  <rect width={box.w} height={box.h} rx={6} />
                  <text x={8} y={16} className="ctopo-mono ctopo-target-name">
                    {fit(label, charsFor(box.w - 16))}
                  </text>
                  <text x={8} y={31} className="ctopo-mono ctopo-muted">
                    {fit(tg.image, charsFor(box.w - 16))}
                  </text>
                  <text x={8} y={46} className="ctopo-mono">{`IP ${tg.ip}`}</text>
                  <g className={`ctopo-pill ctopo-pill-${st}`} transform="translate(8,53)">
                    <rect width={pillW} height={16} rx={8} />
                    <text x={pillW / 2} y={12} textAnchor="middle">
                      {tg.state}
                    </text>
                  </g>
                  <text x={pillW + 14} y={65} className="ctopo-muted">{`${T.restarts} ${tg.restarts}`}</text>
                </g>
              );
            });
          })}

          {/* Expected service-to-service edges first (under the observed ones). */}
          {[...simEdges].sort((a, b) => Number(a.observed) - Number(b.observed)).map((e) => {
            const route = geo.routes.get(e.key);
            const tip = tipOf(e, `${e.from} ${T.proxy}`, `${e.to} ${T.proxy}`, textOf([e.to], e.proto));
            return drawEdge({
              edge: e,
              reactKey: e.key,
              proto: e.proto,
              d: route.d,
              label: route.label,
              kind: 'sim',
              extra: arcAttrs(route),
              tip,
              desc: { type: 'edge', kind: 'sim', key: e.key },
            });
          })}

          {/* Driver -> callee proxies */}
          {model.driver
            ? model.edges.filter((e) => e.kind === 'driver').map((e) => {
                const route = geo.routes.get(e.key);
                const tip = tipOf(e, T.driver, `${e.to} ${T.proxy}`, textOf([e.to], e.proto));
                return drawEdge({
                  edge: e,
                  reactKey: e.key,
                  proto: e.proto,
                  d: route.d,
                  label: route.label,
                  kind: 'driver',
                  extra: arcAttrs(route),
                  tip,
                  desc: { type: 'edge', kind: 'driver', key: e.key },
                });
              })
            : null}

          {/* Host -> exposed proxies */}
          {model.edges.filter((e) => e.kind === 'host').map((e) => {
            const route = geo.routes.get(e.key);
            const urls = (exposeOf.get(e.to) || []).map((x) => str(x.url)).join(', ');
            const tip = `${tipOf(e, T.host, `${e.to} ${T.proxy}`, textOf([e.to], e.proto))}${urls ? ` · ${urls}` : ''}`;
            return drawEdge({
              edge: e,
              reactKey: e.key,
              proto: e.proto,
              d: route.d,
              label: route.label,
              kind: 'host',
              tip,
              desc: { type: 'edge', kind: 'host', key: e.key },
            });
          })}

          {/* Chain segments inside the svc networks: A Target -> A proxy (egress, one line per callee protocol kind),
              B proxy -> B Target(s) (ingress). */}
          {model.services.flatMap((s) => {
            const ch = geo.chains.get(s.id);
            if (!ch) return [];
            const c = cols.get(s.id);
            const out = [];
            for (const g of ch.egress) {
              const e = { from: s.id, to: s.id, count: g.agg.count, errors: g.agg.errors, observed: true };
              const tip = `${T.egress}: ${tipOf(e, s.id, `${s.id} ${T.proxy}`, textOf(g.agg.callees, g.kind))}`;
              out.push(
                drawEdge({
                  edge: e,
                  reactKey: `egress-${s.id}-${g.kind}`,
                  proto: g.kind,
                  d: g.d,
                  label: g.label,
                  kind: 'egress',
                  extra: { 'data-service': s.id },
                  tip,
                  desc: { type: 'edge', kind: 'egress', sid: s.id, proto: g.kind },
                }),
              );
            }
            if (ch.ingress) {
              const { gx, kind, agg, label } = ch.ingress;
              s.targets.forEach((tg, i) => {
                const tb = c.targets[i];
                const e = { from: s.id, to: s.id, count: agg.count, errors: agg.errors, observed: true };
                const tip = `${T.ingress}: ${tipOf(e, `${s.id} ${T.proxy}`, tg.replicated ? `${s.id} #${tg.replica}` : s.id, textOf([s.id], kind))}`;
                out.push(
                  drawEdge({
                    edge: e,
                    reactKey: `ingress-${s.id}-${i}`,
                    proto: kind,
                    d: `M${gx},${cardBottom} L${gx},${tb.y + tb.h / 2} L${tb.x + tb.w + 1},${tb.y + tb.h / 2}`,
                    label: i === 0 ? label : null,
                    kind: 'ingress',
                    extra: { 'data-service': s.id, 'data-replica': String(tg.replica) },
                    tip,
                    desc: { type: 'edge', kind: 'ingress', sid: s.id, replica: tg.replica },
                  }),
                );
              });
            }
            return out;
          })}

          {/* Pill layer: above every line. */}
          {topPills}
        </svg>
      </div>
      {content ? (
        <Dialog
          key={JSON.stringify(sel)}
          T={T}
          kind={content.kind}
          title={top ? (top.type === 'service' ? T.serviceViewTitle(top.sid) : T.logsViewTitle(top.sid)) : content.title}
          onClose={close}
          onBack={top ? back : undefined}
          wide={!!top}
          view={top ? top.type : ''}
          viewKey={top ? `${stack.length}:${top.type}:${top.sid}` : ''}
          footer={
            !top && content.serviceId ? (
              <>
                <button type="button" className="btn" data-action="open-service" onClick={() => push({ type: 'service', sid: content.serviceId })}>
                  {T.openService}
                </button>
                <button type="button" className="btn" data-action="open-logs" onClick={() => push({ type: 'logs', sid: content.serviceId })}>
                  {T.openLogs}
                </button>
              </>
            ) : null
          }
        >
          {top ? (
            <EmbeddedView key={`${stack.length}:${top.type}:${top.sid}`} view={top} runId={rid} me={user} onNavigate={navigate} onPush={push} />
          ) : (
            content.body
          )}
        </Dialog>
      ) : null}
    </figure>
  );
}

export default ContainerTopology;
