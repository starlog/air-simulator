# M3 인수 기준 매핑 (AC-P1-1 ~ AC-P1-18)

AC-P1-1..18 은 모두 통과하는 자동 테스트가 있습니다. 이 문서는 각 기준을 검증하는 테스트(파일 + 테스트 이름)와,
아직 사람이 브라우저로 확인해야 하는 GUI 항목, 실행 방법을 정리합니다. 모든 E2E 파일은
`packages/protocol-server/test/e2e/` 아래에 있습니다.

## 1. 기준별 테스트

| AC | 검증 내용 | 파일 | 테스트 이름 |
| --- | --- | --- | --- |
| AC-P1-1 | Readiness 매트릭스 (3.4.1 -> 3.6.0-dev.2) | `readiness-assert.test.js` | `AC-P1-1 + AC-P1-10: 3.4.1 then 3.6.0-dev.2 (+ payments conformance) on one baseline; assert fails on 3.4.1` |
| AC-P1-2 | 레지스트리 compat 규칙으로 S 해석, 겹치는 범위 경고 | `team-ops.test.js` | `AC-P1-2: a registry compat rule resolves S without config compat; overlapping ranges warn` |
| AC-P1-3 | `changedPolicy: adapt` (v2 요청이 1.1.0 Target 의 /v1 로 전달) | `adapt-scenario.test.js` | `AC-P1-3: changedPolicy adapt: GET /v2/products/p1 reaches the 1.1.0 Target on /v1, client gets price as Money` |
| AC-P1-4 | DNS 스텁: 외부 이름 차단 + 기록, 서비스 이름 해석 | `dns-spool.test.js` | `AC-P1-4: with the DNS stub an external name is blocked and recorded, service names still resolve` |
| AC-P1-5 | Designer 새 릴리스 감지(10초 이내) -> `target-update` 알림, 승인 시 재컴파일(+1) | `team-ops.test.js` | `AC-P1-5: a new released Designer version raises target-update within 10 s; approving it recompiles (+1)` |
| AC-P1-6 | 열린 WebSocket 연결로 프레임 주입 | `trace-inject.test.js` | `AC-P1-6: etaUpdated injected into an open fleet-gw WS connection reaches the client` |
| AC-P1-7 | 트레이스 체인 (web-a -> web-b -> store-api 3단계) | `trace-inject.test.js` | `AC-P1-7: one request web-a -> web-b -> store-api yields one trace chain over three levels` |
| AC-P1-8 | 프록시 디스크 스풀: ingest 중단 후 한 번만 재전송 | `dns-spool.test.js` | `AC-P1-8: an ingest outage beyond the ring size is spooled to disk and replayed exactly once` |
| AC-P1-9 | stateful 시뮬레이션 + `scenarios/order-payment.yaml` | `adapt-scenario.test.js` | `AC-P1-9: stateful + scenarios/order-payment.yaml: captured order id flows into payment and get, every step passed` |
| AC-P1-10 | CI assert 게이트 (실패/통과, API 와 CLI) | `readiness-assert.test.js` | `AC-P1-1 + AC-P1-10 ...` (실패 경로), `AC-P1-10: assert passes on 3.6.0 after a passing conformance (API and CLI)` |
| AC-P1-11 | 프로토콜 scope 분리 플랜과 readiness owner | `readiness-assert.test.js` | `AC-P1-11: scope-split plans hold only their scope; readiness owners follow the scope` |
| AC-P1-12 | 실행 중 이미지 swap | `swap.test.js` | `AC-P1-12: store-api 3.4.1 -> 3.6.0 during traffic (503 swapping, revision +1, all bypass, WS stays open)`, `AC-P1-12: a swap to a missing image answers 404 image-not-found and changes nothing` |
| AC-P1-13 | JSON-RPC / WebSocket 적합성 | `conformance-rpc-ws.test.js` | `JSON-RPC: ledger ns:transfer is unsafe-skipped by default and validated per method with includeUnsafe`, `WebSocket: fleet-gw conformance with auth.ws hello validates the welcome reply` |
| AC-P1-14 | 이미지 GC 와 저장 용량 한도 | `team-ops.test.js` | `AC-P1-14: GC removes an unused pushed image, keeps baseline-referenced and unregistered images`, `AC-P1-14: a push over SIM_IMAGE_STORAGE_QUOTA without evictable images is refused with 413` |
| AC-P1-15 | 호스트 메모리 capacity | `team-ops.test.js` | `AC-P1-15: SIM_MEMORY_HEADROOM limits runs (429 capacity-exceeded) and GET /admin/capacity shows it` |
| AC-P1-16 | Run 아카이브 (정지 시 보관, purge 후 import 복원) | `capture-archive.test.js` | `AC-P1-16: stopping archives the run; after a retention purge the import restores events, bodies and metrics` |
| AC-P1-17 | 전체 본문 캡처 (64 KiB 인라인 + sha256 다운로드) | `capture-archive.test.js` | `AC-P1-17: a 5 MiB response keeps 64 KiB inline, the full body downloads with matching sha256 and exports` |
| AC-P1-18 | TCP 페이로드 캡처 | `capture-archive.test.js` | `AC-P1-18: capture.payload yields the tcp-payload-unmasked warning and reaches the store-db plan`, `AC-P1-18: store-api -> store-db connection records tcp-in/tcp-out bytes matching the wire` |

### 축소 및 우회한 항목

- **AC-P1-8**: 기준은 ingest 를 10분 중단하지만 테스트는 **20초** 중단하고 링 버퍼를 **20 이벤트**로 줄여 같은 경로(링 초과 -> 디스크 스풀 -> 한 번만 재전송)를 검증합니다.
- **AC-P1-14**: GC 테스트는 서버 설정 `imageGcDays` 를 `1e-6` 으로 지정합니다. (M4 이후 `SIM_IMAGE_GC_DAYS=0` 은 나이 조건 없음, 음수는 기본값 14일)

## 2. 알려진 한계

- fleet-gw 의 ws-stub 은 `WS_EXPECTED_TOKEN` 이 있을 때만 hello 토큰을 검사합니다(없으면 아무 토큰이나 허용). AC-P1-13 E2E 는 올바른 토큰 통과와 잘못된 토큰의 auth 실패를 모두 확인합니다.
- swap 을 virtual -> real 로 바꾸면 컨트롤러가 서비스 프록시를 svc 서브넷이 든 env 로 다시 만들고(토큰·볼륨·expose 유지) ready 를 기다린 뒤 Target 으로 전환합니다. 이 동안 프록시가 잠깐 끊깁니다.
- 프록시의 tcp-capture 단위 테스트는 IPv6 loopback(`::1`)이 필요합니다.
- google 모드 E2E 는 `stack.withToken(token)` 으로 `api`/`call`/`expose` 를 Bearer 토큰에 묶어 씁니다.
- `SIM_PROXY_SPOOL=false` 는 디스크 스풀을 끕니다 (M1 AC-22 테스트가 사용).

## 3. 아직 필요한 수동 GUI 확인

GUI 페이지는 happy-dom 렌더 테스트(`packages/protocol-server/test/client/*.test.js`, 녹화된 API 응답 사용)로 검증되지만,
실제 브라우저 확인은 여전히 권장됩니다 (1920x1080, 가로 스크롤 없음, 실시간 갱신).

| 페이지 | 렌더 테스트 | 수동 확인 |
| --- | --- | --- |
| Run 대시보드 | `dashboard-m3.test.js` | 트레이스 워터폴, 실시간 상태 표시 변화 |
| 서비스 페이지 | `service-m3.test.js` | swap 진행 표시, WebSocket 주입 |
| 로그 | `logs-m3.test.js` | 컨테이너 로그 스트림, 이벤트 재생 |
| 적합성 | `conformance-m3.test.js` | JSON-RPC/WS 결과 표시 |
| 베이스라인 diff | `baseline-diff.test.js` | 리비전 간 비교 화면 |
| Readiness | `readiness-page.test.js` | 매트릭스 색상/표시 |
| 호환성 레지스트리 | `compat-page.test.js` | 규칙 편집과 겹침 경고 |
| 아카이브 | `archives-page.test.js` | 목록, 다운로드, import |
| 관리자 | `admin-m3-page.test.js` | capacity, 서비스 토큰, 감사 로그 |

## 4. 실행 방법

```sh
node scripts/test-mongo.mjs          # 테스트용 MongoDB (airsim-test-mongo, :27018)
npm test                             # 단위 + GUI 렌더 테스트
npm run test:e2e                     # 모든 E2E (Docker 필요, AIRSIM_E2E=1 AIRSIM_DOCKER_TESTS=1)

# 파일 하나만 실행
AIRSIM_E2E=1 AIRSIM_DOCKER_TESTS=1 MONGODB_URI=mongodb://127.0.0.1:27018 \
  node --test packages/protocol-server/test/e2e/swap.test.js
```

E2E 는 프록시 이미지(`npm run build:proxy`)와 골든 픽스처 이미지(`bash examples/golden-store/fixtures/build.sh`)가 있어야 합니다.
Docker/E2E 가 없으면 해당 테스트는 건너뜁니다.
