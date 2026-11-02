// Container topology view of a run (run dashboard, "컨테이너" toggle of the topology section).
//
// Draws the real Docker layout of a run as an SVG with computed coordinates, layered left to right with dagre: the host
// at the far left, then callers before callees, services of the same depth stacked. Every service is one box holding its
// proxy card and below it its isolated svc network with the Target container(s) (replicas stacked as #0, #1, ...), or a
// dashed "virtual service" box. The driver is a card in the leftmost service rank, the Protocol Server sits in the top
// right corner outside the flow.
//
// Positions come ONLY from the declared structure (services, consumes / expected edges, expose: see structureOf): same
// structure, same coordinates. Observed traffic never moves a card: an observed edge that is not declared is routed on
// top of the fixed layout (computeRoutes), and no box or dagre label is sized from a live count.
//
// Edges come from the peers metrics (ingress rows, counted at the callee proxy): host -> proxy, driver -> proxy and, for a
// service-to-service call A -> B, the chain A Target -> A proxy (egress), A proxy -> B proxy (sim) and B proxy -> B
// Target(s) (ingress). Expected edges (config consumes, layout expectedEdges, expose) that were not observed are dashed.
// Control (ctl) connections are optional.
//
// A line's colour is the protocol kind of its callee (protocolStyle.js; metrics have no protocol dimension): the
// Target -> proxy segment is split into one parallel line per callee kind. Errors show on the pill, not on the line.
// Hovering or keyboard-focusing a box or card highlights its links and the boxes they connect, and dims the rest.
//
// Every element (proxy, Target, driver, host, Protocol Server, svc network boxes, edges) and the network caption are
// buttons: clicking one (or Enter / Space) opens a centered dialog with the details of that element. The view
// never navigates: the dialog's "서비스 화면 열기" / "트래픽 로그 보기" buttons push the real service page /
// traffic log page onto a small view stack INSIDE the dialog ("← 뒤로" pops it), the URL hash stays untouched.
// Only an in-page link of an embedded page (e.g. "Plan 격차", a trace link) navigates; the dialog closes first.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { graphlib, layout as dagreLayout } from '@dagrejs/dagre';
import { getJSON } from '../api.js';
import { getLanguage } from '../i18n.js';
import ServicePage from '../pages/ServicePage.jsx';
import LogsPage from '../pages/LogsPage.jsx';
import { ProtoLegend, ProtoPill } from './Topology.jsx';
import { useZoom, ZoomControls } from './TopologyZoom.jsx';
import { KIND_IDS, PILL_H, kindOfService, pillWidth, protocolHref, protocolLegend, protocolText, protocolsOfService } from './protocolStyle.js';
import './container-topology.css';

const L = {
  ko: {
    title: '컨테이너 토폴로지',
    empty: '이 Run에는 컨테이너 토폴로지 정보가 없습니다.',
    explain:
      'Target 컨테이너는 자기 svc 네트워크에만 연결되어 있어 모든 호출이 프록시를 거칩니다. 프록시끼리는 sim 네트워크로 통신하고, Protocol Server와는 ctl 네트워크로 연결됩니다.',
    clickHint: '요소를 클릭하면 상세 정보가 열립니다.',
    showCtl: '제어 연결 보기',
    showProtos: '프로토콜 표시',
    netCaption: '이 Run의 네트워크',
    netSvc: (n) => `svc 네트워크 ${n}개`,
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
    legendSim: 'sim 네트워크: 프록시 사이의 연결선',
    legendSvc: 'svc 네트워크: 상자 안에서 Target을 격리하는 망',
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
    showProtos: 'Show protocols',
    netCaption: 'Networks of this run',
    netSvc: (n) => `${n} svc network${n === 1 ? '' : 's'}`,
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
    legendSim: 'sim network: the lines between proxies',
    legendSvc: 'svc network: isolates the Target inside a box',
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

// Geometry (px). dagre places one node per service box, the host box and the driver card; everything inside a box is
// laid out here, so the node size is the real size of the box.
const MARGIN = 12;
const CARD_W = 184;
const HOST_W = 180;
const PS_W = 170;
const PS_H = 46;
const PROXY_H = 52;
const SVC_HEAD = 24;
const TARGET_H = 60;
const TARGET_GAP = 6;
const TARGET_INSET = 8;
const TARGET_W = CARD_W - 30;
const VIRTUAL_H = 52;
const VIRTUAL_GAP = 12;
// Box around one service's proxy and Target(s): the pair runs as one unit.
const POD_PAD = 10;
const POD_LABEL_H = 20;
const POD_W = CARD_W + POD_PAD * 2;
const POD_TINTS = 8;
/** Pastel tint of a service box: by sorted id, so a service keeps its colour wherever the box is placed. */
export function podTintOf(services, id) {
  const ids = services.map((x) => x.id).sort();
  return Math.max(0, ids.indexOf(id)) % POD_TINTS;
}
const MONO_CHAR = 6.8;
const LOG_TAIL = 30;
// dagre: the space between two ranks is RANK_SEP + LABEL_W. Every declared edge reserves the same label size, whatever
// its count is: a changing count can never move anything.
const NODE_SEP = 24;
const EDGE_SEP = 14;
const RANK_SEP = 36;
const LABEL_W = 76;
const LABEL_H = 21;
// Half width of the straight piece an edge runs through a gap of dagre's edge points (its pill sits on it).
const RUN_HALF = 30;
// Lines ending on a card side: spacing of their anchors (more than an arrowhead when there is room).
const ANCHOR_GAP = 13;
const ANCHOR_INSET = 7;
const ARROW = 10;
// Straight run of a line outside the box of its callee, so that it arrives level and shows before the arrowhead.
const ARROW_RUN = 16;
const CORNER = 8;
// Pills: candidates along the line, and a cost per kind of conflict. A pill on a pill or a card only as a last resort.
const PILL_GAP = 2;
const PILL_STEP = 8;
const PILL_NUDGE = 7;
const COST_HARD = 1000;
const COST_POD = 50;
const COST_NUDGE = 2;
const NAME_LINE_H = 13;
const NAME_CHAR_W = 5.6;
// Lines without dagre points (observed, not declared) cross a column between its boxes, above or below them.
const LANE_CLEAR = 9;
const LANE_STEP = 6;
const BOTTOM_ROOM = 18;
// A same-rank observed call runs in the gap next to the column.
const LOOP_OUT = 30;
const LOOP_STEP = 8;
// Chain segments between a proxy card and its svc box. The first row of pills leaves the arrowheads on the card visible;
// the rows above the fan are reserved from the declared structure (see reservedRows).
const CHAIN_FIRST = 25;
const CHAIN_ROW = 19;
const FAN_H = 20;
const MIN_CHAIN_ROWS = 2;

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
 * Builds the drawing model of a run: services, driver, networks and edges (`declared`: part of the structure the layout uses).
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

  const services = topo.services.filter((t) => isStr(t?.serviceId)).map((t) => {
    const id = t.serviceId;
    const doc = docs.get(id) || {};
    const virtual = !!(t.virtual ?? doc.virtual);
    const image = str(doc?.image?.ref || cfg.get(id)?.image);
    const net = svcNets.get(id) || (t.networks?.svc ? { name: t.networks.svc.name } : null);
    return {
      id,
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
  const add = (kind, from, to, observed, declared = false) => {
    const key = `${kind}\u0000${from}\u0000${to}`;
    let e = edges.get(key);
    if (!e) {
      e = { key, kind, from, to, observed: false, declared: false, ...newAgg() };
      edges.set(key, e);
    }
    if (observed) e.observed = true;
    if (declared) e.declared = true;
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
      if (ids.has(callee) && callee !== id) add('sim', id, callee, false, true);
    }
  }
  for (const e of arr(layout?.topology?.expectedEdges)) {
    if (ids.has(e?.from) && ids.has(e?.to) && e.from !== e.to) add('sim', e.from, e.to, false, true);
  }
  const expose = arr(run?.expose).filter((e) => isStr(e?.serviceId));
  for (const e of expose) if (ids.has(e.serviceId)) add('host', 'host', e.serviceId, false, true);
  for (const e of edges.values()) {
    e.errors = Math.round(e.errors);
    e.proto = kindOfService(run, e.to, layout);
  }

  const list = [...edges.values()];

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

  return { runId, ctlNet, simNet, svcNets, services, driver, edges: list, expose, segIn, segOut, segOutKinds, kindOf: (id) => kindOfService(run, id, layout) };
}

const round1 = (v) => Math.round(v * 10) / 10;
const rateOf = (e) => (e.count ? e.errors / e.count : 0);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Drops zero-length steps and the middle of straight horizontal / vertical runs of a polyline. */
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

/** SVG path of a polyline with rounded corners. */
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
    const lenA = Math.hypot(p.x - prev.x, p.y - prev.y);
    const lenB = Math.hypot(next.x - p.x, next.y - p.y);
    const r = Math.min(CORNER, lenA / 2, lenB / 2);
    const toward = (from, to, len) => ({ x: round1(from.x + ((to.x - from.x) / len) * r), y: round1(from.y + ((to.y - from.y) / len) * r) });
    const a = toward(p, prev, lenA);
    const b = toward(p, next, lenB);
    d += ` L${a.x},${a.y} Q${p.x},${p.y} ${b.x},${b.y}`;
  }
  return d;
}

const hits = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const boxOf = (r) => ({ left: r.x, right: r.x + r.w, top: r.y, bottom: r.y + r.h });

/** True when the segment a-b passes through the box (slab clipping). */
function segmentHitsBox(box, a, b) {
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  for (const [p, q] of [[-dx, a.x - box.left], [dx, box.right - a.x], [-dy, a.y - box.top], [dy, box.bottom - a.y]]) {
    if (p === 0) {
      if (q <= 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 >= t1) return false;
  }
  return true;
}

/** Points every `step` px along a polyline: [{ x, y, at }], `at` = distance from its start. */
function pointsAlong(points, step) {
  const out = [];
  let at = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    for (let d = at === 0 ? 0 : step - (at % step); d < len; d += step) {
      out.push({ x: a.x + ((b.x - a.x) * d) / len, y: a.y + ((b.y - a.y) * d) / len, at: at + d });
    }
    at += len;
  }
  return { list: out, total: at };
}

/**
 * Places a pill on its line: the candidate nearest to `prefer` (else the middle of the line) with the fewest conflicts.
 * A candidate may sit a few px off the line (the line still runs through the pill) when that is what keeps it clear.
 * Adds the pill to `placed`.
 */
function placePill({ points, prefer, w, own }, placed, solids, pods, lines) {
  const { list, total } = pointsAlong(points, PILL_STEP);
  const inner = list.filter((p) => p.at >= ARROW + 4 && p.at <= total - ARROW - 8);
  const candidates = inner.length ? inner : list;
  const center = prefer
    ? candidates.reduce((best, p) => (Math.hypot(p.x - prefer.x, p.y - prefer.y) < Math.hypot(best.x - prefer.x, best.y - prefer.y) ? p : best), candidates[0])
    : candidates.reduce((best, p) => (Math.abs(p.at - total / 2) < Math.abs(best.at - total / 2) ? p : best), candidates[0]);
  const ordered = [...candidates].sort((a, b) => Math.abs(a.at - center.at) - Math.abs(b.at - center.at));
  const conflicts = (x, y) => {
    const box = { left: x - w / 2 - PILL_GAP, right: x + w / 2 + PILL_GAP, top: y - PILL_H / 2 - 1, bottom: y + PILL_H / 2 + 1 };
    let n = 0;
    for (const o of placed) if (hits(box, o)) n += COST_HARD;
    for (const o of solids) if (hits(box, o)) n += COST_HARD;
    for (const o of pods) if (hits(box, o)) n += COST_POD;
    for (const l of lines) {
      if (l.key === own) continue;
      for (let i = 1; i < l.points.length; i++) if (segmentHitsBox(box, l.points[i - 1], l.points[i])) n += 1;
    }
    return n;
  };
  let best = null;
  let bestN = Infinity;
  for (const nudge of [0, -PILL_NUDGE, PILL_NUDGE]) {
    const extra = nudge ? COST_NUDGE : 0;
    for (const p of ordered) {
      const n = conflicts(p.x, p.y + nudge) + extra;
      if (n < bestN) {
        best = { x: p.x, y: p.y + nudge };
        bestN = n;
      }
      if (!n) break;
    }
    if (bestN === 0) break;
  }
  const at = best || center;
  placed.push({ left: at.x - w / 2, right: at.x + w / 2, top: at.y - PILL_H / 2, bottom: at.y + PILL_H / 2 });
  return { x: round1(at.x), y: round1(at.y) };
}

/** Pill rows reserved above the fan of a service: one per declared callee kind plus the ingress pill. */
function reservedRows(model, s) {
  const kinds = new Set(model.edges.filter((e) => e.declared && e.kind === 'sim' && e.from === s.id).map((e) => e.proto));
  return Math.max(MIN_CHAIN_ROWS, kinds.size + 1);
}

/**
 * The declared structure of a run: services (box size), `consumes` / expected edges, exposed ports. The ONLY input of the
 * layout: observed traffic is not part of it, so it can never move a card. Sorted, so input order does not matter either.
 */
function structureOf(model) {
  return {
    services: model.services
      .map((s) => ({ id: s.id, virtual: s.virtual, targets: s.targets.length, rows: reservedRows(model, s) }))
      .sort((a, b) => byText(a.id, b.id)),
    edges: model.edges
      .filter((e) => e.declared)
      .map((e) => ({ key: e.key, kind: e.kind, from: e.from, to: e.to }))
      .sort((a, b) => byText(a.key, b.key)),
    hostLines: model.expose.length,
    driver: !!model.driver,
  };
}

/** Heights of a service box: where its svc box starts and how tall it is (replicas stack), the height of the whole box. */
function podParts(s) {
  const cardBottom = POD_PAD + PROXY_H;
  const boxY = cardBottom + (s.virtual ? VIRTUAL_GAP : CHAIN_FIRST + (s.rows - 1) * CHAIN_ROW + 10 + FAN_H);
  const boxH = s.virtual ? VIRTUAL_H : SVC_HEAD + s.targets * (TARGET_H + TARGET_GAP);
  return { boxY, boxH, h: boxY + boxH + POD_LABEL_H };
}

/**
 * Services a caller-less start is needed for: those nobody declares a call to, then, for a cycle nothing leads into, its
 * first id. The host (far left rank) gets a hidden edge to each of them, so they sit in the leftmost service rank.
 */
function entriesOf(st) {
  const next = new Map(st.services.map((s) => [s.id, []]));
  const called = new Set();
  const reached = new Set();
  const visit = (id) => {
    if (reached.has(id)) return;
    reached.add(id);
    for (const to of next.get(id) || []) visit(to);
  };
  const exposed = [];
  for (const e of st.edges) {
    if (e.kind === 'host') exposed.push(e.to);
    else {
      next.get(e.from)?.push(e.to);
      called.add(e.to);
    }
  }
  const entries = st.services.filter((s) => !called.has(s.id)).map((s) => s.id);
  [...entries, ...exposed].forEach(visit);
  for (const s of st.services) {
    if (reached.has(s.id)) continue;
    entries.push(s.id);
    visit(s.id);
  }
  return entries.filter((id) => !exposed.includes(id));
}

/**
 * Layered layout (dagre, left to right) of the declared structure: same input, same coordinates. Returns the box of every
 * node, the columns (one per rank) and the edge points of the declared edges, in drawing direction (dagre turns the edges
 * it reversed to break a cycle back).
 */
function computeLayout(st) {
  const g = new graphlib.Graph();
  g.setGraph({ rankdir: 'LR', nodesep: NODE_SEP, edgesep: EDGE_SEP, ranksep: RANK_SEP, marginx: MARGIN, marginy: MARGIN });
  g.setDefaultEdgeLabel(() => ({}));
  const HOST = '\u0001host';
  const DRIVER = '\u0001driver';
  const idOf = (id) => (id === 'host' ? HOST : id === 'driver' ? DRIVER : `svc:${id}`);
  const hostH = 26 + 32 * Math.max(1, st.hostLines);
  g.setNode(HOST, { width: HOST_W, height: hostH });
  if (st.driver) g.setNode(DRIVER, { width: CARD_W, height: PROXY_H });
  const parts = new Map();
  for (const s of st.services) {
    const p = podParts(s);
    parts.set(s.id, p);
    g.setNode(idOf(s.id), { width: POD_W, height: p.h });
  }
  for (const e of st.edges) g.setEdge(idOf(e.from), idOf(e.to), { width: LABEL_W, height: LABEL_H, labelpos: 'c', minlen: 1, weight: e.kind === 'host' ? 2 : 1 });
  if (st.driver) g.setEdge(HOST, DRIVER, { minlen: 1, weight: 2 });
  for (const id of entriesOf(st)) g.setEdge(HOST, idOf(id), { minlen: 1, weight: 2 });
  dagreLayout(g);

  // The Protocol Server takes the top right corner: the graph starts below it.
  const top = PS_H + MARGIN - 2;
  const place = (name, w, h) => {
    const n = g.node(name);
    return { x: Math.round(n.x - w / 2), y: Math.round(n.y - h / 2) + top, w, h };
  };
  const host = place(HOST, HOST_W, hostH);
  const driverBox = st.driver ? place(DRIVER, CARD_W, PROXY_H) : null;
  const services = new Map();
  const blocks = [host];
  for (const s of st.services) {
    const pod = place(idOf(s.id), POD_W, parts.get(s.id).h);
    const x = pod.x + POD_PAD;
    const { boxY, boxH } = parts.get(s.id);
    const box = { x, y: pod.y + boxY, w: CARD_W, h: boxH };
    services.set(s.id, {
      pod,
      card: { x, y: pod.y + POD_PAD, w: CARD_W, h: PROXY_H },
      box,
      targets: Array.from({ length: s.virtual ? 0 : s.targets }, (_, i) => ({ x: x + TARGET_INSET, y: box.y + SVC_HEAD + i * (TARGET_H + TARGET_GAP), w: TARGET_W, h: TARGET_H })),
    });
    blocks.push(pod);
  }
  if (driverBox) blocks.push(driverBox);

  // Columns (ranks) by the center of their boxes.
  const cols = [];
  for (const b of blocks) {
    const cx = b.x + b.w / 2;
    let col = cols.find((c) => Math.abs(c.cx - cx) < 1);
    if (!col) {
      col = { cx, left: b.x, right: b.x + b.w, boxes: [] };
      cols.push(col);
    }
    col.left = Math.min(col.left, b.x);
    col.right = Math.max(col.right, b.x + b.w);
    col.boxes.push(b);
  }
  cols.sort((a, b) => a.cx - b.cx);
  const colOf = (b) => cols.findIndex((c) => c.boxes.includes(b));
  host.col = colOf(host);
  if (driverBox) driverBox.col = colOf(driverBox);
  for (const v of services.values()) v.card.col = colOf(v.pod);

  const points = new Map();
  for (const e of st.edges) {
    const label = g.edge(idOf(e.from), idOf(e.to));
    points.set(e.key, {
      inner: (label?.points || []).slice(1, -1).map((p) => ({ x: p.x, y: p.y + top })),
      label: Number.isFinite(label?.x) ? { x: label.x, y: label.y + top } : null,
    });
  }

  const graphTop = Math.min(...blocks.map((b) => b.y));
  const graphBottom = Math.max(...blocks.map((b) => b.y + b.h));
  const size = g.graph();
  const width = Math.ceil(Math.max(size.width || 0, MARGIN * 2 + HOST_W + PS_W + 40));
  const ps = { x: width - MARGIN - PS_W, y: MARGIN, w: PS_W, h: PS_H };
  const order = [...services.keys()].sort((a, b) => services.get(a).pod.x - services.get(b).pod.x || services.get(a).pod.y - services.get(b).pod.y);
  return { width, height: Math.ceil(graphBottom + MARGIN + BOTTOM_ROOM), graphTop, graphBottom, host, driver: driverBox, ps, services, cols, points, order };
}

/** The free height nearest to `want` in a column: between, above or below its boxes, not on a lane already taken. */
function freeLane(lay, col, want, used) {
  const blocks = [...col.boxes].sort((a, b) => a.y - b.y);
  const free = [];
  let lo = lay.graphTop - LANE_CLEAR - LANE_STEP;
  for (const b of blocks) {
    if (b.y - LANE_CLEAR >= lo) free.push([lo, b.y - LANE_CLEAR]);
    lo = Math.max(lo, b.y + b.h + LANE_CLEAR);
  }
  free.push([lo, lay.graphBottom + LANE_CLEAR + LANE_STEP]);
  let best = null;
  for (const [a, b] of free) {
    const at = Math.min(b, Math.max(a, want));
    for (let k = 0; k <= 8; k++) {
      for (const y of k ? [at - k * LANE_STEP, at + k * LANE_STEP] : [at]) {
        if (y < a || y > b || used.some((u) => Math.abs(u - y) < LANE_STEP - 1)) continue;
        if (best === null || Math.abs(y - want) < Math.abs(best - want)) best = y;
      }
    }
  }
  const lane = best === null ? Math.min(free.at(-1)[1], Math.max(free.at(-1)[0], want)) : best;
  used.push(lane);
  return round1(lane);
}

/**
 * Lines and pills on the fixed layout. A declared edge follows dagre's points; any other observed edge is routed on top,
 * between the boxes (the layout never changes for it). Normally the line leaves the caller's right side and enters the
 * callee's left side; a back edge (to a lower rank) runs the other way round (left side -> right side), so it crosses no
 * card and its arrowhead still points at the callee.
 */
function computeRoutes(model, lay, chains) {
  const nodeOf = (id) => (id === 'host' ? lay.host : id === 'driver' ? lay.driver : lay.services.get(id)?.card);
  const list = model.edges.filter((e) => e.kind === 'sim' || e.kind === 'host' || e.kind === 'driver').map((edge) => {
    const a = nodeOf(edge.from);
    const b = nodeOf(edge.to);
    const fixed = edge.declared ? lay.points.get(edge.key) : null;
    const dir = Math.sign(b.col - a.col);
    const loopSide = lay.cols[a.col + 1] ? 'right' : 'left';
    const out = dir > 0 ? 'right' : dir < 0 ? 'left' : loopSide;
    const inn = dir > 0 ? 'left' : dir < 0 ? 'right' : loopSide;
    const mid = (n) => n.y + n.h / 2;
    return { edge, a, b, dir, fixed, out, inn, nextY: fixed?.inner[0]?.y ?? mid(b), prevY: fixed?.inner.at(-1)?.y ?? mid(a) };
  });

  // Anchors: every line end has its own place on the card side, ordered like the lines arrive, so they fan out uncrossed.
  const sides = new Map();
  const sideOf = (id, side) => {
    const key = `${id}\u0000${side}`;
    if (!sides.has(key)) sides.set(key, []);
    return sides.get(key);
  };
  for (const r of list) {
    sideOf(r.edge.from, r.out).push({ r, end: 'from', y: r.nextY });
    sideOf(r.edge.to, r.inn).push({ r, end: 'to', y: r.prevY });
  }
  for (const [key, ends] of sides) {
    const node = nodeOf(key.split('\u0000')[0]);
    ends.sort((p, q) => p.y - q.y || byText(p.r.edge.key, q.r.edge.key));
    const gap = ends.length > 1 ? Math.min(ANCHOR_GAP, (node.h - 2 * ANCHOR_INSET) / (ends.length - 1)) : 0;
    ends.forEach((p, i) => {
      p.r[p.end === 'from' ? 'ya' : 'yb'] = round1(node.y + node.h / 2 + (i - (ends.length - 1) / 2) * gap);
    });
  }

  // Dagre aligns the centers of the boxes, but lines end on the proxy card at the top of a box. So the height of a line in
  // a gap (its pill row) stays between the heights of its neighbours, no dip down and back up, and the rows of a gap keep
  // apart. Its points in a column stay: they are the free lanes dagre made between the boxes.
  const colAt = (x) => lay.cols.find((c) => x >= c.left - 1 && x <= c.right + 1) || null;
  const gaps = new Map();
  for (const r of list) {
    if (!r.fixed || r.dir === 0) continue;
    r.lanes = r.fixed.inner.map((p) => ({ x: p.x, y: p.y, col: colAt(p.x) }));
    r.lanes.forEach((lane, i) => {
      if (lane.col) return;
      const before = i ? r.lanes[i - 1].y : r.ya;
      const after = i + 1 < r.lanes.length ? r.lanes[i + 1].y : r.yb;
      lane.y = Math.min(Math.max(before, after), Math.max(Math.min(before, after), lane.y));
      if (!gaps.has(lane.x)) gaps.set(lane.x, []);
      gaps.get(lane.x).push(lane);
    });
  }
  for (const rows of gaps.values()) {
    rows.sort((p, q) => p.y - q.y);
    rows.forEach((lane, i) => {
      if (i) lane.y = Math.max(lane.y, rows[i - 1].y + LABEL_H);
    });
  }

  const usedLanes = new Map();
  const lanesOf = (c) => {
    if (!usedLanes.has(c)) usedLanes.set(c, []);
    return usedLanes.get(c);
  };
  const loops = new Map();
  const lines = [];
  for (const r of list) {
    const { a, b, dir, fixed, out, inn } = r;
    const colA = lay.cols[a.col];
    const colB = lay.cols[b.col];
    const xa = out === 'right' ? a.x + a.w : a.x;
    const xb = inn === 'right' ? b.x + b.w : b.x;
    const stubA = out === 'right' ? colA.right : colA.left;
    const stubB = inn === 'right' ? colB.right : colB.left;
    const pts = [{ x: xa, y: r.ya }];
    if (dir === 0) {
      // Same rank: a loop in the gap next to the column, its own distance per line.
      const n = loops.get(a.col) || 0;
      loops.set(a.col, n + 1);
      const sign = out === 'right' ? 1 : -1;
      const x = round1(stubA + sign * (LOOP_OUT + n * LOOP_STEP));
      pts.push({ x, y: r.ya }, { x, y: r.yb });
    } else if (fixed) {
      pts.push({ x: stubA, y: r.ya });
      for (const lane of r.lanes) {
        const y = round1(lane.y);
        // In a column: across it, on the free lane. In a gap: a short straight run for the pill.
        const [from, to] = lane.col ? [lane.col.left - 2, lane.col.right + 2] : [lane.x - RUN_HALF, lane.x + RUN_HALF];
        const [p1, p2] = dir > 0 ? [from, to] : [to, from];
        pts.push({ x: round1(p1), y }, { x: round1(p2), y });
      }
      pts.push({ x: stubB, y: r.yb });
      const at = fixed.label && r.lanes.reduce((best, l) => (Math.hypot(l.x - fixed.label.x, l.y - fixed.label.y) < Math.hypot(best.x - fixed.label.x, best.y - fixed.label.y) ? l : best), r.lanes[0]);
      r.prefer = at ? { x: at.x, y: at.y } : null;
    } else {
      pts.push({ x: stubA, y: r.ya });
      const span = xb - xa;
      for (let c = a.col + dir; c !== b.col; c += dir) {
        const col = lay.cols[c];
        const want = r.ya + ((r.yb - r.ya) * (col.cx - xa)) / span;
        const y = freeLane(lay, col, want, lanesOf(c));
        const [p1, p2] = dir > 0 ? [col.left - 2, col.right + 2] : [col.right + 2, col.left - 2];
        pts.push({ x: p1, y }, { x: p2, y });
      }
      pts.push({ x: stubB, y: r.yb });
    }
    if (dir !== 0) pts.splice(-1, 0, { x: stubB + (inn === 'right' ? ARROW_RUN : -ARROW_RUN), y: r.yb });
    pts.push({ x: xb + (inn === 'right' ? 1 : -1), y: r.yb });
    r.points = cleanLine(pts);
    lines.push({ key: r.edge.key, points: r.points });
  }

  // Pills: declared edges first (on their reserved place when it is free), then the others around them.
  const solids = [lay.ps, lay.host, ...(lay.driver ? [lay.driver] : []), ...[...lay.services.values()].flatMap((v) => [v.card, v.box])].map(boxOf);
  const pods = [...lay.services.values()].map((v) => boxOf(v.pod));
  const placed = [...chains.values()].flatMap((ch) => [...ch.egress, ch.ingress]).filter((g) => g?.label).map((g) => {
    const w = pillWidth(g.kind, g.agg.count, rateOf(g.agg));
    return { left: g.label.x - w / 2, right: g.label.x + w / 2, top: g.label.y - PILL_H / 2, bottom: g.label.y + PILL_H / 2 };
  });
  const routes = new Map();
  const ranked = [...list].sort((p, q) => Number(!!q.fixed) - Number(!!p.fixed) || byText(p.edge.key, q.edge.key));
  for (const r of ranked) {
    const w = r.edge.observed ? pillWidth(r.edge.proto, r.edge.count, rateOf(r.edge)) : 0;
    const label = w ? placePill({ points: r.points, prefer: r.prefer, w, own: r.edge.key }, placed, solids, pods, lines) : null;
    routes.set(r.edge.key, { d: roundedPath(r.points), label, routed: !r.fixed, points: r.points });
  }
  return { routes, obstacles: { solids, pods, placed, lines } };
}

/** Width of a line of a protocol name label: an estimate, the labels are placed before anything is rendered. */
function nameWidth(text) {
  return [...text].reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e7f || ch === '→' ? 11 : NAME_CHAR_W), 0);
}

/**
 * Places the protocol name of each link above its pill (a link without a pill: above its middle), to the side or below
 * when that is taken. Only the labels are placed here: turning them on moves nothing else.
 */
function placeProtoNames(edges, nameOf, routes, { solids, pods, placed, lines }, width) {
  const taken = [...placed];
  const out = new Map();
  for (const edge of [...edges].sort((a, b) => Number(b.observed) - Number(a.observed) || byText(a.key, b.key))) {
    const route = routes.get(edge.key);
    const text = nameOf(edge.to);
    if (!route || !text.length) continue;
    const w = Math.max(...text.map(nameWidth));
    const h = text.length * NAME_LINE_H;
    const { list, total } = pointsAlong(route.points, PILL_STEP);
    const anchor = route.label || list.reduce((best, p) => (Math.abs(p.at - total / 2) < Math.abs(best.at - total / 2) ? p : best), list[0]);
    const off = (route.label ? PILL_H / 2 : 1) + h / 2 + 1;
    let best = null;
    let bestCost = Infinity;
    [-off, off, -off - NAME_LINE_H, off + NAME_LINE_H].forEach((dy, tier) => {
      for (const part of [0, -0.25, 0.25, -0.5, 0.5, -0.75, 0.75]) {
        const x = Math.max(w / 2 + 2, Math.min(width - w / 2 - 2, anchor.x + part * w));
        const y = Math.max(h / 2, anchor.y + dy);
        const box = { left: x - w / 2, right: x + w / 2, top: y - h / 2, bottom: y + h / 2 };
        let cost = tier * 3 + Math.abs(part) * 2;
        for (const o of taken) if (hits(box, o)) cost += COST_HARD;
        for (const o of solids) if (hits(box, o)) cost += COST_HARD;
        for (const o of pods) if (hits(box, o)) cost += COST_POD;
        for (const l of lines) {
          if (l.key === edge.key) continue;
          for (let i = 1; i < l.points.length; i++) if (segmentHitsBox(box, l.points[i - 1], l.points[i])) cost += 1;
        }
        if (cost < bestCost) {
          bestCost = cost;
          best = { box, x, y };
        }
      }
    });
    taken.push(best.box);
    out.set(edge.key, { lines: text, x: round1(best.x), y: round1(best.y - h / 2) });
  }
  return out;
}

/**
 * Horizontal layout of the chain segments of a service (x relative to the card): one line per callee kind for the egress,
 * whose pills go row by row wherever they fit next to each other, and the ingress pill at the right edge. The lines leave
 * the Target to the right of the svc network's name and fan out above the svc box. The rows are reserved by the layout: a
 * pill that does not fit any more (more kinds observed than declared, all of them wide) is left out, its line keeps the
 * tooltip and the dialog.
 */
function chainOf(model, s, capacity) {
  if (s.virtual || !s.targets.length) return null;
  const kinds = model.segOutKinds.get(s.id) || new Map();
  const list = KIND_IDS.filter((k) => kinds.get(k)?.count > 0).map((k) => ({ kind: k, agg: kinds.get(k) }));
  const n = list.length;
  const rows = [];
  const fit = (left, right) => {
    let row = rows.findIndex((taken) => taken.every(([a, b]) => right + PILL_GAP < a || left - PILL_GAP > b));
    if (row < 0) {
      if (rows.length >= capacity) return -1;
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
    const gx = CARD_W - 5;
    const px = Math.min(gx, CARD_W - w / 2 - 1);
    ingress = { kind, agg: seg, gx, px, row: fit(px - w / 2, px + w / 2) };
  }
  return { egress, ingress };
}

/** Absolute coordinates of the chain segments of every service. */
function computeChains(model, lay, rowsOf) {
  const out = new Map();
  for (const s of model.services) {
    const ch = chainOf(model, s, rowsOf.get(s.id));
    if (!ch) continue;
    const c = lay.services.get(s.id);
    const cardBottom = c.card.y + c.card.h;
    const label = (px, row) => (row < 0 ? null : { x: round1(c.card.x + px), y: cardBottom + CHAIN_FIRST + row * CHAIN_ROW });
    const fanFrom = c.box.y - 2;
    const fanTo = fanFrom - FAN_H;
    out.set(s.id, {
      egress: ch.egress.map((g) => {
        const xb = c.card.x + g.xb;
        const xt = c.card.x + g.xt;
        return {
          kind: g.kind,
          agg: g.agg,
          d: `M${xb},${c.targets[0].y} L${xb},${fanFrom} C${xb},${fanFrom - FAN_H / 2} ${xt},${fanTo + FAN_H / 2} ${xt},${fanTo} L${xt},${cardBottom + 1}`,
          label: label(g.px, g.row),
        };
      }),
      ingress: ch.ingress
        ? { kind: ch.ingress.kind, agg: ch.ingress.agg, gx: c.card.x + ch.ingress.gx, cardBottom, label: label(ch.ingress.px, ch.ingress.row) }
        : null,
    });
  }
  return out;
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
function Edge({ edge, proto, d, label, marker, kind, extra = {}, tip, act, pillId, focusCls }) {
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

/**
 * The protocol row of a link's dialog: name, kind and the versions, each version opening its protocol in a new tab.
 * Without known versions (a plain http service) the row stays the text it was.
 */
function ProtocolRow({ run, layout, ids, list, kind, lang }) {
  const seen = new Set();
  const items = ids.flatMap((sid) => versionsOf(layout, sid)).filter((v) => {
    const name = str(v?.protocol);
    if (!name || !(str(v?.supported) || str(v?.target)) || seen.has(name)) return false;
    seen.add(name);
    return true;
  });
  if (!items.length) return protocolText(list, kind, lang);
  return items.map((v, i) => {
    const name = str(v.protocol);
    const ref = str(arr(run?.protocols).find((p) => p?.name === name)?.protocolId) || name;
    const s = str(v.supported);
    const t = str(v.target);
    const link = (version) => (
      <a className="mono" data-testid="ctopo-protocol-version" href={protocolHref(ref, version)} target="_blank" rel="noopener noreferrer">{version}</a>
    );
    return (
      <span key={name}>
        {i > 0 ? ', ' : ''}
        {protocolText(list.filter((p) => p.name === name), kind, lang)}{' '}
        {s && t && s !== t ? <>{link(s)} → {link(t)}</> : link(t || s)}
      </span>
    );
  });
}

/**
 * What a service serves, as lines of a label: the name, then the version ('1.0.0 → 1.1.0', one version when the two
 * are the same). Two lines, so that the label fits the gap between two cards.
 */
function protoNameOf(run, layout, sid) {
  const versions = versionsOf(layout, sid).filter((v) => str(v?.protocol));
  if (!versions.length) return protocolsOfService(run, sid, layout).map((p) => p.name).filter(Boolean);
  return versions.flatMap((v) => {
    const s = str(v.supported);
    const t = str(v.target);
    const version = s && t && s !== t ? `${s} → ${t}` : t || s;
    return version ? [str(v.protocol), version] : [str(v.protocol)];
  });
}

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
        ids: sel.kind === 'egress' ? agg.callees : [s.id],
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
      proto = { kind: e.proto, ids: [e.to], list: protocolsOfService(run, e.to, layout) };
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
                ['protocol', T.fProtocol, <ProtocolRow run={run} layout={layout} ids={proto.ids} list={proto.list} kind={proto.kind} lang={lang} />],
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
  const [showProtos, setShowProtos] = useState(false);
  const { zoom, scrollRef, controls: zoomControls } = useZoom();
  const [focusKind, setFocusKind] = useState(null);
  // Service box / card under the pointer and with the keyboard focus: its links are highlighted.
  const [hoverNode, setHoverNode] = useState(null);
  const [keyNode, setKeyNode] = useState(null);
  const pressing = useRef(false);
  const restoring = useRef(false);
  const [sel, setSel] = useState(null);
  // View stack of the open dialog: [] = the element details, else [{ type: 'service'|'logs', sid }, ...].
  const [stack, setStack] = useState([]);
  const opener = useRef(null);
  const user = useMeFallback(me, stack.some((v) => v.type === 'service'));
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const marker = `ctopo-arrow-${uid}`;
  const model = useMemo(() => buildContainerModel(run, peers, layout, statusOverrides || {}), [run, peers, layout, statusOverrides]);
  // The layout only follows the declared structure: new peers data gives the same key, so the same coordinates.
  const structure = useMemo(() => (model ? structureOf(model) : null), [model]);
  const structureKey = structure ? JSON.stringify(structure) : '';
  const lay = useMemo(() => (structure ? computeLayout(structure) : null), [structureKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const geo = useMemo(() => {
    if (!model || !lay) return null;
    const chains = computeChains(model, lay, new Map(structure.services.map((s) => [s.id, s.rows])));
    return { ...lay, ...computeRoutes(model, lay, chains), chains };
  }, [model, lay]); // eslint-disable-line react-hooks/exhaustive-deps
  const protoNames = useMemo(() => {
    if (!showProtos || !geo) return null;
    const links = model.edges.filter((e) => e.kind === 'sim' || e.kind === 'driver');
    return placeProtoNames(links, (sid) => protoNameOf(run, layout, sid), geo.routes, geo.obstacles, geo.width);
  }, [showProtos, geo, model, run, layout]);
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
    if (el && el.isConnected && typeof el.focus === 'function') {
      // Giving the focus back is not a keyboard move onto the element: no highlight for it.
      restoring.current = true;
      el.focus();
      restoring.current = false;
    }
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
  const textOf = (ids, kind) => protocolText(ids.flatMap((id) => protocolsOfService(run, id, layout)), kind, lang);
  const tipOf = (e, a, b, proto) =>
    e.observed
      ? `${a} → ${b} · ${proto} · ${T.calls} ${e.count}, ${T.errors} ${e.errors} (${fmt(e.count ? (e.errors / e.count) * 100 : 0)}%)`
      : `${a} → ${b} · ${proto} · ${T.expected}`;

  // Focus highlighting. The hover state only changes between boxes (no mouse-out handler: moving inside a box, or from a
  // box onto one of its own lines, changes nothing, so nothing flickers). The legend's protocol highlight takes precedence.
  const focusNode = focusKind ? null : hoverNode ?? keyNode;
  const linked = focusNode ? new Set([focusNode]) : null;
  if (linked) {
    for (const e of model.edges) {
      if (e.from === focusNode) linked.add(e.to);
      if (e.to === focusNode) linked.add(e.from);
    }
  }
  const nodeCls = (id) => (linked ? (linked.has(id) ? ' ctopo-focus-on' : ' ctopo-focus-dim') : '');
  const lineCls = (a, b) => (focusNode ? (a === focusNode || b === focusNode ? ' ctopo-focus-hl' : ' ctopo-focus-dim') : '');
  const focusOf = (el) => el?.closest?.('[data-focus]')?.getAttribute('data-focus') ?? null;
  const onMouseOver = (ev) => {
    const id = focusOf(ev.target);
    if (id !== null) {
      setHoverNode(id);
      return;
    }
    const line = ev.target?.closest?.('[data-from]');
    setHoverNode((cur) => (line && (line.getAttribute('data-from') === cur || line.getAttribute('data-to') === cur) ? cur : null));
  };
  const onFocusIn = (ev) => {
    if (!pressing.current && !restoring.current) setKeyNode(focusOf(ev.target));
  };

  /** Pills of all edges, drawn again at the end of the SVG: above every line (SVG paints in document order). */
  const topPills = [];
  const topNames = [];
  const drawEdge = ({ edge, proto, d, label, kind, extra, tip, desc, reactKey, focus }) => {
    const action = act(desc, tip);
    const pillId = edge.observed && label ? `${marker}-pill-${topPills.length}` : undefined;
    const focusCls = focusKind ? (focusKind === proto ? ' proto-hl' : ' proto-dim') : lineCls(edge.from, edge.to);
    if (pillId) {
      topPills.push(
        <use
          key={pillId}
          href={`#${pillId}`}
          className={`ctopo-pill-top${focusCls.includes('dim') ? ` ${focusCls.trim()}` : ''}`}
          data-from={edge.from}
          data-to={edge.to}
          data-focus={focus}
          aria-hidden="true"
          onClick={action.onClick}
        >
          <title>{tip}</title>
        </use>,
      );
    }
    const name = protoNames?.get(edge.key);
    if (name) {
      topNames.push(
        <text
          key={`name-${reactKey}`}
          className={`ctopo-proto-name proto-${proto}${focusCls}`}
          data-testid="ctopo-proto-name"
          data-from={edge.from}
          data-to={edge.to}
          data-focus={focus}
          textAnchor="middle"
          onClick={action.onClick}
        >
          <title>{tip}</title>
          {name.lines.map((line, i) => (
            <tspan key={i} x={name.x} y={name.y + i * NAME_LINE_H + 10}>{line}</tspan>
          ))}
        </text>,
      );
    }
    return (
      <Edge key={reactKey} edge={edge} proto={proto} d={d} label={label} marker={marker} kind={kind} extra={{ ...extra, 'data-focus': focus }} tip={tip} act={action} pillId={pillId} focusCls={focusCls} />
    );
  };

  const simEdges = model.edges.filter((e) => e.kind === 'sim');
  const exposeOf = new Map();
  for (const e of model.expose) {
    if (!exposeOf.has(e.serviceId)) exposeOf.set(e.serviceId, []);
    exposeOf.get(e.serviceId).push(e);
  }
  // Document (and tab) order follows the layout, so it does not change with the traffic either.
  const inOrder = geo.order.map((id) => model.services.find((s) => s.id === id));
  const svcCount = model.services.filter((s) => s.svcNet).length;
  const netButton = (kind, text, name) => (
    <button
      type="button"
      className="ctopo-net-btn"
      data-testid={`ctopo-net-${kind}`}
      data-net={kind}
      aria-haspopup="dialog"
      aria-label={name}
      title={name}
      onClick={(ev) => open({ type: 'net', kind }, ev.currentTarget)}
    >
      {text}
    </button>
  );
  const netText = (kind, net) => `${kind}${net?.subnet ? ` ${net.subnet}` : ''}`;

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
        <div className="ctopo-toggles">
          <label className="ctopo-ctl-toggle">
            <input type="checkbox" data-testid="ctopo-ctl-toggle" checked={showCtl} onChange={(e) => setShowCtl(e.target.checked)} />
            <span>{T.showCtl}</span>
          </label>
          <label className="ctopo-ctl-toggle">
            <input type="checkbox" data-testid="ctopo-proto-toggle" checked={showProtos} onChange={(e) => setShowProtos(e.target.checked)} />
            <span>{T.showProtos}</span>
          </label>
        </div>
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
      <div className="ctopo-nets" data-testid="ctopo-net-caption">
        <span className="ctopo-nets-title">{T.netCaption}</span>
        {model.ctlNet ? netButton('ctl', netText('ctl', model.ctlNet), T.netTitle(model.ctlNet.name)) : null}
        {model.simNet ? netButton('sim', netText('sim', model.simNet), T.netTitle(model.simNet.name)) : null}
        {svcCount ? netButton('svc', T.netSvc(svcCount), T.svcNetsTitle) : null}
      </div>
      <ZoomControls controls={zoomControls} />
      <div className="ctopo-scroll" data-testid="ctopo-scroll" ref={scrollRef} style={{ overflowX: 'auto', overflowY: 'hidden', maxWidth: '100%' }}>
        {/* User units are pixels at 1:1 and the view zooms them; wider than its box, the diagram scrolls inside it. */}
        <svg
          className="ctopo-svg"
          viewBox={`0 0 ${geo.width} ${geo.height}`}
          width={geo.width * zoom}
          height={geo.height * zoom}
          style={{ width: geo.width * zoom, minWidth: geo.width * zoom, maxWidth: 'none' }}
          data-width={geo.width}
          data-zoom={zoom}
          role="group"
          onMouseOver={onMouseOver}
          onMouseLeave={() => {
            setHoverNode(null);
            pressing.current = false;
          }}
          onMouseDown={() => {
            pressing.current = true;
          }}
          onMouseUp={() => {
            pressing.current = false;
          }}
          onFocus={onFocusIn}
          onBlur={() => setKeyNode(null)}
        >
          <defs>
            {KIND_IDS.map((k) => (
              <marker key={k} id={`${marker}-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth={ARROW} markerHeight={ARROW} orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className={`proto-arrow proto-${k}`} />
              </marker>
            ))}
          </defs>

          {/* One box per service: its proxy and Target(s) belong together (drawn under cards and lines; empty space in it
              only reports the hover, a click there does nothing). */}
          {inOrder.map((s) => {
            const { pod } = geo.services.get(s.id);
            const rest = (s.virtual ? T.podLabelVirtual : T.podLabel).replace('{id}', '');
            return (
              <g
                key={`pod-${s.id}`}
                className={`ctopo-pod ctopo-pod-${podTintOf(model.services, s.id)}${nodeCls(s.id)}`}
                data-testid="ctopo-pod"
                data-service={s.id}
                data-focus={s.id}
                data-x={pod.x}
                data-y={pod.y}
                aria-hidden="true"
              >
                <rect x={pod.x} y={pod.y} width={pod.w} height={pod.h} rx={10} />
                <text x={pod.x + pod.w / 2} y={pod.y + pod.h - 7} textAnchor="middle">
                  {`${fit(s.id, Math.max(8, Math.floor((pod.w - 12 - rest.length * 7.4) / 6.2)))}${rest}`}
                </text>
              </g>
            );
          })}

          {/* Control connections (ctl network): every proxy and the driver to the Protocol Server. */}
          {showCtl
            ? [...(model.driver ? [{ id: 'driver', box: geo.driver, ip: model.driver.ctlIp }] : []),
              ...inOrder.map((s) => ({ id: s.id, box: geo.services.get(s.id).card, ip: s.proxy.ctlIp }))].map((c) => {
                const px = geo.ps.x + geo.ps.w / 2;
                const py = geo.ps.y + geo.ps.h;
                const x = c.box.x + c.box.w - 20;
                return (
                  <path
                    key={`ctl-${c.id}`}
                    className={`ctopo-ctl${lineCls(c.id, c.id)}`}
                    data-kind="ctl"
                    data-service={c.id}
                    d={`M${x},${c.box.y} C${x},${c.box.y - 40} ${px},${py + 40} ${px},${py}`}
                    fill="none"
                    strokeDasharray="3 4"
                  >
                    <title>{`${c.id} ⇄ ${T.ps} (ctl ${c.ip})`}</title>
                  </path>
                );
              })
            : null}

          {/* Host and Protocol Server */}
          <g className={`ctopo-box ctopo-host ctopo-click${nodeCls('host')}`} data-testid="ctopo-host" data-focus="host" transform={`translate(${geo.host.x},${geo.host.y})`} {...act({ type: 'host' }, T.host)}>
            <rect width={geo.host.w} height={geo.host.h} rx={6} />
            <text x={10} y={18} className="ctopo-title">
              {T.host}
            </text>
            {model.expose.length ? (
              model.expose.map((e, i) => (
                <g key={`${e.serviceId}:${e.port}:${i}`} data-expose={e.serviceId}>
                  <title>{`${e.serviceId}:${str(e.port)} → ${str(e.url)}`}</title>
                  <text x={10} y={34 + 32 * i} className="ctopo-muted">
                    {fit(e.serviceId, charsFor(geo.host.w - 20))}
                  </text>
                  <text x={10} y={48 + 32 * i} className="ctopo-mono">
                    {fit(str(e.url), charsFor(geo.host.w - 20))}
                  </text>
                </g>
              ))
            ) : (
              <text x={10} y={36} className="ctopo-muted">
                {T.noExpose}
              </text>
            )}
          </g>
          <g className={`ctopo-box ctopo-ps ctopo-click${nodeCls('ps')}`} data-testid="ctopo-ps" transform={`translate(${geo.ps.x},${geo.ps.y})`} {...act({ type: 'ps' }, T.ps)}>
            <rect width={geo.ps.w} height={geo.ps.h} rx={6} />
            <text x={10} y={19} className="ctopo-title">
              {T.ps}
            </text>
            <text x={10} y={36} className="ctopo-muted">
              {T.psSub}
            </text>
          </g>

          {/* svc networks */}
          {inOrder.map((s) => {
            const c = geo.services.get(s.id);
            if (s.virtual) {
              return (
                <g
                  key={`svc-${s.id}`}
                  className={`ctopo-virtual ctopo-click${nodeCls(s.id)}`}
                  data-service={s.id}
                  data-focus={s.id}
                  transform={`translate(${c.box.x},${c.box.y})`}
                  {...act({ type: 'proxy', sid: s.id }, T.proxyTitle(s.id))}
                >
                  <rect width={c.box.w} height={c.box.h} rx={6} strokeDasharray="5 4" />
                  <text x={10} y={21} className="ctopo-muted">
                    {T.virtualA}
                  </text>
                  <text x={10} y={38} className="ctopo-muted">
                    {T.virtualB}
                  </text>
                </g>
              );
            }
            return (
              <g
                key={`svc-${s.id}`}
                className={`ctopo-svcnet ctopo-click${nodeCls(s.id)}`}
                data-service={s.id}
                data-focus={s.id}
                data-network={s.svcNet?.name || ''}
                transform={`translate(${c.box.x},${c.box.y})`}
                {...act({ type: 'net', kind: 'svc', sid: s.id }, s.svcNet?.name || T.noSvcNet)}
              >
                <title>{`${s.svcNet?.name || T.noSvcNet}${s.svcNet?.subnet ? ` · ${s.svcNet.subnet}` : ''}${s.proxy.svcIp ? ` · proxy ${s.proxy.svcIp}` : ''}`}</title>
                <rect width={c.box.w} height={c.box.h} rx={8} />
                <text x={8} y={16} className="ctopo-mono ctopo-svcnet-name">
                  {fit(stripRun(s.svcNet?.name, model.runId) || T.noSvcNet, charsFor(CARD_W - 56))}
                </text>
              </g>
            );
          })}

          {/* Driver card */}
          {model.driver ? (
            <g
              className={`ctopo-card ctopo-driver ctopo-click ctopo-st-${statusClass(model.driver.status)}${nodeCls('driver')}`}
              data-testid="ctopo-driver"
              data-container={model.driver.name}
              data-focus="driver"
              transform={`translate(${geo.driver.x},${geo.driver.y})`}
              {...act({ type: 'driver' }, T.driverTitle)}
            >
              <title>{`${model.driver.name}\n${T.id} ${shortId(model.driver.id)}\nsim ${model.driver.simIp} · ctl ${model.driver.ctlIp}`}</title>
              <rect width={CARD_W} height={PROXY_H} rx={6} />
              <circle className="ctopo-dot" cx={12} cy={16} r={4.5} />
              <text x={22} y={20} className="ctopo-title">
                {T.driver}
              </text>
              <text x={10} y={40} className="ctopo-muted">
                {fit(T.driverSub, 28)}
              </text>
            </g>
          ) : null}

          {/* Proxy cards */}
          {inOrder.map((s) => {
            const c = geo.services.get(s.id);
            const lis = listenerText(s.proxy.listeners, Infinity);
            return (
              <g
                key={`proxy-${s.id}`}
                className={`ctopo-card ctopo-proxy ctopo-click ctopo-st-${statusClass(s.proxy.status)}${s.virtual ? ' virtual' : ''}${nodeCls(s.id)}`}
                data-service={s.id}
                data-focus={s.id}
                data-container={s.proxy.name}
                transform={`translate(${c.card.x},${c.card.y})`}
                {...act({ type: 'proxy', sid: s.id }, T.proxyTitle(s.id))}
              >
                <title>{`${s.proxy.name}\n${T.id} ${shortId(s.proxy.id)}\nsim ${s.proxy.simIp} · ctl ${s.proxy.ctlIp}${s.proxy.svcIp ? ` · svc ${s.proxy.svcIp}` : ''}\n${lis}`}</title>
                <rect width={CARD_W} height={PROXY_H} rx={6} />
                <circle className="ctopo-dot" cx={12} cy={16} r={4.5} />
                <text x={22} y={20} className="ctopo-title">
                  {fit(`${s.id} ${T.proxy}`, 22)}
                </text>
                <text x={10} y={40} className="ctopo-mono ctopo-listeners">
                  {listenerText(s.proxy.listeners, charsFor(CARD_W - 20))}
                </text>
              </g>
            );
          })}

          {/* Target cards */}
          {inOrder.flatMap((s) => {
            const c = geo.services.get(s.id);
            return s.targets.map((tg, i) => {
              const box = c.targets[i];
              const st = statusClass(tg.state);
              const label = `${tg.replicated ? `#${tg.replica} ` : ''}${stripRun(tg.name, model.runId) || s.id}`;
              const pillW = Math.max(40, str(tg.state).length * 6.6 + 14);
              return (
                <g
                  key={`target-${s.id}-${i}`}
                  className={`ctopo-card ctopo-target ctopo-click ctopo-st-${st}${nodeCls(s.id)}`}
                  data-service={s.id}
                  data-focus={s.id}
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
                  <g className={`ctopo-pill ctopo-pill-${st}`} transform="translate(8,38)">
                    <rect width={pillW} height={16} rx={8} />
                    <text x={pillW / 2} y={12} textAnchor="middle">
                      {tg.state}
                    </text>
                  </g>
                  <text x={pillW + 14} y={50} className="ctopo-muted">{`${T.restarts} ${tg.restarts}`}</text>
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
              extra: { 'data-routed': String(route.routed) },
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
                  extra: { 'data-routed': String(route.routed) },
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
              extra: { 'data-routed': String(route.routed) },
              tip,
              desc: { type: 'edge', kind: 'host', key: e.key },
            });
          })}

          {/* Chain segments inside the service boxes: A Target -> A proxy (egress, one line per callee protocol kind),
              B proxy -> B Target(s) (ingress). */}
          {inOrder.flatMap((s) => {
            const ch = geo.chains.get(s.id);
            if (!ch) return [];
            const c = geo.services.get(s.id);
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
                  focus: s.id,
                  tip,
                  desc: { type: 'edge', kind: 'egress', sid: s.id, proto: g.kind },
                }),
              );
            }
            if (ch.ingress) {
              const { gx, kind, agg, label, cardBottom } = ch.ingress;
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
                    focus: s.id,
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
          {topNames}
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
