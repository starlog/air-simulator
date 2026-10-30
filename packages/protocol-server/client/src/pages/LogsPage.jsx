import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { apiGet, getJSON, openStream, postJSON } from '../api.js';
import { addMessages, getLanguage, t, useLang } from '../i18n.js';
import { CopyButton, Drawer, ErrorBanner, JsonView, KeyValue, Pill, Tabs } from '../components/ui.jsx';
import './logs.css';

export const messages = {
  ko: {
    'logs.runLabel': '실행',
    'logs.filter.service': '서비스',
    'logs.filter.direction': '방향',
    'logs.filter.decision': '판정',
    'logs.filter.kind': '종류',
    'logs.filter.status': '상태 (예: 5xx, 400-499)',
    'logs.filter.op': 'Operation',
    'logs.filter.trace': 'Trace ID',
    'logs.filter.from': '시작 시각',
    'logs.filter.to': '종료 시각',
    'logs.filter.violations': '위반만',
    'logs.filter.system': '시스템 이벤트 표시',
    'logs.filter.all': '전체',
    'logs.filter.reset': '필터 초기화',
    'logs.col.time': '시간',
    'logs.col.direction': '방향',
    'logs.col.peer': '보낸 곳 → 받는 곳',
    'logs.col.op': 'Operation',
    'logs.col.decision': '판정',
    'logs.col.status': '상태',
    'logs.col.latency': '지연',
    'logs.col.size': '크기',
    'logs.live': '실시간',
    'logs.live.paused': '일시 정지됨 (새 이벤트는 버퍼에 쌓입니다)',
    'logs.newRows': '새 이벤트 {n}건',
    'logs.loadingMore': '더 불러오는 중…',
    'logs.count': '{n}건 표시',
    'logs.search.placeholder': '본문 텍스트 검색',
    'logs.search.run': '검색',
    'logs.search.clear': '검색 해제',
    'logs.search.limit': '본문 검색은 시간 범위가 최대 1시간이어야 합니다. 시작/종료 시각을 1시간 이내로 줄여 주세요. (시각을 비우면 최근 1시간을 검색합니다.)',
    'logs.search.mode': '검색 결과: "{q}" ({from} ~ {to})',
    'logs.search.truncated': '검색 상한에 도달하여 결과가 일부일 수 있습니다.',
    'logs.export': '내보내기',
    'logs.export.ndjson': 'NDJSON',
    'logs.export.har': 'HAR',
    'logs.drawer.title': '이벤트 상세',
    'logs.tab.overview': '개요',
    'logs.tab.request': '요청',
    'logs.tab.response': '응답',
    'logs.tab.decision': '판정',
    'logs.tab.validation': '검증',
    'logs.tab.raw': 'Raw',
    'logs.curl': 'curl로 복사',
    'logs.field.id': '이벤트 ID',
    'logs.field.trace': 'Trace',
    'logs.field.span': 'Span',
    'logs.field.parentSpan': 'Parent span',
    'logs.field.service': '서비스',
    'logs.field.kind': '종류',
    'logs.field.direction': '방향',
    'logs.field.peer': '피어',
    'logs.field.ts': '시작',
    'logs.field.endTs': '종료',
    'logs.field.total': '전체 소요',
    'logs.field.upstream': '업스트림',
    'logs.field.simDelay': '시뮬레이션 지연',
    'logs.field.error': '오류',
    'logs.field.phase': '단계',
    'logs.field.conformance': '적합성 Run',
    'logs.trace.filter': '이 traceId로 필터',
    'logs.trace.open': '트레이스',
    'logs.tcp.bytesIn': '수신 바이트',
    'logs.tcp.bytesOut': '송신 바이트',
    'logs.tcp.duration': '지속 시간',
    'logs.tcp.close': '종료 사유',
    'logs.body.json': 'JSON 트리',
    'logs.body.pretty': '정렬',
    'logs.body.raw': '원문',
    'logs.body.none': '본문 없음',
    'logs.body.truncated': '본문이 잘렸습니다.',
    'logs.body.download': '전체 본문 내려받기',
    'logs.body.full.badge': '내용 저장됨',
    'logs.body.full.stored': '전체 본문이 저장되어 있습니다 ({size}).',
    'logs.body.full.pending': '전체 본문을 업로드하는 중입니다. 완료되면 내려받을 수 있습니다.',
    'logs.body.full.sampledOut': '이 이벤트는 본문 샘플링에서 제외되어 본문을 저장하지 않았습니다 (크기 정보만 남아 있습니다).',
    'logs.body.full.dropped': '전체 본문을 저장하지 못했습니다 ({reason}).',
    'logs.tab.payload': '페이로드',
    'logs.tcp.in': '수신 (클라이언트 → 서버)',
    'logs.tcp.out': '송신 (서버 → 클라이언트)',
    'logs.tcp.truncated': '페이로드가 캡처 한도에서 잘렸습니다.',
    'logs.tcp.dropped': '페이로드를 저장하지 못했습니다 ({reason}).',
    'logs.tcp.empty': '이 방향의 페이로드가 없습니다.',
    'logs.tcp.loading': '페이로드를 불러오는 중…',
    'logs.tcp.loadError': '페이로드를 불러오지 못했습니다.',
    'logs.tcp.chunks': '청크 타임라인 ({n})',
    'logs.tcp.chunkRange': '오프셋 {from}–{to}',
    'logs.tcp.more': '더 보기',
    'logs.tcp.shown': '{shown} / {total} 바이트 표시',
    'logs.headers': '헤더',
    'logs.body': '본문',
    'logs.headers.none': '헤더 없음',
    'logs.dec.classification': '분류',
    'logs.dec.decision': '판정',
    'logs.dec.decidedBy': '판정 근거',
    'logs.dec.declared': '구현 선언',
    'logs.dec.declaredYes': '선언된 기능으로 bypass',
    'logs.dec.reason': '사유',
    'logs.dec.stub': '적용된 stub',
    'logs.dec.plan': 'Plan revision',
    'logs.dec.rewrite': '경로 재작성',
    'logs.dec.causes': '원인',
    'logs.dec.transform': '변환',
    'logs.dec.noCauses': '원인 항목이 없습니다.',
    'logs.dec.legacy': '레거시 경로',
    'logs.val.none': '검증 위반이 없습니다.',
    'logs.val.skipped': '건너뜀',
    'logs.detail.loading': '이벤트를 불러오는 중…',
    'logs.filter.kind.rpcAll': 'JSON-RPC 전체 (호출 + 배치)',
    'logs.filter.kind.wsAll': 'WebSocket 전체 (연결 + 메시지)',
    'logs.filter.batchId': '배치',
    'logs.filter.connectionId': 'WS 연결',
    'logs.filter.clearOne': '{name} 필터 해제',
    'logs.tab.batch': '배치 요소',
    'logs.tab.timeline': '메시지 타임라인',
    'logs.tab.frameIn': '받은 프레임',
    'logs.tab.frameOut': '전달된 프레임',
    'logs.tab.messages': '메시지',
    'logs.tab.document': '문서',
    'logs.replay': '재전송 (Replay)',
    'logs.replay.running': '재전송 중…',
    'logs.replay.notRunning': '실행 중인 Run에서만 재전송할 수 있습니다',
    'logs.replay.done': '재전송 완료: 새 이벤트',
    'logs.replay.open': '새 이벤트 열기',
    'logs.replay.skipped': '재전송에서 제외된 헤더 ({n})',
    'logs.replay.none': '제외된 헤더 없음',
    'logs.replay.of': '재전송',
    'logs.replay.original': '원본 이벤트 열기',
    'logs.badge.h2': 'HTTP/2',
    'logs.badge.h2.title': 'HTTP/2 요청 (h2c 또는 TLS ALPN)',
    'logs.badge.tls': 'TLS',
    'logs.badge.tls.title': 'TLS {mode} · SNI {sni} · {version}',
    'logs.badge.replica': '레플리카 {n}',
    'logs.badge.replica.title': '이 요청을 처리한 Target 레플리카 {n} ({host})',
    'logs.badge.load': '부하',
    'logs.badge.load.title': '부하 시험 요청 (리포트 {id})',
    'logs.badge.external': '외부',
    'logs.badge.external.title': '외부 egress: {host}',
    'logs.badge.blocked': '차단됨',
    'logs.badge.blocked.title': '외부 egress가 허용 목록에 없어 차단됨',
    'logs.badge.privateBlocked': '사설 주소 차단',
    'logs.badge.privateBlocked.title': '사설 주소로 향하는 외부 egress가 차단됨 (egressAllowPrivate)',
    'logs.badge.handshake': 'TLS 핸드셰이크 실패',
    'logs.field.httpVersion': 'HTTP 버전',
    'logs.field.tls': 'TLS',
    'logs.field.tlsSni': 'TLS SNI',
    'logs.field.tlsVersion': 'TLS 버전',
    'logs.field.tlsMode': 'TLS 모드',
    'logs.field.replica': 'Target 레플리카',
    'logs.field.load': '부하 리포트',
    'logs.field.external': '외부 호스트',
    'logs.tcpmsg.title': '디코딩된 메시지 {n}개',
    'logs.tcpmsg.empty': '이 연결의 디코딩된 메시지가 없습니다.',
    'logs.tcpmsg.loading': '메시지를 불러오는 중…',
    'logs.tcpmsg.more': '더 보기',
    'logs.tcpmsg.in': '요청 (클라이언트 → 서버)',
    'logs.tcpmsg.out': '푸시 (서버 → 클라이언트)',
    'logs.tcpmsg.seq': '순번',
    'logs.tcpmsg.dir': '메시지 방향',
    'logs.tcpmsg.command': '명령',
    'logs.tcpmsg.summary': '요약',
    'logs.tcpmsg.rows': '행 수',
    'logs.tcpmsg.error': '메시지 오류',
    'logs.tcpmsg.connection': '소속 연결 보기',
    'logs.tcpmsg.decoder': '디코더',
    'logs.batch.title': '배치 요소 {n}개',
    'logs.batch.root': 'JSON-RPC 배치',
    'logs.batch.notification': '알림 (응답 없음)',
    'logs.batch.open': '이벤트 열기',
    'logs.batch.empty': '이 배치의 요소 이벤트가 없습니다.',
    'logs.batch.loading': '배치 요소를 불러오는 중…',
    'logs.batch.inTable': '요소를 표에서 보기',
    'logs.batch.invalid': '잘못된 요소',
    'logs.rel.batch': '소속 배치 보기',
    'logs.rel.connection': '소속 연결 보기',
    'logs.ws.state': '연결 상태',
    'logs.ws.open': '열림',
    'logs.ws.closed': '닫힘',
    'logs.ws.closeCode': '종료 코드',
    'logs.ws.closeReason': '종료 사유',
    'logs.ws.subprotocol': '서브프로토콜',
    'logs.ws.messagesIn': '받은 메시지 (클라이언트 → 서버)',
    'logs.ws.messagesOut': '보낸 메시지 (서버 → 클라이언트)',
    'logs.ws.dir.client': '클라이언트 → 서버',
    'logs.ws.dir.server': '서버 → 클라이언트',
    'logs.ws.timeline': '메시지 {n}건',
    'logs.ws.empty': '이 연결의 메시지 이벤트가 없습니다.',
    'logs.ws.loading': '타임라인을 불러오는 중…',
    'logs.ws.more': '더 불러오기',
    'logs.ws.transform': '변환 {n}',
    'logs.ws.message': '메시지',
    'logs.ws.inTable': '메시지를 표에서 보기',
    'logs.rpc.id': 'RPC id',
    'logs.rpc.error': 'RPC 오류',
    'logs.tf.path': '경로',
    'logs.tf.action': '동작',
    'logs.tf.from': '변환 전',
    'logs.tf.to': '변환 후',
  },
  en: {
    'logs.runLabel': 'Run',
    'logs.filter.service': 'Service',
    'logs.filter.direction': 'Direction',
    'logs.filter.decision': 'Decision',
    'logs.filter.kind': 'Kind',
    'logs.filter.status': 'Status (e.g. 5xx, 400-499)',
    'logs.filter.op': 'Operation',
    'logs.filter.trace': 'Trace ID',
    'logs.filter.from': 'From',
    'logs.filter.to': 'To',
    'logs.filter.violations': 'Violations only',
    'logs.filter.system': 'Show system events',
    'logs.filter.all': 'All',
    'logs.filter.reset': 'Reset filters',
    'logs.col.time': 'Time',
    'logs.col.direction': 'Dir',
    'logs.col.peer': 'From → To',
    'logs.col.op': 'Operation',
    'logs.col.decision': 'Decision',
    'logs.col.status': 'Status',
    'logs.col.latency': 'Latency',
    'logs.col.size': 'Size',
    'logs.live': 'Live tail',
    'logs.live.paused': 'Paused (new events are buffered)',
    'logs.newRows': '{n} new',
    'logs.loadingMore': 'Loading more…',
    'logs.count': '{n} shown',
    'logs.search.placeholder': 'Search body text',
    'logs.search.run': 'Search',
    'logs.search.clear': 'Clear search',
    'logs.search.limit': 'Body search requires a time range of at most 1 hour. Narrow From/To to within 1 hour. (Leave them empty to search the last hour.)',
    'logs.search.mode': 'Search results: "{q}" ({from} ~ {to})',
    'logs.search.truncated': 'The scan limit was reached; results may be partial.',
    'logs.export': 'Export',
    'logs.export.ndjson': 'NDJSON',
    'logs.export.har': 'HAR',
    'logs.drawer.title': 'Event detail',
    'logs.tab.overview': 'Overview',
    'logs.tab.request': 'Request',
    'logs.tab.response': 'Response',
    'logs.tab.decision': 'Decision',
    'logs.tab.validation': 'Validation',
    'logs.tab.raw': 'Raw',
    'logs.curl': 'Copy as curl',
    'logs.field.id': 'Event ID',
    'logs.field.trace': 'Trace',
    'logs.field.span': 'Span',
    'logs.field.parentSpan': 'Parent span',
    'logs.field.service': 'Service',
    'logs.field.kind': 'Kind',
    'logs.field.direction': 'Direction',
    'logs.field.peer': 'Peer',
    'logs.field.ts': 'Started',
    'logs.field.endTs': 'Ended',
    'logs.field.total': 'Total time',
    'logs.field.upstream': 'Upstream',
    'logs.field.simDelay': 'Simulated delay',
    'logs.field.error': 'Error',
    'logs.field.phase': 'Phase',
    'logs.field.conformance': 'Conformance run',
    'logs.trace.filter': 'Filter by this traceId',
    'logs.trace.open': 'Trace',
    'logs.tcp.bytesIn': 'Bytes in',
    'logs.tcp.bytesOut': 'Bytes out',
    'logs.tcp.duration': 'Duration',
    'logs.tcp.close': 'Close reason',
    'logs.body.json': 'JSON tree',
    'logs.body.pretty': 'Pretty',
    'logs.body.raw': 'Raw',
    'logs.body.none': 'No body',
    'logs.body.truncated': 'The body was truncated.',
    'logs.body.download': 'Download full body',
    'logs.body.full.badge': 'Content captured',
    'logs.body.full.stored': 'The full body is stored ({size}).',
    'logs.body.full.pending': 'The full body is still being uploaded. It can be downloaded once the upload completes.',
    'logs.body.full.sampledOut': 'This event was left out of body sampling, so no body was stored (only the sizes are kept).',
    'logs.body.full.dropped': 'The full body could not be stored ({reason}).',
    'logs.tab.payload': 'Payload',
    'logs.tcp.in': 'In (client to server)',
    'logs.tcp.out': 'Out (server to client)',
    'logs.tcp.truncated': 'The payload was cut at the capture limit.',
    'logs.tcp.dropped': 'The payload could not be stored ({reason}).',
    'logs.tcp.empty': 'No payload in this direction.',
    'logs.tcp.loading': 'Loading payload…',
    'logs.tcp.loadError': 'Could not load the payload.',
    'logs.tcp.chunks': 'Chunk timeline ({n})',
    'logs.tcp.chunkRange': 'offset {from}-{to}',
    'logs.tcp.more': 'Show more',
    'logs.tcp.shown': '{shown} / {total} bytes shown',
    'logs.headers': 'Headers',
    'logs.body': 'Body',
    'logs.headers.none': 'No headers',
    'logs.dec.classification': 'Classification',
    'logs.dec.decision': 'Decision',
    'logs.dec.decidedBy': 'Decided by',
    'logs.dec.declared': 'Declared',
    'logs.dec.declaredYes': 'Bypassed as a declared feature',
    'logs.dec.reason': 'Reason',
    'logs.dec.stub': 'Applied stub',
    'logs.dec.plan': 'Plan revision',
    'logs.dec.rewrite': 'Path rewrite',
    'logs.dec.causes': 'Causes',
    'logs.dec.transform': 'Transform',
    'logs.dec.noCauses': 'No causes.',
    'logs.dec.legacy': 'Legacy path',
    'logs.val.none': 'No violations.',
    'logs.val.skipped': 'skipped',
    'logs.detail.loading': 'Loading event…',
    'logs.filter.kind.rpcAll': 'All JSON-RPC (calls + batches)',
    'logs.filter.kind.wsAll': 'All WebSocket (connections + messages)',
    'logs.filter.batchId': 'Batch',
    'logs.filter.connectionId': 'WS connection',
    'logs.filter.clearOne': 'Clear the {name} filter',
    'logs.tab.batch': 'Batch elements',
    'logs.tab.timeline': 'Message timeline',
    'logs.tab.frameIn': 'Received frame',
    'logs.tab.frameOut': 'Forwarded frame',
    'logs.tab.messages': 'Messages',
    'logs.tab.document': 'Document',
    'logs.replay': 'Replay',
    'logs.replay.running': 'Replaying…',
    'logs.replay.notRunning': 'Replay is only available while the run is running',
    'logs.replay.done': 'Replayed: new event',
    'logs.replay.open': 'Open new event',
    'logs.replay.skipped': 'Headers left out of the replay ({n})',
    'logs.replay.none': 'No headers were left out',
    'logs.replay.of': 'replay',
    'logs.replay.original': 'Open original event',
    'logs.badge.h2': 'HTTP/2',
    'logs.badge.h2.title': 'HTTP/2 request (h2c or TLS ALPN)',
    'logs.badge.tls': 'TLS',
    'logs.badge.tls.title': 'TLS {mode} · SNI {sni} · {version}',
    'logs.badge.replica': 'replica {n}',
    'logs.badge.replica.title': 'Target replica {n} served this request ({host})',
    'logs.badge.load': 'load',
    'logs.badge.load.title': 'Load test request (report {id})',
    'logs.badge.external': 'external',
    'logs.badge.external.title': 'External egress: {host}',
    'logs.badge.blocked': 'blocked',
    'logs.badge.blocked.title': 'External egress blocked: not in the allow list',
    'logs.badge.privateBlocked': 'private blocked',
    'logs.badge.privateBlocked.title': 'External egress to a private address was blocked (egressAllowPrivate)',
    'logs.badge.handshake': 'TLS handshake failed',
    'logs.field.httpVersion': 'HTTP version',
    'logs.field.tls': 'TLS',
    'logs.field.tlsSni': 'TLS SNI',
    'logs.field.tlsVersion': 'TLS version',
    'logs.field.tlsMode': 'TLS mode',
    'logs.field.replica': 'Target replica',
    'logs.field.load': 'Load report',
    'logs.field.external': 'External host',
    'logs.tcpmsg.title': '{n} decoded messages',
    'logs.tcpmsg.empty': 'This connection has no decoded messages.',
    'logs.tcpmsg.loading': 'Loading messages…',
    'logs.tcpmsg.more': 'Show more',
    'logs.tcpmsg.in': 'Request (client to server)',
    'logs.tcpmsg.out': 'Push (server to client)',
    'logs.tcpmsg.seq': 'Sequence',
    'logs.tcpmsg.dir': 'Message direction',
    'logs.tcpmsg.command': 'Command',
    'logs.tcpmsg.summary': 'Summary',
    'logs.tcpmsg.rows': 'Rows',
    'logs.tcpmsg.error': 'Message error',
    'logs.tcpmsg.connection': 'Show connection',
    'logs.tcpmsg.decoder': 'Decoder',
    'logs.batch.title': '{n} batch elements',
    'logs.batch.root': 'JSON-RPC batch',
    'logs.batch.notification': 'notification (no response)',
    'logs.batch.open': 'Open event',
    'logs.batch.empty': 'No element events for this batch.',
    'logs.batch.loading': 'Loading batch elements…',
    'logs.batch.inTable': 'Show elements in the table',
    'logs.batch.invalid': 'invalid element',
    'logs.rel.batch': 'Open the batch',
    'logs.rel.connection': 'Open the connection',
    'logs.ws.state': 'Connection state',
    'logs.ws.open': 'open',
    'logs.ws.closed': 'closed',
    'logs.ws.closeCode': 'Close code',
    'logs.ws.closeReason': 'Close reason',
    'logs.ws.subprotocol': 'Subprotocol',
    'logs.ws.messagesIn': 'Messages in (client → server)',
    'logs.ws.messagesOut': 'Messages out (server → client)',
    'logs.ws.dir.client': 'client → server',
    'logs.ws.dir.server': 'server → client',
    'logs.ws.timeline': '{n} messages',
    'logs.ws.empty': 'No message events for this connection.',
    'logs.ws.loading': 'Loading the timeline…',
    'logs.ws.more': 'Load more',
    'logs.ws.transform': 'transform {n}',
    'logs.ws.message': 'Message',
    'logs.ws.inTable': 'Show messages in the table',
    'logs.rpc.id': 'RPC id',
    'logs.rpc.error': 'RPC error',
    'logs.tf.path': 'Path',
    'logs.tf.action': 'Action',
    'logs.tf.from': 'From',
    'logs.tf.to': 'To',
  },
};
addMessages(messages);

const FILTER_KEYS = ['service', 'direction', 'decision', 'kind', 'status', 'op', 'trace', 'from', 'to', 'violations', 'system', 'batchId', 'connectionId'];
const DECISIONS = ['bypass', 'simulate', 'reject', 'adapt', 'passthrough'];
const KINDS = ['http', 'jsonrpc', 'jsonrpc-batch', 'ws-connection', 'ws-message', 'tcp', 'tcp-message', 'dns'];
/** Grouped kind filters (the server accepts a comma list of kinds). */
const KIND_GROUPS = [['jsonrpc,jsonrpc-batch', 'logs.filter.kind.rpcAll'], ['ws-connection,ws-message', 'logs.filter.kind.wsAll']];
/** Short protocol tag shown before the operation key in the table. */
const KIND_TAGS = { jsonrpc: 'RPC', 'jsonrpc-batch': 'RPC[]', 'ws-connection': 'WS', 'ws-message': 'WS', tcp: 'TCP', 'tcp-message': 'TCP', dns: 'DNS' };
const ID_FILTERS = [['batchId', 'logs.filter.batchId'], ['connectionId', 'logs.filter.connectionId']];
const PAGE_SIZE = 100;
const RELATED_LIMIT = 500;
const TL_ROW_H = 32;
const MAX_ROWS = 5000;
const SEARCH_MAX_MS = 3600 * 1000;
const ROW_H = 30;

// ---- hash query helpers ----

function readHashQuery() {
  const raw = window.location.hash.replace(/^#/, '');
  const i = raw.indexOf('?');
  const params = new URLSearchParams(i >= 0 ? raw.slice(i + 1) : '');
  const out = {};
  for (const k of [...FILTER_KEYS, 'q']) {
    const v = params.get(k);
    if (v) out[k] = v;
  }
  return out;
}

/** Event id of a `?event=<id>` hash query (links from the trace page); opens the drawer. */
function readHashEvent() {
  const raw = window.location.hash.replace(/^#/, '');
  const i = raw.indexOf('?');
  return (i >= 0 && new URLSearchParams(raw.slice(i + 1)).get('event')) || null;
}

function writeHashQuery(runId, state) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(state)) if (v) params.set(k, v);
  const qs = params.toString();
  const next = `#/runs/${encodeURIComponent(runId)}/logs${qs ? `?${qs}` : ''}`;
  if (window.location.hash !== next) window.history.replaceState(null, '', next);
}

/** Filters given as a prop (embedded mode): only the known filter keys with a non-empty string value. */
function pickFilters(src) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  for (const k of [...FILTER_KEYS, 'q']) {
    const v = src[k];
    if (v !== undefined && v !== null && v !== '' && v !== false) out[k] = v === true ? 'true' : String(v);
  }
  return out;
}

/**
 * Filter state of the page. Normally kept in the URL hash (`#/runs/:id/logs?service=...`, replaceState); with
 * `embedded` it lives in component state only, seeded from `initial`, and the hash is never read or written.
 */
function useHashQuery(runId, embedded = false, initial = undefined) {
  const [state, setState] = useState(() => (embedded ? pickFilters(initial) : readHashQuery()));
  useEffect(() => {
    if (embedded) return undefined;
    const onChange = () => setState(readHashQuery());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, [embedded]);
  const update = useCallback((patch) => {
    setState((prev) => {
      const next = { ...prev };
      for (const [k, v] of Object.entries(patch)) {
        if (v === '' || v === null || v === undefined || v === false) delete next[k];
        else next[k] = v === true ? 'true' : v;
      }
      if (!embedded) writeHashQuery(runId, next);
      return next;
    });
  }, [runId, embedded]);
  const reset = useCallback(() => {
    if (!embedded) writeHashQuery(runId, {});
    setState({});
  }, [runId, embedded]);
  return [state, update, reset];
}

// ---- formatting ----

function fmtTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}
function fmtDateTime(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(getLanguage() === 'ko' ? 'ko-KR' : 'en-US');
}
function fmtMs(ms) {
  if (ms === null || ms === undefined || Number.isNaN(Number(ms))) return '—';
  const n = Number(ms);
  return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n * 10) / 10} ms`;
}
function fmtSize(b) {
  if (b === null || b === undefined || Number.isNaN(Number(b))) return '—';
  const n = Number(b);
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fromLocalInput(v) {
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}
function statusClass(s) {
  return Number.isInteger(s) && s >= 101 && s < 600 ? `status-${Math.floor(s / 100)}xx` : '';
}
/** Any server value as display text (objects as JSON; never a React element/object child). */
function txt(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
/** JSON text of a transform value (undefined -> empty). */
function jsonText(v) {
  if (v === undefined) return '';
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
function kindList(spec) {
  return String(spec || '').split(',').map((x) => x.trim()).filter(Boolean);
}
function rpcErrorText(err) {
  if (!err || typeof err !== 'object') return txt(err);
  return `${txt(err.code) ?? ''}${err.message !== undefined ? `: ${txt(err.message)}` : ''}`;
}

/**
 * Operation label of an event of any protocol: REST "METHOD /path", JSON-RPC method, WebSocket
 * "<channel> › <message>" / channel address; falls back to the request line.
 */
export function operationLabel(e) {
  if (!e) return '';
  if (e.operationKey) return txt(e.operationKey);
  const req = e.request || {};
  if (e.kind === 'ws-message') return `${txt(req.path) ?? ''} › ${txt(req.wsMessage) ?? '?'}`;
  if (e.kind === 'jsonrpc-batch') return `batch ${txt(req.path) ?? ''}`.trim();
  if (e.kind === 'tcp-message') {
    const m = e.tcpMessage || {};
    const cmd = txt(m.command) ?? '?';
    return m.summary ? `${cmd} · ${txt(m.summary)}` : cmd;
  }
  return req.method ? `${txt(req.method)} ${txt(req.path) ?? ''}` : '';
}

/** Normalizes a list item, detail event or SSE sample into a table row. */
function toRow(e) {
  const tcp = e.tcp;
  const size = tcp ? (tcp.bytesIn ?? 0) + (tcp.bytesOut ?? 0) : e.response?.bodySize ?? null;
  return {
    id: e._id ?? e.id,
    ts: e.ts,
    direction: e.direction,
    from: e.peer?.from ?? '',
    to: e.peer?.to ?? '',
    op: operationLabel(e),
    wsDirection: e.request?.wsDirection ?? null,
    phase: e.phase ?? null,
    decision: e.decision,
    status: e.response?.status ?? e.status ?? null,
    latency: e.timing?.totalMs ?? e.latencyMs ?? null,
    size,
    kind: e.kind,
    system: !!e.system,
    serviceId: e.serviceId,
    replayOf: e.replayOf ? String(e.replayOf) : null,
    badges: eventBadgesOf(e),
  };
}

const EXTERNAL_PREFIX = 'external:';
const ERROR_BADGES = { 'egress-blocked': 'blocked', 'egress-private-blocked': 'privateBlocked', 'tls-handshake-failed': 'handshake' };

/** M4 badge data of an event (docs/m4-contracts.md §G): http.version 2, tls, target.replica, load, external egress. */
function eventBadgesOf(e) {
  const tls = e.tls && typeof e.tls === 'object' ? e.tls : null;
  const to = typeof e.peer?.to === 'string' ? e.peer.to : '';
  const code = typeof e.error?.code === 'string' ? e.error.code : null;
  return {
    h2: txt(e.http?.version) === '2',
    tls: tls ? { mode: txt(tls.mode), sni: txt(tls.sni), version: txt(tls.version) } : null,
    replica: Number.isInteger(e.target?.replica) ? { n: e.target.replica, host: txt(e.target.host) } : null,
    load: e.load && typeof e.load === 'object' ? { id: txt(e.load.reportId) } : null,
    external: to.startsWith(EXTERNAL_PREFIX) ? to.slice(EXTERNAL_PREFIX.length) : null,
    error: code && ERROR_BADGES[code] ? ERROR_BADGES[code] : null,
  };
}

/** Small pills for the M4 event fields; `suffix` distinguishes the drawer ('-event') from the table rows. */
function EventBadges({ badges, suffix = '' }) {
  if (!badges || !(badges.h2 || badges.tls || badges.replica || badges.load || badges.external || badges.error)) return null;
  const id = (n) => `badge-${n}${suffix}`;
  return (
    <span className="tl-badges" style={{ marginLeft: 6, gap: 4 }}>
      {badges.h2 && <span className="tl-badge logs-badge logs-badge-h2" style={{ color: 'var(--accent)' }} data-testid={id('h2')} title={t('logs.badge.h2.title')}>{t('logs.badge.h2')}</span>}
      {badges.tls && (
        <span
          className="tl-badge logs-badge logs-badge-tls" style={{ color: 'var(--ok)' }}
          data-testid={id('tls')}
          title={t('logs.badge.tls.title', { mode: badges.tls.mode ?? '—', sni: badges.tls.sni ?? '—', version: badges.tls.version ?? '—' })}
        >
          {t('logs.badge.tls')}{badges.tls.sni ? ` ${badges.tls.sni}` : ''}
        </span>
      )}
      {badges.replica && (
        <span
          className="tl-badge logs-badge logs-badge-replica" style={{ color: 'var(--accent)' }}
          data-testid={id('replica')}
          title={t('logs.badge.replica.title', { n: badges.replica.n, host: badges.replica.host ?? '—' })}
        >
          {t('logs.badge.replica', { n: badges.replica.n })}
        </span>
      )}
      {badges.load && <span className="tl-badge logs-badge logs-badge-load" style={{ color: 'var(--muted)' }} data-testid={id('load')} title={t('logs.badge.load.title', { id: badges.load.id ?? '—' })}>{t('logs.badge.load')}</span>}
      {badges.external && (
        <span className="tl-badge logs-badge logs-badge-external" style={{ color: 'var(--warn)' }} data-testid={id('external')} title={t('logs.badge.external.title', { host: badges.external })}>
          {t('logs.badge.external')}
        </span>
      )}
      {badges.error && (
        <span
          className="tl-badge tl-badge-err logs-badge"
          data-testid={id('error')}
          data-code={badges.error}
          title={t(`logs.badge.${badges.error}.title`) === `logs.badge.${badges.error}.title` ? undefined : t(`logs.badge.${badges.error}.title`)}
        >
          {t(`logs.badge.${badges.error}`)}
        </span>
      )}
    </span>
  );
}

function filterParams(f) {
  const q = {};
  for (const k of FILTER_KEYS) if (f[k]) q[k] = f[k];
  if (f.op) { q.op = f.op; }
  if (f.trace) { q.trace = f.trace; }
  return q;
}

/** Light client-side match of a stream sample against the active filters. */
function sampleMatches(row, f) {
  if (f.service && row.serviceId !== f.service) return false;
  if (f.direction && row.direction !== f.direction) return false;
  if (f.decision && row.decision !== f.decision) return false;
  if (f.kind && row.kind && !kindList(f.kind).includes(row.kind)) return false;
  if (f.op && row.op !== f.op) return false;
  if (f.violations === 'true') return false; // samples carry no validation info
  if (f.trace || f.batchId || f.connectionId) return false; // samples carry no trace/batch/connection ids
  if (f.status) {
    const s = row.status;
    let m = /^([1-5])xx$/i.exec(f.status);
    if (m) return s >= Number(m[1]) * 100 && s < Number(m[1]) * 100 + 100;
    m = /^(\d{3})-(\d{3})$/.exec(f.status);
    if (m) return s >= Number(m[1]) && s <= Number(m[2]);
    return String(s) === f.status;
  }
  return true;
}

// ---- main page ----

/**
 * Traffic log explorer of a run (#/runs/:runId/logs?<filters>).
 * `embedded` (container topology dialog): filters live in component state seeded from `initialFilters`
 * (e.g. { service }), the URL hash is never read or written, and the event drawer stacks above the host dialog.
 */
export default function LogsPage({ runId, embedded = false, initialFilters }) {
  useLang();
  const [filters, updateFilters, resetFilters] = useHashQuery(runId, embedded, initialFilters);
  const [rows, setRows] = useState([]);
  const [cursor, setCursor] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [live, setLive] = useState(true);
  const [buffered, setBuffered] = useState([]);
  const [selectedId, setSelectedId] = useState(() => (embedded ? null : readHashEvent()));
  const [searchText, setSearchText] = useState(filters.q || '');
  const [searchInfo, setSearchInfo] = useState(null); // { q, from, to, truncated }
  const [searchError, setSearchError] = useState(null);
  const [reloadTick, setReloadTick] = useState(0);
  const scrollRef = useRef(null);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const liveRef = useRef(live);
  liveRef.current = live;
  const searchActive = !!searchInfo;

  const filterKey = JSON.stringify(filterParams(filters));

  // Load the first page whenever filters change (not in search mode).
  useEffect(() => {
    if (searchActive) return undefined;
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    setBuffered([]);
    apiGet(`/runs/${encodeURIComponent(runId)}/events`, { ...filterParams(filtersRef.current), limit: PAGE_SIZE }, { signal: ac.signal })
      .then((r) => {
        setRows((r.items || []).map(toRow));
        setCursor(r.nextCursor || null);
        setLoading(false);
      })
      .catch((err) => {
        if (err.name === 'AbortError') return;
        setError(err);
        setLoading(false);
      });
    return () => ac.abort();
  }, [runId, filterKey, searchActive, reloadTick]);

  const loadMore = useCallback(() => {
    if (!cursor || loading || searchActive) return;
    setLoading(true);
    apiGet(`/runs/${encodeURIComponent(runId)}/events`, { ...filterParams(filtersRef.current), limit: PAGE_SIZE, cursor })
      .then((r) => {
        setRows((prev) => {
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...(r.items || []).map(toRow).filter((x) => !seen.has(x.id))];
        });
        setCursor(r.nextCursor || null);
        setLoading(false);
      })
      .catch((err) => {
        setError(err);
        setLoading(false);
      });
  }, [cursor, loading, runId, searchActive]);

  // Live tail via the run stream.
  useEffect(() => {
    if (searchActive) return undefined;
    return openStream(runId, {
      'event.sample': (sample) => {
        if (!sample || typeof sample !== 'object') return;
        const row = toRow(sample);
        const f = filtersRef.current;
        if ((f.system !== 'true' && row.system) || !sampleMatches(row, f)) return;
        if (f.to) return;
        const apply = (list) => {
          const idx = list.findIndex((x) => x.id === row.id);
          if (idx >= 0) {
            const copy = list.slice();
            copy[idx] = { ...copy[idx], ...row };
            return copy;
          }
          return [row, ...list];
        };
        if (liveRef.current) setRows((prev) => apply(prev).slice(0, MAX_ROWS));
        else setBuffered((prev) => apply(prev).slice(0, MAX_ROWS));
      },
    });
  }, [runId, searchActive]);

  const flushBuffered = () => {
    setRows((prev) => {
      const seen = new Set(buffered.map((x) => x.id));
      return [...buffered, ...prev.filter((x) => !seen.has(x.id))].slice(0, MAX_ROWS);
    });
    setBuffered([]);
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const toggleLive = () => {
    if (!live && buffered.length) flushBuffered();
    setLive(!live);
  };

  // Body text search.
  const runSearch = async () => {
    const q = searchText.trim();
    if (!q) return;
    setSearchError(null);
    const now = Date.now();
    const to = filters.to ? new Date(filters.to).getTime() : now;
    const from = filters.from ? new Date(filters.from).getTime() : to - SEARCH_MAX_MS;
    if (!(to >= from) || to - from > SEARCH_MAX_MS) {
      setSearchError({ message: t('logs.search.limit') });
      return;
    }
    setLoading(true);
    try {
      const r = await apiGet(`/runs/${encodeURIComponent(runId)}/events/search`, {
        ...filterParams(filters),
        q,
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
      });
      setRows((r.items || []).map(toRow));
      setCursor(null);
      setBuffered([]);
      setSearchInfo({ q, from: new Date(from).toISOString(), to: new Date(to).toISOString(), truncated: !!r.truncated });
    } catch (err) {
      setSearchError(err.code === 'search-range' ? { message: t('logs.search.limit') } : err);
    } finally {
      setLoading(false);
    }
  };
  const clearSearch = () => {
    setSearchInfo(null);
    setSearchError(null);
    setSearchText('');
  };

  // Virtualizer.
  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 12,
  });
  const items = virt.getVirtualItems();
  useEffect(() => {
    const last = items[items.length - 1];
    if (last && last.index >= rows.length - 15) loadMore();
  }, [items, rows.length, loadMore]);

  const set = (k) => (e) => updateFilters({ [k]: e.target.value });
  const exportQuery = new URLSearchParams(filterParams(filters)).toString();
  const exportHref = (format) =>
    `/api/sim/runs/${encodeURIComponent(runId)}/events/export?format=${format}${exportQuery ? `&${exportQuery}` : ''}`;
  const hasFilter = Object.keys(filterParams(filters)).length > 0;

  return (
    <section className={`page logs-page${embedded ? ' logs-embedded' : ''}`} data-embedded={embedded ? 'true' : undefined}>
      {!embedded && <h1 className="page-title">{t('logs.title')} <span className="muted mono" style={{ fontSize: 13 }}>{runId}</span></h1>}

      <div className="logs-filters">
        <label>{t('logs.filter.service')}
          <input className="input" value={filters.service || ''} onChange={set('service')} />
        </label>
        <label>{t('logs.filter.direction')}
          <select className="input" value={filters.direction || ''} onChange={set('direction')}>
            <option value="">{t('logs.filter.all')}</option>
            <option value="ingress">ingress</option>
            <option value="egress">egress</option>
          </select>
        </label>
        <label>{t('logs.filter.decision')}
          <select className="input" value={filters.decision || ''} onChange={set('decision')}>
            <option value="">{t('logs.filter.all')}</option>
            {DECISIONS.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
        <label>{t('logs.filter.kind')}
          <select className="input" value={filters.kind || ''} onChange={set('kind')}>
            <option value="">{t('logs.filter.all')}</option>
            {KIND_GROUPS.map(([v, key]) => <option key={v} value={v}>{t(key)}</option>)}
            {KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
            {filters.kind && !KINDS.includes(filters.kind) && !KIND_GROUPS.some(([v]) => v === filters.kind) && (
              <option value={filters.kind}>{filters.kind}</option>
            )}
          </select>
        </label>
        <label>{t('logs.filter.status')}
          <input className="input" value={filters.status || ''} onChange={set('status')} placeholder="5xx" />
        </label>
        <label>{t('logs.filter.op')}
          <input className="input" value={filters.op || ''} onChange={set('op')} placeholder="GET /products/{productId}" />
        </label>
        <label>{t('logs.filter.trace')}
          <input className="input mono" value={filters.trace || ''} onChange={set('trace')} />
        </label>
        <label>{t('logs.filter.from')}
          <input className="input" type="datetime-local" step="1" value={toLocalInput(filters.from)}
            onChange={(e) => updateFilters({ from: fromLocalInput(e.target.value) })} />
        </label>
        <label>{t('logs.filter.to')}
          <input className="input" type="datetime-local" step="1" value={toLocalInput(filters.to)}
            onChange={(e) => updateFilters({ to: fromLocalInput(e.target.value) })} />
        </label>
        <label className="check">
          <input type="checkbox" checked={filters.violations === 'true'}
            onChange={(e) => updateFilters({ violations: e.target.checked })} />
          {t('logs.filter.violations')}
        </label>
        <label className="check">
          <input type="checkbox" checked={filters.system === 'true'}
            onChange={(e) => updateFilters({ system: e.target.checked })} />
          {t('logs.filter.system')}
        </label>
        <div>
          <button type="button" className="btn btn-sm" onClick={resetFilters} disabled={!hasFilter}>
            {t('logs.filter.reset')}
          </button>
        </div>
      </div>

      {ID_FILTERS.some(([k]) => filters[k]) && (
        <div className="logs-chips">
          {ID_FILTERS.filter(([k]) => filters[k]).map(([k, key]) => (
            <span key={k} className="logs-chip">
              <span className="muted">{t(key)}:</span> <span className="mono">{filters[k]}</span>
              <button type="button" className="logs-chip-x" aria-label={t('logs.filter.clearOne', { name: t(key) })}
                title={t('logs.filter.clearOne', { name: t(key) })} onClick={() => updateFilters({ [k]: '' })}>×</button>
            </span>
          ))}
        </div>
      )}

      <div className="logs-search">
        <input className="input" value={searchText} placeholder={t('logs.search.placeholder')}
          onChange={(e) => setSearchText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && runSearch()} />
        <button type="button" className="btn" onClick={runSearch} disabled={!searchText.trim()}>{t('logs.search.run')}</button>
        {searchActive && <button type="button" className="btn" onClick={clearSearch}>{t('logs.search.clear')}</button>}
      </div>
      <div className="logs-note">{t('logs.search.limit')}</div>
      {searchError && <ErrorBanner error={searchError} />}
      {searchInfo && (
        <div className="logs-note">
          {t('logs.search.mode', { q: searchInfo.q, from: fmtDateTime(searchInfo.from), to: fmtDateTime(searchInfo.to) })}
          {searchInfo.truncated && <span className="warn"> {t('logs.search.truncated')}</span>}
        </div>
      )}

      <div className="toolbar">
        <button type="button" className={`btn${live && !searchActive ? ' btn-primary' : ''}`} onClick={toggleLive}
          disabled={searchActive} aria-pressed={live}>
          <span className={`logs-live-dot${live && !searchActive ? ' on' : ''}`} />{t('logs.live')}
        </button>
        {!live && !searchActive && <span className="logs-note">{t('logs.live.paused')}</span>}
        <span className="spacer" />
        <span className="muted">{t('logs.count', { n: rows.length })}</span>
        <span className="muted">{t('logs.export')}:</span>
        <a className="btn btn-sm" href={exportHref('ndjson')} download>{t('logs.export.ndjson')}</a>
        <a className="btn btn-sm" href={exportHref('har')} download>{t('logs.export.har')}</a>
      </div>

      <ErrorBanner error={error} onRetry={() => setReloadTick((n) => n + 1)} />

      {buffered.length > 0 && !live && (
        <button type="button" className="btn btn-primary btn-sm logs-newbtn" onClick={flushBuffered}>
          {t('logs.newRows', { n: buffered.length })}
        </button>
      )}

      <div className="logs-table" ref={scrollRef} style={{ height: embedded ? 'calc(90vh - 400px)' : 'calc(100vh - 360px)', minHeight: 280 }}>
        <div className="logs-grid logs-head">
          <span>{t('logs.col.time')}</span>
          <span>{t('logs.col.direction')}</span>
          <span>{t('logs.col.peer')}</span>
          <span>{t('logs.col.op')}</span>
          <span>{t('logs.col.decision')}</span>
          <span className="num">{t('logs.col.status')}</span>
          <span className="num">{t('logs.col.latency')}</span>
          <span className="num">{t('logs.col.size')}</span>
        </div>
        {rows.length === 0 && !loading && <div className="logs-empty">{t('common.empty')}</div>}
        <div style={{ height: virt.getTotalSize(), position: 'relative', minWidth: 980 }}>
          {items.map((vi) => {
            const r = rows[vi.index];
            if (!r) return null;
            return (
              <div
                key={r.id ?? vi.index}
                className={`logs-grid logs-row${r.id === selectedId ? ' selected' : ''}${r.system ? ' system' : ''}`}
                style={{ transform: `translateY(${vi.start}px)`, top: 0 }}
                onClick={() => setSelectedId(r.id)}
                data-event-id={r.id}
                data-kind={r.kind}
                role="row"
              >
                <span className="mono" title={fmtDateTime(r.ts)}>{fmtTime(r.ts)}</span>
                <span>{r.direction === 'egress' ? '↗ egress' : '↘ in'}</span>
                <span title={`${r.from} → ${r.to}`}>{r.from || '—'} → {r.to || '—'}</span>
                <span className="mono logs-op" title={r.op}>
                  {KIND_TAGS[r.kind] && (
                    <span className={`logs-kind logs-kind-${r.kind}`}>
                      {KIND_TAGS[r.kind]}{r.kind === 'ws-message' && r.wsDirection ? (r.wsDirection === 'server' ? ' ↓' : ' ↑') : ''}
                    </span>
                  )}
                  {r.op || '—'}
                  {r.replayOf && <span className="tl-badge logs-replay-badge" title={r.replayOf} data-testid="replay-badge">{t('logs.replay.of')}</span>}
                  <EventBadges badges={r.badges} />
                </span>
                <span>{r.decision ? <Pill value={r.decision}>{r.decision}</Pill> : '—'}</span>
                <span className={`num ${statusClass(r.status)}`}>{r.status ?? '—'}</span>
                <span className="num">{fmtMs(r.latency)}</span>
                <span className="num">{fmtSize(r.size)}</span>
              </div>
            );
          })}
        </div>
        {loading && <div className="logs-empty">{t('logs.loadingMore')}</div>}
      </div>

      <EventDrawer
        runId={runId}
        eventId={selectedId}
        onClose={() => setSelectedId(null)}
        onOpenEvent={(id) => setSelectedId(id)}
        onFilter={(patch) => {
          setSearchInfo(null);
          updateFilters(patch);
          setSelectedId(null);
        }}
        onFilterTrace={(trace) => {
          setSearchInfo(null);
          updateFilters({ trace });
          setSelectedId(null);
        }}
      />
    </section>
  );
}

// ---- event detail drawer ----

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function bodyToText(body) {
  if (body === undefined || body === null) return '';
  return typeof body === 'string' ? body : JSON.stringify(body);
}

/** Builds a curl command for an http event; masked header values stay as recorded. */
export function buildCurl(e) {
  const req = e.request || {};
  const hdrs = req.headers || {};
  const entries = Array.isArray(hdrs) ? hdrs.map((h) => [h.name, h.value]) : Object.entries(hdrs);
  const hostHeader = entries.find(([k]) => String(k).toLowerCase() === 'host')?.[1];
  const host = hostHeader || e.peer?.to || 'localhost';
  let q = req.query;
  if (q && typeof q === 'object') q = new URLSearchParams(q).toString();
  const url = `http://${host}${req.path || '/'}${q ? `?${String(q).replace(/^\?/, '')}` : ''}`;
  const parts = ['curl', '-X', req.method || 'GET', shellQuote(url)];
  for (const [k, v] of entries) {
    if (String(k).toLowerCase() === 'host') continue;
    parts.push('-H', shellQuote(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`));
  }
  const body = bodyToText(req.body);
  if (body) parts.push('--data-raw', shellQuote(body));
  return parts.join(' ');
}

function HeadersTable({ headers }) {
  const entries = Array.isArray(headers) ? headers.map((h) => [h.name, h.value]) : Object.entries(headers || {});
  if (!entries.length) return <div className="muted">{t('logs.headers.none')}</div>;
  return (
    <table className="hdrs">
      <tbody>
        {entries.map(([k, v], i) => (
          <tr key={`${k}-${i}`}>
            <td className="mono">{k}</td>
            <td className="mono">{Array.isArray(v) ? v.join(', ') : String(v)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function BodyView({ body, truncated, eventId, runId, part }) {
  const [mode, setMode] = useState('json');
  const text = bodyToText(body);
  let parsed;
  if (body !== undefined && body !== null) {
    if (typeof body === 'object') parsed = body;
    else {
      try {
        const p = JSON.parse(body);
        if (p !== null && typeof p === 'object') parsed = p;
      } catch {
        // not JSON
      }
    }
  }
  if (!text) return <div className="muted">{t('logs.body.none')}</div>;
  const effective = parsed === undefined && mode !== 'raw' ? 'raw' : mode;
  return (
    <div>
      <div className="seg" role="group">
        {[['json', 'logs.body.json'], ['pretty', 'logs.body.pretty'], ['raw', 'logs.body.raw']].map(([id, key]) => (
          <button key={id} type="button" className="btn btn-sm" aria-pressed={effective === id}
            disabled={id !== 'raw' && parsed === undefined} onClick={() => setMode(id)}>{t(key)}</button>
        ))}
        <CopyButton text={() => (parsed !== undefined ? JSON.stringify(parsed, null, 2) : text)} />
      </div>
      {effective === 'json' && <JsonView value={parsed} />}
      {effective === 'pretty' && <pre className="code">{JSON.stringify(parsed, null, 2)}</pre>}
      {effective === 'raw' && <pre className="code">{text}</pre>}
      {truncated && <div className="warn">{t('logs.body.truncated')}</div>}
    </div>
  );
}

function bodyUrl(runId, eventId, part) {
  return `/api/sim/runs/${encodeURIComponent(runId)}/events/${encodeURIComponent(eventId)}/body/${part}`;
}

/** Download button of one stored part; disabled with a hint while the upload is pending. */
function DownloadPart({ runId, eventId, part, bodyRef }) {
  if (bodyRef?.fileId) {
    return (
      <a className="btn btn-sm" data-testid={`download-${part}`} href={bodyUrl(runId, eventId, part)} download>
        {t('logs.body.download')}
      </a>
    );
  }
  if (bodyRef?.pending) {
    return (
      <span className="full-body-pending">
        <button type="button" className="btn btn-sm" data-testid={`download-${part}`} disabled title={t('logs.body.full.pending')}>
          {t('logs.body.download')}
        </button>
        <span className="muted" data-testid={`pending-${part}`}> {t('logs.body.full.pending')}</span>
      </span>
    );
  }
  return null;
}

/** Full-body status of one message part (stored / pending / dropped / sampled out). */
function FullBodyInfo({ e, side, runId }) {
  const m = e[side] || {};
  const part = side === 'request' ? 'request' : 'response';
  const ref = m.bodyRef;
  const dropped = typeof m.fullBodyDropped === 'string' ? m.fullBodyDropped : m.fullBodyDropped ? 'dropped' : null;
  if (!ref && !dropped && e.bodySampled !== false) return null;
  return (
    <div className="full-body" data-testid={`full-body-${part}`}>
      {ref?.fileId && (
        <>
          <span className="content-badge" data-testid="content-badge">{t('logs.body.full.badge')}</span>{' '}
          <span className="muted">{t('logs.body.full.stored', { size: fmtSize(ref.size) })}</span>{' '}
        </>
      )}
      <DownloadPart runId={runId} eventId={e._id} part={part} bodyRef={ref} />
      {dropped && <div className="warn" data-testid="full-body-dropped">{t('logs.body.full.dropped', { reason: dropped })}</div>}
      {!ref && e.bodySampled === false && <div className="muted" data-testid="sampled-out">{t('logs.body.full.sampledOut')}</div>}
    </div>
  );
}

function MessagePane({ side, e, runId }) {
  const m = e[side] || {};
  const part = side === 'request' ? 'request' : 'response';
  return (
    <div>
      {side === 'request' && (m.method || m.path) && (
        <div className="mono" style={{ marginBottom: 6 }}>{txt(m.method)} {txt(m.path)}{m.query ? `?${typeof m.query === 'string' ? m.query : new URLSearchParams(m.query)}` : ''}</div>
      )}
      {side === 'request' && e.kind === 'ws-message' && (
        <div style={{ marginBottom: 6 }}>
          <WsDirBadge dir={m.wsDirection} /> <span className="mono">{txt(m.wsMessage) ?? '—'}</span>
          {m.encoding ? <span className="muted"> · {txt(m.encoding)}</span> : null}
        </div>
      )}
      {side === 'request' && m.rpcId !== undefined && (
        <div className="muted" style={{ marginBottom: 6 }}>{t('logs.rpc.id')}: <span className="mono">{txt(m.rpcId) ?? 'null'}</span></div>
      )}
      {side === 'response' && m.status !== undefined && m.status !== null && (
        <div style={{ marginBottom: 6 }}><span className={statusClass(m.status)}>{txt(m.status)}</span>
          {m.rpcError && <span className="muted"> · RPC {rpcErrorText(m.rpcError)}</span>}</div>
      )}
      <h3>{t('logs.headers')}</h3>
      <HeadersTable headers={m.headers} />
      <h3>{t('logs.body')}{m.bodySize !== undefined ? ` (${fmtSize(m.bodySize)})` : ''}</h3>
      <BodyView body={m.body} truncated={m.truncated} eventId={e._id} runId={runId} part={part} />
      <FullBodyInfo e={e} side={side} runId={runId} />
    </div>
  );
}

const HEX_PAGE = 4096;

function hexRow(bytes, start) {
  const slice = bytes.subarray(start, start + 16);
  let hex = '';
  let ascii = '';
  for (let i = 0; i < 16; i += 1) {
    if (i < slice.length) {
      const b = slice[i];
      hex += b.toString(16).padStart(2, '0');
      ascii += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.';
    } else {
      hex += '  ';
    }
    hex += i === 7 ? '  ' : ' ';
  }
  return { offset: start.toString(16).padStart(8, '0'), hex, ascii };
}

/** Hex + ASCII dump of `bytes` (paged) with the rows of the highlighted chunk marked. */
function HexDump({ bytes, highlight }) {
  const [limit, setLimit] = useState(HEX_PAGE);
  const shown = Math.min(bytes.length, limit);
  const rows = [];
  for (let off = 0; off < shown; off += 16) rows.push(hexRow(bytes, off));
  return (
    <div>
      <div className="hex-dump" data-testid="hex-dump" role="group">
        {rows.map((r) => {
          const off = parseInt(r.offset, 16);
          const hit = highlight && off < highlight.to && off + 16 > highlight.from;
          return (
            <div key={r.offset} className={`hex-row${hit ? ' hit' : ''}`} data-offset={off}>
              <span className="hex-off">{r.offset}</span>
              <span className="hex-bytes">{r.hex}</span>
              <span className="hex-ascii">{r.ascii}</span>
            </div>
          );
        })}
      </div>
      {shown < bytes.length && (
        <div className="muted">
          {t('logs.tcp.shown', { shown, total: bytes.length })}{' '}
          <button type="button" className="btn btn-sm" onClick={() => setLimit((n) => n + HEX_PAGE)}>{t('logs.tcp.more')}</button>
        </div>
      )}
    </div>
  );
}

function decodeChunksHeader(h) {
  if (!h) return null;
  try {
    const list = JSON.parse(atob(h));
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/** One direction of a tcp payload: download, chunk timeline and hex/ASCII view of the stored bytes. */
function TcpDirection({ runId, e, dir }) {
  const part = dir === 'in' ? 'tcp-in' : 'tcp-out';
  const payload = e.tcp.payload;
  const ref = payload[dir];
  const droppedReason = payload[`${dir}Dropped`];
  const [bytes, setBytes] = useState(null);
  const [headerChunks, setHeaderChunks] = useState(null);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(null);
  const fileId = ref?.fileId;

  useEffect(() => {
    if (!fileId) return undefined;
    const ac = new AbortController();
    setBytes(null);
    setFailed(false);
    fetch(bodyUrl(runId, e._id, part), { signal: ac.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = new Uint8Array(await res.arrayBuffer());
        if (ac.signal.aborted) return;
        setHeaderChunks(decodeChunksHeader(res.headers.get('x-air-chunks')));
        setBytes(buf);
      })
      .catch((err) => err.name !== 'AbortError' && !ac.signal.aborted && setFailed(true));
    return () => ac.abort();
  }, [runId, e._id, part, fileId]);

  const chunks = Array.isArray(ref?.chunks) ? ref.chunks : headerChunks || [];
  const t0 = chunks.length ? Date.parse(chunks[0].ts) : 0;
  return (
    <section className="tcp-dir" data-testid={`tcp-${dir}`}>
      <h3>
        {t(dir === 'in' ? 'logs.tcp.in' : 'logs.tcp.out')}{ref ? ` (${fmtSize(ref.size)})` : ''}{' '}
        {fileId && <span className="content-badge" data-testid="content-badge">{t('logs.body.full.badge')}</span>}{' '}
        <DownloadPart runId={runId} eventId={e._id} part={part} bodyRef={ref} />
      </h3>
      {!ref && !droppedReason && <div className="muted">{t('logs.tcp.empty')}</div>}
      {droppedReason && <div className="warn">{t('logs.tcp.dropped', { reason: String(droppedReason) })}</div>}
      {fileId && !bytes && !failed && <div className="muted">{t('logs.tcp.loading')}</div>}
      {failed && <div className="warn">{t('logs.tcp.loadError')}</div>}
      {chunks.length > 0 && (
        <div className="tcp-chunks" data-testid={`chunks-${dir}`}>
          <div className="muted">{t('logs.tcp.chunks', { n: chunks.length })}</div>
          <ol>
            {chunks.map((c, i) => {
              const from = Number(c.offset) || 0;
              const to = from + (Number(c.length) || 0);
              const dt = Number.isNaN(Date.parse(c.ts)) ? null : Date.parse(c.ts) - t0;
              return (
                <li key={i}>
                  <button type="button" className="btn btn-sm tcp-chunk" aria-pressed={active === i}
                    data-offset={from} data-length={c.length}
                    onClick={() => setActive(active === i ? null : i)}>
                    #{i + 1} · {t('logs.tcp.chunkRange', { from, to })} · {fmtSize(c.length)}{dt !== null ? ` · +${fmtMs(dt)}` : ''}
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
      )}
      {bytes && (bytes.length
        ? <HexDump bytes={bytes} highlight={active !== null && chunks[active]
          ? { from: Number(chunks[active].offset) || 0, to: (Number(chunks[active].offset) || 0) + (Number(chunks[active].length) || 0) }
          : null} />
        : <div className="muted">{t('logs.tcp.empty')}</div>)}
    </section>
  );
}

function TcpPayloadPane({ e, runId }) {
  return (
    <div>
      {e.tcp.payload.truncated && <div className="warn" data-testid="tcp-truncated">{t('logs.tcp.truncated')}</div>}
      <TcpDirection runId={runId} e={e} dir="in" />
      <TcpDirection runId={runId} e={e} dir="out" />
    </div>
  );
}

function hasStoredContent(e) {
  if (e.request?.bodyRef?.fileId || e.response?.bodyRef?.fileId) return true;
  const p = e.tcp?.payload;
  return !!(p && (p.in?.fileId || p.out?.fileId));
}

// Plan revisions are immutable, so a fetched plan can be cached per (run, service, revision).
const planCache = new Map();

/** The plan operation an event was decided by (its causes are not stored on the event). */
function usePlanOperation(e) {
  const [op, setOp] = useState(null);
  useEffect(() => {
    setOp(null);
    if (!e?.runId || !e.serviceId || !e.operationKey || !e.planRevision) return undefined;
    const key = `${e.runId}|${e.serviceId}|${e.planRevision}`;
    if (!planCache.has(key)) {
      planCache.set(key, apiGet(
        `/runs/${encodeURIComponent(e.runId)}/services/${encodeURIComponent(e.serviceId)}/plan`,
        { revision: e.planRevision },
      ).catch((err) => { planCache.delete(key); throw err; }));
    }
    let alive = true;
    planCache.get(key).then((plan) => {
      if (!alive) return;
      for (const proto of plan?.protocols || []) {
        if (e.protocolId && proto.protocolId !== e.protocolId) continue;
        const found = (proto.operations || []).find((o) => o.key === e.operationKey);
        if (found) { setOp(found); return; }
      }
    }, () => {});
    return () => { alive = false; };
  }, [e?.runId, e?.serviceId, e?.operationKey, e?.planRevision, e?.protocolId]);
  return op;
}

function declaredText(e) {
  const d = e.declared;
  if (d && typeof d === 'object') {
    const sel = Array.isArray(d.selectors) ? d.selectors.join(', ') : d.selector;
    return `${d.kind ?? ''} · ${sel ?? ''}${d.source ? ` (${d.source})` : ''}`;
  }
  // Events carry a boolean; only a declaration-driven decision is worth calling out.
  return e.decidedBy === 'declared' ? t('logs.dec.declaredYes') : null;
}

function DecisionPane({ e }) {
  const planOp = usePlanOperation(e);
  const causes = e.causes || e.decisionCauses || planOp?.causes || [];
  const stub = e.stub ?? e.appliedStub;
  const items = [
    [t('logs.dec.classification'), e.classification ? <Pill value={e.classification}>{e.classification}</Pill> : null],
    [t('logs.dec.decision'), e.decision ? <Pill value={e.decision}>{e.decision}</Pill> : null],
    [t('logs.dec.decidedBy'), e.decidedBy],
    [t('logs.dec.declared'), declaredText(e)],
    [t('logs.dec.reason'), e.decisionReason],
    [t('logs.dec.stub'), stub ? (typeof stub === 'object' ? <span className="mono">{JSON.stringify(stub)}</span> : String(stub)) : null],
    [t('logs.dec.plan'), e.planRevision],
    [t('logs.dec.rewrite'), e.rewrite ? <span className="mono">{e.rewrite.from} → {e.rewrite.to}</span> : null],
    [t('logs.dec.legacy'), e.legacyPath ? 'true' : null],
  ];
  return (
    <div>
      <KeyValue items={items} />
      <h3>{t('logs.dec.causes')}</h3>
      {causes.length === 0 ? <div className="muted">{t('logs.dec.noCauses')}</div> : (
        <ul className="causes">
          {causes.map((c, i) => (
            <li key={i}>
              <strong>{c.section || c.kind || c.type || c.code || '—'}</strong>
              {(c.location || c.path) && <span className="mono"> {c.location || c.path}</span>}
              {(c.detail || c.message) && <div className="muted">{c.detail || c.message}</div>}
            </li>
          ))}
        </ul>
      )}
      {Array.isArray(e.transform) && e.transform.length > 0 && (
        <>
          <h3>{t('logs.dec.transform')} ({e.transform.length})</h3>
          <TransformTable list={e.transform} />
        </>
      )}
    </div>
  );
}

/** Transform list of an adapted message: [{ path, action, from?, to? }]. */
export function TransformTable({ list }) {
  return (
    <div className="tf-wrap">
      <table className="tf-table">
        <thead>
          <tr>
            <th>{t('logs.tf.path')}</th>
            <th>{t('logs.tf.action')}</th>
            <th>{t('logs.tf.from')}</th>
            <th>{t('logs.tf.to')}</th>
          </tr>
        </thead>
        <tbody>
          {(list || []).map((x, i) => {
            const item = x && typeof x === 'object' ? x : { path: txt(x) };
            const action = txt(item.action) ?? '';
            return (
              <tr key={i} className="tf-row">
                <td className="mono">{txt(item.path) ?? '—'}</td>
                <td>
                  <span className={`tf-action tf-${action.replace(/[^a-z0-9-]/gi, '')}`}>{action || '—'}</span>
                  {item.warning ? <span className="muted"> {txt(item.warning)}</span> : null}
                </td>
                <td className="mono">{jsonText(item.from)}</td>
                <td className="mono">{jsonText(item.to)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ValidationPane({ e }) {
  const list = e.validation || [];
  if (!list.length) return <div className="muted">{t('logs.val.none')}</div>;
  return (
    <ul className="causes">
      {list.map((v, i) => (
        <li key={i}>
          <Pill value={v.skipped ? 'unknown' : 'failed'}>{v.against}/{v.where}{v.skipped ? ` · ${t('logs.val.skipped')}` : ''}</Pill>
          {v.path && <span className="mono"> {v.path}</span>}
          <div className="muted">{v.message || v.reason}</div>
        </li>
      ))}
    </ul>
  );
}

// ---- related events (JSON-RPC batch elements, WebSocket connection messages) ----

const byTsId = (a, b) => (new Date(a.ts).getTime() - new Date(b.ts).getTime()) || String(a._id).localeCompare(String(b._id));

/** Events of the run with `param` = `id` (batchId / connectionId), paged with nextCursor. */
function useRelatedEvents(runId, param, id, extra) {
  const extraKey = JSON.stringify(extra || {});
  const [state, setState] = useState({ items: null, nextCursor: null, error: null });
  useEffect(() => {
    if (!id) return undefined;
    const ac = new AbortController();
    setState({ items: null, nextCursor: null, error: null });
    apiGet(`/runs/${encodeURIComponent(runId)}/events`, { ...JSON.parse(extraKey), [param]: id, limit: RELATED_LIMIT }, { signal: ac.signal })
      .then((r) => {
        if (!ac.signal.aborted) setState({ items: r?.items || [], nextCursor: r?.nextCursor || null, error: null });
      })
      .catch((err) => {
        if (err.name !== 'AbortError' && !ac.signal.aborted) setState({ items: [], nextCursor: null, error: err });
      });
    return () => ac.abort();
  }, [runId, param, id, extraKey]);
  const cursor = state.nextCursor;
  const loadMore = useCallback(() => {
    if (!cursor) return;
    apiGet(`/runs/${encodeURIComponent(runId)}/events`, { ...JSON.parse(extraKey), [param]: id, limit: RELATED_LIMIT, cursor })
      .then((r) => setState((prev) => {
        const seen = new Set((prev.items || []).map((x) => x._id));
        return { items: [...(prev.items || []), ...(r?.items || []).filter((x) => !seen.has(x._id))], nextCursor: r?.nextCursor || null, error: null };
      }))
      .catch((err) => setState((prev) => ({ ...prev, error: err })));
  }, [runId, param, id, cursor, extraKey]);
  return { ...state, loadMore };
}

/**
 * Orders batch element events like the batch request array (matched by method and rpc id); elements
 * that cannot be matched (invalid elements, truncated batch bodies) follow in time order.
 */
export function orderBatchElements(batch, items) {
  const rest = (items || []).filter((x) => x && x.kind === 'jsonrpc').slice().sort(byTsId);
  let calls = null;
  const body = batch?.request?.body;
  if (Array.isArray(body)) calls = body;
  else if (typeof body === 'string') {
    try {
      const p = JSON.parse(body);
      if (Array.isArray(p)) calls = p;
    } catch {
      // truncated or not JSON
    }
  }
  const out = [];
  (calls || []).forEach((c, i) => {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return;
    const hasId = Object.prototype.hasOwnProperty.call(c, 'id');
    const k = rest.findIndex((e) => e.operationKey === c.method && (hasId
      ? e.request?.rpcId !== undefined && JSON.stringify(e.request.rpcId) === JSON.stringify(c.id)
      : e.request?.rpcId === undefined));
    if (k >= 0) out.push({ e: rest.splice(k, 1)[0], index: i + 1 });
  });
  for (const e of rest) out.push({ e, index: null });
  return out;
}

function WsDirBadge({ dir }) {
  if (dir !== 'client' && dir !== 'server') return <span className="tl-dir">—</span>;
  return (
    <span className={`tl-dir tl-dir-${dir}`} title={t(`logs.ws.dir.${dir}`)}>
      {dir === 'client' ? 'C → S' : 'S → C'}
    </span>
  );
}

function RelatedButton({ id, label, onOpen }) {
  if (!id) return null;
  return (
    <button type="button" className="btn btn-sm logs-rel" onClick={() => onOpen(String(id))}>↗ {label}</button>
  );
}

/** Element tree of a 'jsonrpc-batch' event. */
function BatchTree({ runId, event, onOpenEvent, onFilter }) {
  const { items, error, nextCursor, loadMore } = useRelatedEvents(runId, 'batchId', event._id);
  const nodes = useMemo(() => orderBatchElements(event, items), [event, items]);
  if (error) return <ErrorBanner error={error} />;
  if (!items) return <div className="muted">{t('logs.batch.loading')}</div>;
  return (
    <div className="rpc-tree">
      <div className="rpc-root">
        <span className="logs-kind logs-kind-jsonrpc-batch">RPC[]</span>
        <strong>{t('logs.batch.root')}</strong>
        <span className="muted">{t('logs.batch.title', { n: nodes.length })}</span>
        {event.decision && <Pill value={event.decision}>{txt(event.decision)}</Pill>}
        <span className="spacer" />
        {onFilter && (
          <button type="button" className="btn btn-sm" onClick={() => onFilter({ batchId: String(event._id) })}>
            {t('logs.batch.inTable')}
          </button>
        )}
      </div>
      {nodes.length === 0 ? <div className="muted">{t('logs.batch.empty')}</div> : (
        <ul className="rpc-children">
          {nodes.map(({ e, index }) => {
            const rpcId = e.request?.rpcId;
            const err = e.response?.rpcError;
            return (
              <li key={e._id} className="rpc-node" data-event-id={e._id}>
                <span className="rpc-idx">{index ? `#${index}` : '•'}</span>
                <span className="mono rpc-method">{txt(e.operationKey) ?? t('logs.batch.invalid')}</span>
                <span className="rpc-id muted">{rpcId !== undefined ? `id ${txt(rpcId) ?? 'null'}` : t('logs.batch.notification')}</span>
                {e.decision && <Pill value={e.decision}>{txt(e.decision)}</Pill>}
                {err && <span className="rpc-err" title={t('logs.rpc.error')}>{rpcErrorText(err)}</span>}
                <span className="spacer" />
                <button type="button" className="linkbtn rpc-open" onClick={() => onOpenEvent(String(e._id))}>
                  {t('logs.batch.open')}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {nextCursor && <button type="button" className="btn btn-sm" onClick={loadMore}>{t('logs.ws.more')}</button>}
    </div>
  );
}

/** Message timeline of a 'ws-connection' event (oldest first). */
function WsTimeline({ runId, event, onOpenEvent, onFilter }) {
  const connId = event.connectionId || event._id;
  const { items, error, nextCursor, loadMore } = useRelatedEvents(runId, 'connectionId', connId);
  const msgs = useMemo(() => (items || []).filter((x) => x && x.kind === 'ws-message').sort(byTsId), [items]);
  const scrollRef = useRef(null);
  const virt = useVirtualizer({
    count: msgs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => TL_ROW_H,
    overscan: 10,
  });
  const ws = event.ws || {};
  const isOpen = event.phase === 'open';
  const t0 = new Date(event.ts).getTime();
  const height = Math.min(Math.max(msgs.length, 1) * TL_ROW_H, 440) + 2;
  return (
    <div className="tl">
      <div className="tl-head">
        <span className={`tl-state ${isOpen ? 'tl-state-open' : 'tl-state-closed'}`}>
          {isOpen ? t('logs.ws.open') : t('logs.ws.closed')}
        </span>
        {!isOpen && ws.closeCode !== null && ws.closeCode !== undefined && (
          <span className="tl-close mono" title={t('logs.ws.closeCode')}>
            {txt(ws.closeCode)}{ws.closeReason ? ` ${txt(ws.closeReason)}` : ''}
          </span>
        )}
        {event.decision && <Pill value={event.decision}>{txt(event.decision)}</Pill>}
        <span className="muted">{t('logs.ws.timeline', { n: msgs.length })}</span>
        <span className="spacer" />
        {onFilter && (
          <button type="button" className="btn btn-sm" onClick={() => onFilter({ connectionId: String(connId) })}>
            {t('logs.ws.inTable')}
          </button>
        )}
      </div>
      <div className="tl-legend">
        <span><WsDirBadge dir="client" /> {t('logs.ws.dir.client')}</span>
        <span><WsDirBadge dir="server" /> {t('logs.ws.dir.server')}</span>
      </div>
      <ErrorBanner error={error} />
      {!items && !error && <div className="muted">{t('logs.ws.loading')}</div>}
      {items && msgs.length === 0 && <div className="muted">{t('logs.ws.empty')}</div>}
      {msgs.length > 0 && (
        <div className="tl-scroll" ref={scrollRef} style={{ height }}>
          <div style={{ height: virt.getTotalSize(), position: 'relative' }}>
            {virt.getVirtualItems().map((vi) => {
              const m = msgs[vi.index];
              if (!m) return null;
              const dir = m.request?.wsDirection;
              const tf = Array.isArray(m.transform) ? m.transform : [];
              const offset = new Date(m.ts).getTime() - t0;
              return (
                <button
                  key={m._id}
                  type="button"
                  className={`tl-row tl-row-${dir === 'server' ? 'server' : 'client'}`}
                  style={{ transform: `translateY(${vi.start}px)`, height: TL_ROW_H }}
                  onClick={() => onOpenEvent(String(m._id))}
                  data-event-id={m._id}
                >
                  <span className="mono tl-time" title={fmtDateTime(m.ts)}>
                    {Number.isFinite(offset) ? `+${fmtMs(Math.max(0, offset))}` : fmtTime(m.ts)}
                  </span>
                  <WsDirBadge dir={dir} />
                  <span className="mono tl-msg" title={operationLabel(m)}>{txt(m.request?.wsMessage) ?? operationLabel(m)}</span>
                  <span className="tl-badges">
                    {m.decision && <Pill value={m.decision}>{txt(m.decision)}</Pill>}
                    {tf.length > 0 && (
                      <span className="tl-badge tl-badge-tf"
                        title={tf.map((x) => `${txt(x?.path) ?? ''} ${txt(x?.action) ?? ''}`).join('\n')}>
                        {t('logs.ws.transform', { n: tf.length })}
                      </span>
                    )}
                    {m.error && <span className="tl-badge tl-badge-err" title={txt(m.error.message) ?? ''}>{txt(m.error.code) ?? 'error'}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {nextCursor && <button type="button" className="btn btn-sm" onClick={loadMore}>{t('logs.ws.more')}</button>}
      {!isOpen && (
        <div className="tl-end muted">
          {t('logs.ws.closed')}
          {ws.closeCode !== null && ws.closeCode !== undefined ? ` · ${t('logs.ws.closeCode')} ${txt(ws.closeCode)}` : ''}
          {ws.closeReason ? ` · ${txt(ws.closeReason)}` : ''}
        </div>
      )}
    </div>
  );
}

/** tcp-message events of one decoded connection (kind=tcp-message&trace=<traceId>, then matched by connection event id). */
function TcpMessages({ runId, event, onOpenEvent }) {
  const { items, error, nextCursor, loadMore } = useRelatedEvents(runId, 'trace', event.traceId, { kind: 'tcp-message' });
  const msgs = useMemo(
    () => (items || [])
      .filter((x) => x && x.kind === 'tcp-message' && (!x.tcpMessage?.connectionEventId || x.tcpMessage.connectionEventId === event._id))
      .sort((a, b) => (Number(a.tcpMessage?.seq) || 0) - (Number(b.tcpMessage?.seq) || 0) || byTsId(a, b)),
    [items, event._id],
  );
  const scrollRef = useRef(null);
  const virt = useVirtualizer({
    count: msgs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => TL_ROW_H,
    overscan: 10,
  });
  const dec = event.tcp?.decoder;
  const height = Math.min(Math.max(msgs.length, 1) * TL_ROW_H, 440) + 2;
  const t0 = new Date(event.ts).getTime();
  return (
    <div className="tl" data-testid="tcp-messages">
      <div className="tl-head">
        {dec && typeof dec === 'object' && (
          <span className="tl-badge" title={t('logs.tcpmsg.decoder')}>
            {txt(dec.name) ?? '?'}{dec.status && dec.status !== 'ok' ? ` · ${txt(dec.status)}` : ''}
          </span>
        )}
        <span className="muted">{t('logs.tcpmsg.title', { n: msgs.length })}</span>
      </div>
      {dec?.error && <div className="warn">{txt(dec.error)}</div>}
      <ErrorBanner error={error} />
      {!items && !error && <div className="muted">{t('logs.tcpmsg.loading')}</div>}
      {items && msgs.length === 0 && <div className="muted">{t('logs.tcpmsg.empty')}</div>}
      {msgs.length > 0 && (
        <div className="tl-scroll" ref={scrollRef} style={{ height }}>
          <div style={{ height: virt.getTotalSize(), position: 'relative' }}>
            {virt.getVirtualItems().map((vi) => {
              const m = msgs[vi.index];
              if (!m) return null;
              const tm = m.tcpMessage || {};
              const dir = tm.direction === 'out' ? 'server' : 'client';
              const offset = new Date(m.ts).getTime() - t0;
              return (
                <button
                  key={m._id}
                  type="button"
                  className={`tl-row tl-row-${dir}`}
                  style={{ transform: `translateY(${vi.start}px)`, height: TL_ROW_H }}
                  onClick={() => onOpenEvent(String(m._id))}
                  data-event-id={m._id}
                  data-testid="tcp-message-row"
                >
                  <span className="mono tl-time" title={fmtDateTime(m.ts)}>
                    {Number.isFinite(offset) ? `+${fmtMs(Math.max(0, offset))}` : fmtTime(m.ts)}
                  </span>
                  <WsDirBadge dir={dir} />
                  <span className="mono tl-msg" title={operationLabel(m)}>{operationLabel(m)}</span>
                  <span className="tl-badges">
                    {tm.error && <span className="tl-badge tl-badge-err" title={jsonText(tm.error)}>{txt(tm.error.code) ?? 'error'}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {nextCursor && <button type="button" className="btn btn-sm" onClick={loadMore}>{t('logs.tcpmsg.more')}</button>}
    </div>
  );
}

/** Decoded document of a tcp-message (mongodb { request, reply }, redis / postgres values). */
function TcpMessageDocument({ e }) {
  const doc = e.tcpMessage?.document;
  if (doc === undefined || doc === null) return <div className="muted">—</div>;
  return (
    <div data-testid="tcp-message-document">
      <CopyButton text={() => jsonText(doc)} />
      <JsonView value={doc} />
    </div>
  );
}

const normEmail = (v) => String(v ?? '').trim().toLowerCase();

/** Mirrors server/auth canControlRun: admin, the owner, or a maintainer (by e-mail) of a service-owned run. */
export function canControlRun(user, run) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const owner = run?.owner;
  if (!owner || owner.id === undefined || owner.id === null) return false;
  if (owner.kind === 'service') {
    const email = normEmail(user.email);
    if (!email || !Array.isArray(owner.maintainers)) return false;
    return owner.maintainers.some((m) => normEmail(m) === email);
  }
  return owner.id === user.id;
}

/** Loads /me and the run; returns null while unknown (loading / failed), else { allowed, active }. */
function useReplayAccess(runId) {
  const [access, setAccess] = useState(null);
  useEffect(() => {
    const ac = new AbortController();
    setAccess(null);
    Promise.all([
      getJSON('/me', undefined, { signal: ac.signal }),
      getJSON(`/runs/${encodeURIComponent(runId)}`, undefined, { signal: ac.signal }),
    ])
      .then(([me, run]) => {
        if (ac.signal.aborted) return;
        setAccess({ allowed: canControlRun(me?.user, run), active: run?.status === 'running' || run?.status === 'degraded' });
      })
      .catch(() => {});
    return () => ac.abort();
  }, [runId]);
  return access;
}

/** Replay button and result of the drawer (POST /runs/:runId/events/:eventId/replay). */
function ReplayBox({ runId, event, onOpenEvent, access }) {
  const [state, setState] = useState({ busy: false, result: null, error: null });
  useEffect(() => { setState({ busy: false, result: null, error: null }); }, [event._id]);
  const go = () => {
    setState({ busy: true, result: null, error: null });
    postJSON(`/runs/${encodeURIComponent(runId)}/events/${encodeURIComponent(event._id)}/replay`, {})
      .then((result) => setState({ busy: false, result, error: null }))
      .catch((error) => setState({ busy: false, result: null, error }));
  };
  const { busy, result, error } = state;
  if (!access?.allowed) return null; // unknown or not permitted: hidden
  if (!access.active) {
    return <div className="logs-replay muted" data-testid="replay-hint" style={{ margin: '6px 0', fontSize: 12.5 }}><button type="button" className="btn btn-sm" disabled data-testid="replay-button-disabled">{t('logs.replay')}</button> {t('logs.replay.notRunning')}</div>;
  }
  const skipped = Array.isArray(result?.skippedHeaders) ? result.skippedHeaders : [];
  return (
    <div className="logs-replay" data-testid="replay-box" style={{ margin: '6px 0' }}>
      <button type="button" className="btn btn-sm" data-testid="replay-button" disabled={busy} onClick={go}>
        {busy ? t('logs.replay.running') : t('logs.replay')}
      </button>
      <ErrorBanner error={error} />
      {result && (
        <div data-testid="replay-result" style={{ marginTop: 6, fontSize: 12.5 }}>
          <span>{t('logs.replay.done')}: </span>
          <span className="mono">{txt(result.eventId)}</span>{' '}
          <button type="button" className="btn btn-sm" data-testid="replay-open" onClick={() => onOpenEvent(String(result.eventId))}>
            ↗ {t('logs.replay.open')}
          </button>
          <div data-testid="replay-skipped" className="muted" style={{ marginTop: 4, overflowWrap: 'anywhere' }}>
            {skipped.length
              ? <>{t('logs.replay.skipped', { n: skipped.length })}: <span className="mono">{skipped.map((h) => txt(h)).join(', ')}</span></>
              : t('logs.replay.none')}
          </div>
        </div>
      )}
    </div>
  );
}

/** True for events the server can replay (mirrors server/replay assertReplayable). */
export function isReplayable(e) {
  if (!e) return false;
  if (e.kind === 'ws-message') {
    const dir = e.request?.wsDirection;
    return !!e.connectionId && (dir === 'client' || (dir === 'server' && !!e.request?.wsMessage));
  }
  if (e.kind === 'http' || e.kind === 'jsonrpc' || e.kind === 'jsonrpc-batch') return e.direction === 'ingress' && e.phase !== 'open';
  return false;
}

function OverviewPane({ e, onFilterTrace, onOpenEvent }) {
  const items = [
    [t('logs.field.id'), <span className="mono">{txt(e._id)}</span>],
    [t('logs.field.kind'), txt(e.kind)],
    [t('logs.field.phase'), txt(e.phase)],
    [t('logs.field.service'), txt(e.serviceId)],
    [t('logs.field.direction'), txt(e.direction)],
    [t('logs.field.peer'), e.peer ? `${txt(e.peer.from) ?? '—'} → ${txt(e.peer.to) ?? '—'}` : null],
    [t('logs.field.ts'), e.ts ? fmtDateTime(e.ts) : null],
    [t('logs.field.endTs'), e.endTs ? fmtDateTime(e.endTs) : null],
    [t('logs.field.total'), e.timing?.totalMs !== undefined ? fmtMs(e.timing.totalMs) : null],
    [t('logs.field.upstream'), e.timing?.upstreamMs !== undefined ? fmtMs(e.timing.upstreamMs) : null],
    [t('logs.field.simDelay'), e.timing?.simulatedDelayMs !== undefined ? fmtMs(e.timing.simulatedDelayMs) : null],
    [t('logs.field.span'), e.spanId ? <span className="mono">{txt(e.spanId)}</span> : null],
    [t('logs.field.parentSpan'), e.parentSpanId ? <span className="mono">{txt(e.parentSpanId)}</span> : null],
    [t('logs.field.conformance'), txt(e.conformanceRunId)],
    [t('logs.field.error'), e.error ? `${txt(e.error.code) ?? ''}: ${txt(e.error.message) ?? ''}` : null],
  ];
  if (e.kind === 'jsonrpc' || e.kind === 'jsonrpc-batch') {
    if (e.request?.rpcId !== undefined) items.push([t('logs.rpc.id'), <span className="mono">{txt(e.request.rpcId) ?? 'null'}</span>]);
    if (e.response?.rpcError) items.push([t('logs.rpc.error'), <span className="rpc-err">{rpcErrorText(e.response.rpcError)}</span>]);
    if (e.batchId) items.push([t('logs.filter.batchId'), <RelatedButton id={e.batchId} label={t('logs.rel.batch')} onOpen={onOpenEvent} />]);
  }
  if (e.kind === 'ws-message') {
    items.push([t('logs.ws.message'), <span><WsDirBadge dir={e.request?.wsDirection} /> <span className="mono">{txt(e.request?.wsMessage) ?? '—'}</span></span>]);
    if (e.connectionId) items.push([t('logs.filter.connectionId'), <RelatedButton id={e.connectionId} label={t('logs.rel.connection')} onOpen={onOpenEvent} />]);
  }
  if (e.kind === 'ws-connection') {
    const ws = e.ws || {};
    items.push(
      [t('logs.ws.state'), <span className={`tl-state ${e.phase === 'open' ? 'tl-state-open' : 'tl-state-closed'}`}>{e.phase === 'open' ? t('logs.ws.open') : t('logs.ws.closed')}</span>],
      [t('logs.ws.subprotocol'), txt(ws.subprotocol)],
      [t('logs.ws.closeCode'), txt(ws.closeCode)],
      [t('logs.ws.closeReason'), ws.closeReason ? txt(ws.closeReason) : null],
      [t('logs.ws.messagesIn'), txt(ws.messagesIn)],
      [t('logs.ws.messagesOut'), txt(ws.messagesOut)],
    );
  }
  if (e.tcp) {
    items.push(
      [t('logs.tcp.bytesIn'), fmtSize(e.tcp.bytesIn)],
      [t('logs.tcp.bytesOut'), fmtSize(e.tcp.bytesOut)],
      [t('logs.tcp.duration'), fmtMs(e.tcp.durationMs)],
      [t('logs.tcp.close'), txt(e.tcp.closeReason)],
    );
    const dec = e.tcp.decoder;
    if (dec && typeof dec === 'object') {
      items.push([t('logs.tcpmsg.decoder'), `${txt(dec.name) ?? '?'} · ${txt(dec.status) ?? '?'} · ${txt(dec.messages) ?? 0}${dec.error ? ` · ${txt(dec.error)}` : ''}`]);
    }
  }
  if (e.kind === 'tcp-message' && e.tcpMessage) {
    const m = e.tcpMessage;
    items.push(
      [t('logs.tcpmsg.seq'), txt(m.seq)],
      [t('logs.tcpmsg.dir'), m.direction === 'out' ? t('logs.tcpmsg.out') : t('logs.tcpmsg.in')],
      [t('logs.tcpmsg.command'), <span className="mono">{txt(m.command)}</span>],
      [t('logs.tcpmsg.summary'), txt(m.summary)],
      [t('logs.tcpmsg.rows'), m.rows !== undefined ? txt(m.rows) : null],
      [t('logs.tcpmsg.error'), m.error ? jsonText(m.error) : null],
    );
    if (m.connectionEventId) {
      items.push([t('logs.tcpmsg.connection'), <RelatedButton id={m.connectionEventId} label={t('logs.tcpmsg.connection')} onOpen={onOpenEvent} />]);
    }
  }
  if (e.http?.version) items.push([t('logs.field.httpVersion'), `HTTP/${txt(e.http.version)}`]);
  if (e.tls && typeof e.tls === 'object') {
    items.push(
      [t('logs.field.tlsSni'), txt(e.tls.sni)],
      [t('logs.field.tlsVersion'), txt(e.tls.version)],
      [t('logs.field.tlsMode'), txt(e.tls.mode)],
    );
  }
  if (e.target && typeof e.target === 'object' && Number.isInteger(e.target.replica)) {
    items.push([t('logs.field.replica'), `#${e.target.replica}${e.target.host ? ` · ${txt(e.target.host)}` : ''}`]);
  }
  if (e.load && typeof e.load === 'object') items.push([t('logs.field.load'), <span className="mono">{txt(e.load.reportId)}</span>]);
  if (typeof e.peer?.to === 'string' && e.peer.to.startsWith(EXTERNAL_PREFIX)) items.push([t('logs.field.external'), e.peer.to.slice(EXTERNAL_PREFIX.length)]);
  if (e.replayOf) {
    items.push([t('logs.replay.of'), <RelatedButton id={e.replayOf} label={t('logs.replay.original')} onOpen={onOpenEvent} />]);
  }
  return (
    <div>
      <KeyValue items={items} />
      {e.traceId && (
        <div style={{ marginTop: 10 }}>
          <span className="muted">{t('logs.field.trace')}: </span>
          <span className="mono">{txt(e.traceId)}</span>{' '}
          <button type="button" className="btn btn-sm" onClick={() => onFilterTrace(e.traceId)}>
            {t('logs.trace.filter')}
          </button>{' '}
          {e.runId && (
            <a className="btn btn-sm" data-testid="logs-trace-link" href={`#/runs/${encodeURIComponent(e.runId)}/traces/${encodeURIComponent(e.traceId)}`}>
              {t('logs.trace.open')}
            </a>
          )}
        </div>
      )}
    </div>
  );
}

/** Tab to show when an event is (re)loaded: the batch tree / timeline for containers. */
function initialTab(e, prev) {
  if (e?.kind === 'jsonrpc-batch') return 'batch';
  if (e?.kind === 'ws-connection') return 'timeline';
  return prev === 'batch' || prev === 'timeline' ? 'overview' : prev;
}

function EventDrawer({ runId, eventId, onClose, onFilterTrace, onOpenEvent, onFilter }) {
  useLang();
  const [event, setEvent] = useState(null);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState('overview');
  const replayAccess = useReplayAccess(runId);

  useEffect(() => {
    if (!eventId) return undefined;
    const ac = new AbortController();
    setEvent(null);
    setError(null);
    apiGet(`/runs/${encodeURIComponent(runId)}/events/${encodeURIComponent(eventId)}`, undefined, { signal: ac.signal })
      .then((e) => {
        if (ac.signal.aborted) return;
        setEvent(e);
        setTab((prev) => initialTab(e, prev));
      })
      .catch((err) => err.name !== 'AbortError' && !ac.signal.aborted && setError(err));
    return () => ac.abort();
  }, [runId, eventId]);

  const tabs = useMemo(() => {
    const isMsg = event?.kind === 'ws-message';
    const list = [{ id: 'overview', label: t('logs.tab.overview') }];
    if (event?.kind === 'jsonrpc-batch') list.push({ id: 'batch', label: t('logs.tab.batch') });
    if (event?.kind === 'ws-connection') list.push({ id: 'timeline', label: t('logs.tab.timeline') });
    if (event?.kind === 'tcp') list.push({ id: 'messages', label: t('logs.tab.messages') });
    if (event?.kind === 'tcp-message') list.push({ id: 'document', label: t('logs.tab.document') });
    if (event?.tcp?.payload && typeof event.tcp.payload === 'object') list.push({ id: 'payload', label: t('logs.tab.payload') });
    list.push(
      { id: 'request', label: isMsg ? t('logs.tab.frameIn') : t('logs.tab.request') },
      { id: 'response', label: isMsg ? t('logs.tab.frameOut') : t('logs.tab.response') },
      { id: 'decision', label: `${t('logs.tab.decision')}${event?.transform?.length ? ` (${t('logs.dec.transform')} ${event.transform.length})` : ''}` },
      { id: 'validation', label: `${t('logs.tab.validation')}${event?.validation?.length ? ` (${event.validation.length})` : ''}` },
      { id: 'raw', label: t('logs.tab.raw') },
    );
    return list;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event, getLanguage()]);
  const activeTab = tabs.some((x) => x.id === tab) ? tab : 'overview';

  const canCurl = event && (event.kind === 'http' || event.kind === 'jsonrpc') && event.request?.method;
  const open = (id) => onOpenEvent?.(id);

  return (
    <Drawer open={!!eventId} title={t('logs.drawer.title')} onClose={onClose}>
      <div className="logs-drawer">
        <ErrorBanner error={error} />
        {!event && !error && <div className="muted">{t('logs.detail.loading')}</div>}
        {event && (
          <>
            <div className="actions">
              {event.decision && <Pill value={event.decision}>{txt(event.decision)}</Pill>}
              <span className="mono logs-drawer-op">{operationLabel(event)}</span>
              <span className="spacer" style={{ flex: 1 }} />
              {hasStoredContent(event) && <span className="content-badge" data-testid="content-badge-event">{t('logs.body.full.badge')}</span>}
              {event.kind === 'jsonrpc' && event.batchId && <RelatedButton id={event.batchId} label={t('logs.rel.batch')} onOpen={open} />}
              {event.kind === 'ws-message' && event.connectionId && (
                <RelatedButton id={event.connectionId} label={t('logs.rel.connection')} onOpen={open} />
              )}
              {event.replayOf && <span className="tl-badge logs-replay-badge" data-testid="replay-badge-event" title={txt(event.replayOf)}>{t('logs.replay.of')}</span>}
              <EventBadges badges={eventBadgesOf(event)} suffix="-event" />
              {canCurl && <CopyButton text={() => buildCurl(event)} label={t('logs.curl')} />}
            </div>
            {isReplayable(event) && <ReplayBox runId={runId} event={event} onOpenEvent={open} access={replayAccess} />}
            <Tabs tabs={tabs} active={activeTab} onChange={setTab} />
            {activeTab === 'overview' && <OverviewPane e={event} onFilterTrace={onFilterTrace} onOpenEvent={open} />}
            {activeTab === 'batch' && <BatchTree runId={runId} event={event} onOpenEvent={open} onFilter={onFilter} />}
            {activeTab === 'timeline' && <WsTimeline runId={runId} event={event} onOpenEvent={open} onFilter={onFilter} />}
            {activeTab === 'messages' && <TcpMessages runId={runId} event={event} onOpenEvent={open} />}
            {activeTab === 'document' && <TcpMessageDocument e={event} />}
            {activeTab === 'request' && <MessagePane side="request" e={event} runId={runId} />}
            {activeTab === 'response' && <MessagePane side="response" e={event} runId={runId} />}
            {activeTab === 'payload' && <TcpPayloadPane e={event} runId={runId} />}
            {activeTab === 'decision' && <DecisionPane e={event} />}
            {activeTab === 'validation' && <ValidationPane e={event} />}
            {activeTab === 'raw' && (
              <div>
                <CopyButton text={() => JSON.stringify(event, null, 2)} />
                <pre className="code" style={{ maxHeight: '70vh' }}>{JSON.stringify(event, null, 2)}</pre>
              </div>
            )}
          </>
        )}
      </div>
    </Drawer>
  );
}
