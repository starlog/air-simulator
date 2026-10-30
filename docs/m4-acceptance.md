# M4 인수 기준 매핑 (AC-P2-1 ~ AC-P2-12)

AC-P2-1..11 은 모두 통과하는 자동 테스트가 있습니다. AC-P2-12(회귀)는 전체 `npm test` 와 `npm run test:e2e` 가 통과하는 것이며,
M4 작업 후 오케스트레이터가 전체 스위트를 실행해 확인합니다. 이 문서는 각 기준을 검증하는 테스트(파일 + 테스트 이름),
확장(scaling) 관련 선택, 알려진 한계, 아직 사람이 브라우저로 확인해야 하는 GUI 항목, 실행 방법을 정리합니다.
E2E 파일은 모두 `packages/protocol-server/test/e2e/` 아래에 있습니다.

## 1. 기준별 테스트

| AC | 검증 내용 | 파일 | 테스트 이름 |
| --- | --- | --- | --- |
| AC-P2-1 | replicas: Target 3개 + 프록시 1개, 라운드로빈 10/10/10, replica 하나가 죽어도 실패 요청 0건, `airsim down` 후 정리 | `replicas-load.test.js` | `AC-P2-1: replicas.yaml: 3 Targets + 1 proxy, round-robin 10/10/10, crash of one replica fails nothing, airsim down cleans up` |
| AC-P2-2 | h2c: prior knowledge 요청이 HTTP/1.1 과 같은 판정, `http.version` 2, 동시 스트림 10개 = 이벤트 10건, `serves[].http2` upstream | `h2c-tls.test.js` | `AC-P2-2: h2c prior knowledge gets the HTTP/1.1 decisions, http.version 2, 10 streams → 10 events, serves[].http2 upstream` |
| AC-P2-2 (벤치마크) | h2c bypass 오버헤드 | `scripts/bench/bypass-overhead.mjs` | `npm run bench:proxy -- --h2c` (자동 테스트가 아니라 수동 측정, 4장 참조) |
| AC-P2-3 | TLS 종단: Run CA 로 `https://store-api:8443` 검증 성공, `tls.sni`, 핸드셰이크 실패 이벤트, CA 개인키 미저장, 파일 삭제 | `h2c-tls.test.js` | `AC-P2-3: tls.yaml: store-web → https://store-api:8443 verified, tls.sni, handshake failures, no CA key at rest, files removed` |
| AC-P2-4 | 외부 egress 허용: HTTP 중계와 기록, HTTPS L4 중계(`tls.sni`), 그 밖의 이름은 NXDOMAIN + `egress-blocked`, Run/감사 로그에 허용 목록 기록 | `egress.test.js` | `AC-P2-4: egress-allow.yaml: HTTP relayed and recorded, HTTPS relayed L4 with tls.sni, other names NXDOMAIN + egress-blocked, run/audit record the allow list` |
| AC-P2-5 | egress 허용 보안: `SIM_EGRESS_ALLOW_PRIVATE` 없이는 `host.docker.internal` 이 400 `config-invalid`, `*` 와 IP 리터럴은 검증 실패 | `egress.test.js` | `AC-P2-5: without SIM_EGRESS_ALLOW_PRIVATE host.docker.internal is rejected 400 config-invalid; "*" and IP literals fail validation` |
| AC-P2-5 (GUI) | Run 상세의 "외부 egress 사용" 표시와 대상 목록 | `client/run-m4.test.js` | `dashboard cards: replica count and per-replica state, TLS badge, external egress badge and host panel`, `service page: the egress service lists its allowed hosts and has no replica table or TLS badge` |
| AC-P2-6 | MongoDB 해석기: insert/find 가 연결에 묶인 `tcp-message` 이벤트, password 마스킹 | `tcp-decoders.test.js` | `AC-P2-6: Mongo insert/find become tcp-message events linked to their connections, password masked` |
| AC-P2-7 | Redis / PostgreSQL 해석기, 해석 불가 바이트는 raw 캡처로 폴백 | `tcp-decoders.test.js` | `AC-P2-7: Redis SET/GET commands and replies are recorded as tcp-message events`, `AC-P2-7: a PostgreSQL simple query is recorded with its query text and row count`, `AC-P2-7: TLS/garbage bytes on the pg port fall back to raw capture with tcp.decoder.status fallback` |
| AC-P2-8 | 이벤트 Replay (API 와 CLI): Authorization 제외, 다른 member 403, JSON-RPC, WebSocket, 정지된 Run 409 | `replay.test.js` | `AC-P2-8: store-api ingress request replayed via API and CLI; Authorization skipped; other member 403`, `AC-P2-8: a JSON-RPC call to the virtual ledger is replayable`, `AC-P2-8: a fleet-gw WebSocket client message is replayed to the Target over the open connection`, `AC-P2-8: a stopped run answers 409 run-not-running` |
| AC-P2-9 | 부하 모드: `airsim scenario run --load` 리포트, progress 프레임, 샘플링된 이벤트 대 전체 지표, 상한 초과 400, stop | `replicas-load.test.js` | `AC-P2-9: airsim scenario run --load: report, progress frames, sampled events vs metrics, 400 over max concurrency, stop` |
| AC-P2-10 | MCP: preview -> start -> 트래픽 -> query(trace) -> coverage -> stop, 다른 사용자의 Run 은 stop 불가, stdio 브리지 | `mcp-notify.test.js` | `AC-P2-10: MCP over Streamable HTTP: preview -> start -> traffic -> query(trace) -> coverage -> stop; others cannot stop`, `AC-P2-10: the same flow through the \`airsim mcp\` stdio bridge` |
| AC-P2-11 | Slack 알림 (가짜 Slack 서버): Run 실패, 적합성 실패, baseline 저장, Designer 새 버전이 각각 1건, 웹훅 장애는 3회 재시도 후 감사 | `mcp-notify.test.js` | `AC-P2-11: a failing run (missing image) sends exactly one Slack message`, `AC-P2-11: a conformance failure (drift image) sends exactly one Slack message`, `AC-P2-11: a baseline save sends exactly one Slack message`, `AC-P2-11: a new Designer version sends exactly one Slack message`, `AC-P2-11: a webhook outage is retried 3 times and audited while the run keeps working` |
| AC-P2-12 | 회귀: M0~M3 포함 전체 스위트 | (전체) | `npm test` + `npm run test:e2e` 전체 통과. 이 문서를 쓰는 시점에는 오케스트레이터가 실행합니다 |

관련 단위/렌더 테스트(`packages/protocol-server/test/client/`): `logs-m4c.test.js`(HTTP/2, TLS, replica, 부하, 외부 egress 배지),
`run-m4.test.js`(replica 표, TLS/egress 배지), `load-report.test.js`(부하 리포트, 실시간 progress, 중지 버튼),
`baseline-notify.test.js`(Slack 웹훅 설정 폼, maintainer 외에는 마스킹).

### 축소 및 우회한 항목

- **AC-P2-2 오버헤드**: 자동 테스트는 판정, 이벤트, 스트림 수만 검증합니다. 3 ms 기준 측정은 벤치마크로 따로 합니다(4장).
- **외부 서버**: AC-P2-4/5 는 인터넷을 쓰지 않고 호스트 프로세스의 가짜 HTTP/HTTPS 서버를 사용합니다. `host.docker.internal` 이 private 주소이므로
  AC-P2-4 서버는 `SIM_EGRESS_ALLOW_PRIVATE=true` 로, AC-P2-5 는 해당 값 없이 띄웁니다.
- **AC-P2-11**: 웹훅은 http 로 받는 가짜 서버이므로 테스트 서버는 `SIM_NOTIFY_ALLOW_HTTP=true` 입니다.

## 2. 확장(scaling) 관련 선택

- **replicas**: `services[].replicas` 는 1..8 이고 `virtual: true` 와는 함께 쓸 수 없습니다. 같은 svc 네트워크에 Target N개가 붙고 프록시는 1개입니다.
  replica 0 은 alias `target`, 나머지는 `target-r<i>` 입니다. 프록시는 `AIRSIM_TARGET_HOSTS`(Target IP 배열, replicas > 1 일 때만)로 라운드로빈하고
  연결 실패 시 다른 replica 로 넘어갑니다. 서비스 상태는 `healthy` / `degraded` / `unhealthy` 로 집계되며, 이벤트와 컨테이너 로그 행에 `replica` 가 기록됩니다.
  수용 검사(메모리 reservation)는 replica 수를 곱해 계산합니다. replicas 가 있는 서비스의 swap 은 422 `swap-replicas-unsupported` 입니다.
- **부하 모드 상한**: `SIM_LOAD_MAX_CONCURRENCY`(기본 50) 초과는 400, `SIM_LOAD_MAX_DURATION`(기본 30분)이 시간 상한입니다.
  부하 중 이벤트는 기본 1%(`capture.loadSampleRate`) 샘플링하고 오류와 reject 는 모두 저장하며, 지표는 전체 요청을 셉니다.
  Run 당 하나의 부하 리포트만 실행할 수 있어 실행 중에 다시 시작하면 409 `load-running`(`reportId` 포함)입니다.
- **프록시 하나의 한계**: replicas 는 Target 쪽만 늘립니다. 모든 트래픽이 프록시 한 프로세스를 지나므로 부하 모드의 처리량은 프록시 CPU 가 상한입니다.
- **MCP**: `/api/sim/mcp` 는 상태를 갖지 않는(stateless) Streamable HTTP 입니다(POST 만, GET/DELETE 는 405). 서버를 여러 개 두어도 세션 고정이 필요 없습니다.

## 3. 알려진 한계

E2E 노트, `spikes/m4-network/RESULTS.md`(43/43 통과)와 코드 검토에서 나온 항목입니다.

### 코드 구조 (후속 정리 대상)

- `server/mcp/index.js` 가 `routes/runs.js` 의 POST /runs, stop 로직(검증, 쿼터, capacity, 암호화, 감사)을 복사해 가지고 있습니다. 공용 run 생성/정지 서비스로 빼야 두 경로가 어긋나지 않습니다.
- `routes/notify.js` 가 `sim_baselines.notify` 를 직접 씁니다. 팀 저장소에 setter 가 없으므로 `ctx.team.baselines.setNotify` 추가가 필요합니다.
- `prepare.js` 가 `planTopology` 에 replicas 를 넘기게 되어 컨트롤러의 `applyReplicas()` 보정은 중복입니다. 제거해도 결과는 같습니다.
- 프록시 health probe(`probe.js`)가 아직 `targetHost`(`target` alias = replica 0)를 씁니다. `targetPoolOf(cfg).first()` 로 바꾸지 않으면 replica 0 이 죽을 때 replicated 서비스가 unhealthy 로 판정됩니다.

### 동작 결정 (문서화)

- replicas 서비스에서 일부 replica 만 건강하면 `degraded` 이고, `degraded` 도 나쁜 상태로 간주되어 Run 이 degraded 가 됩니다.
- Slack 중복 제거 키 `baseline-changed:<name>:<revision>` 때문에, 같은 리비전의 PATCH(설명/maintainers) 변경은 알림이 가지 않습니다. PATCH 도 알릴지는 결정이 필요합니다.
- TLS Run 은 서버를 재시작한 뒤 서비스를 `restartService` 하면 409 `tls-ca-unavailable` 입니다(swap 과 같음). CA 개인키는 저장하지 않기 때문입니다.
- 컨트롤러가 주입하는 CA 환경 변수는 사용자가 지정한 `NODE_EXTRA_CA_CERTS` 를 덮어씁니다. virtual 서비스의 프록시도 leaf 인증서를 받습니다.
- Replay 는 `buildReplayRequest` 가 포트를 보내지 않으므로 프록시가 Host 헤더의 포트(기본 80)로 listener 를 고르고, 없으면 첫 listener 를 씁니다. expose/hostPort 호출처럼 다른 포트로 들어온 이벤트는 다른 listener 로 재생될 수 있습니다. 이벤트에 listener 포트를 기록하고 replay 요청에 실어야 합니다.
- WebSocket 서버 방향 Replay 는 주입이므로 새 이벤트의 판정은 `simulate` / `decidedBy: override` 입니다(HTTP 와 WS 클라이언트 방향만 원래 판정을 재현).
- 로그 페이지의 Replay 버튼은 재생 가능한 모든 이벤트에 보이고 소유자/admin + 실행 중 Run 으로 제한하지 않습니다. 403/409 는 오류 배너로 표시됩니다.

### 프로토콜

- h2c: JSON-RPC upstream(`jsonrpc.js` `callTarget`)은 `http2: true` listener 에서도 HTTP/1.1 이고, JSON-RPC batch 요소 이벤트에는 `http.version` 이 없습니다.
- TLS: JSON-RPC 와 WebSocket 이벤트에는 `tls` 필드가 없습니다. tcp serve 의 `tls: terminate` 는 종단되지 않습니다(passthrough 만 동작). 이 조합을 검증에서 거부할지 구현할지 결정이 필요합니다.
  expose TLS listener 는 ctl IP 와 sim IP 가 같으면 평문으로 남습니다(테스트 환경에서만 발생).
- TLS 핸드셰이크 실패 중 클라이언트가 인증서를 거부해 끊은 경우는 alert 사유 없이 `ECONNRESET` 만 보입니다(스파이크 T12). 평문 HTTP 같은 잘못된 바이트는 `ERR_SSL_HTTP_REQUEST` 등으로 구분됩니다.
- 외부 egress: 허용 포트가 peer egress 포트(예: peer 가 80/443 서빙)와 겹치면 해당 포트는 건너뜁니다. 테스트는 별도 `EXT_PORT` 를 씁니다. 겹침을 검증에서 거부하거나 egress.js 가 비 peer Host/SNI 를 external.js 로 넘기도록 해야 합니다. 외부 WebSocket upgrade 는 501 입니다.
- 외부 HTTPS 는 L4 중계라 본문은 기록되지 않고 SNI 만 기록됩니다.
- Node `NODE_EXTRA_CA_CERTS` 는 프로세스 시작 때 한 번만 읽으므로 CA 는 항상 Target 시작 전에 넣어야 합니다(스파이크 T14). 컨트롤러는 create -> putFiles -> start 순서를 지킵니다.
- 프록시는 읽기 전용 rootfs 라서 TLS 파일은 named volume `airsim_<run>_<svc>_tls` 로 `/run/airsim/tls` 에 넣습니다(스파이크 T2/T3).
- 실제 엔진에서 read-only rootfs 에 쓰기를 시도하면 engineStatus 400 입니다.
- 스파이크 확인 항목: ClientHello 가 1.5 KB 를 넘을 수 있어 SNI 파싱 전에 첫 TLS 레코드 전체를 버퍼링합니다. AAAA 질의는 허용 이름에 NODATA 로 답합니다.

### 측정

- h2c bypass 오버헤드: `npm run bench:proxy -- --h2c` 로 개발 Mac 에서 p95 0.169 ms 를 측정했습니다(참고용, 기준은 p95 3 ms 이하). M2 문서의 HTTP/1.1 측정(4.12 ms)처럼 Linux 팀 서버에서 다시 재야 합니다.

## 4. 아직 필요한 수동 GUI 확인

GUI 페이지는 happy-dom 렌더 테스트(녹화된 API 응답 사용)로만 검증됩니다. 아래는 실제 브라우저(1920x1080, 가로 스크롤 없음, 실시간 갱신)로 확인해야 합니다.

| 페이지 | 렌더 테스트 | 수동 확인 |
| --- | --- | --- |
| 서비스 페이지 / Run 대시보드 | `run-m4.test.js` | replica 표와 상태 변화(replica 하나를 죽였을 때), TLS 배지, 외부 egress 표시와 호스트 목록 |
| 로그 | `logs-m4c.test.js` | HTTP/2, TLS, replica, 부하, 외부 egress, 핸드셰이크 실패 배지와 drawer, tcp-message 연결 상세, Replay 버튼과 결과 |
| 적합성 / 부하 리포트 | `load-report.test.js` | 실행 중 초당 요청 수 실시간 갱신, 중지 버튼, 완료 리포트의 단계별 p50/p95/p99 |
| 베이스라인 | `baseline-notify.test.js` | Slack 웹훅 입력/삭제, 오류 표시, maintainer 가 아닌 사용자에게 마스킹 |

## 5. 실행 방법

```sh
node scripts/test-mongo.mjs          # 테스트용 MongoDB (airsim-test-mongo, :27018)
npm test                             # 단위 + GUI 렌더 테스트
npm run test:e2e                     # 모든 E2E (Docker 필요, AIRSIM_E2E=1 AIRSIM_DOCKER_TESTS=1)

# M4 E2E 파일 하나만 실행
AIRSIM_E2E=1 AIRSIM_DOCKER_TESTS=1 MONGODB_URI=mongodb://127.0.0.1:27018 \
  node --test packages/protocol-server/test/e2e/replicas-load.test.js

# h2c bypass 오버헤드 (개발 Mac 에서 p95 0.169 ms 측정)
npm run bench:proxy -- --h2c

# 네트워크 스파이크 (일회용 리소스, 끝나면 정리)
bash spikes/m4-network/run.sh
```

M4 E2E 파일: `tcp-decoders.test.js`(AC-P2-6,7), `replay.test.js`(AC-P2-8), `mcp-notify.test.js`(AC-P2-10,11),
`replicas-load.test.js`(AC-P2-1,9), `h2c-tls.test.js`(AC-P2-2,3), `egress.test.js`(AC-P2-4,5).
E2E 는 프록시 이미지(`npm run build:proxy`)와 골든 픽스처 이미지(`bash examples/golden-store/fixtures/build.sh`)가 필요하며,
TCP 해석기 테스트는 `redis:7`, `postgres:16`, `mongo:7` 이미지를 씁니다. Docker/E2E 가 없으면 해당 테스트는 건너뜁니다.
