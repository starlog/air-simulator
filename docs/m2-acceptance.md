# M2 수용 기준 검증 현황

PRD §13.1의 M2 범위 수용 기준 AC-1(전체 Golden 설정), AC-8, AC-11, AC-12, AC-13, AC-15, AC-23, AC-28을
어떤 테스트가 검증하는지 정리한다. M1 기준은 [m1-acceptance.md](m1-acceptance.md) 참고.

## 실행 방법

| 목적 | 명령 |
| --- | --- |
| 단위·통합 테스트(Docker 불필요, GUI 렌더 테스트 포함) | `npm test` (테스트용 MongoDB `airsim-test-mongo`를 자동 기동) |
| E2E(Docker 필요) | `npm run build:proxy && bash examples/golden-store/fixtures/build.sh` 후 `npm run test:e2e` |
| E2E 일부만 | `node scripts/test-mongo.mjs` 후 `AIRSIM_E2E=1 AIRSIM_DOCKER_TESTS=1 node --test --test-concurrency=1 packages/protocol-server/test/e2e/golden-full.test.js` |
| 프록시 오버헤드 벤치마크 | `npm run bench:proxy` (= `node scripts/bench/bypass-overhead.mjs --assert`) |
| 픽스처 이미지 빌드 | `bash examples/golden-store/fixtures/build.sh` (module-stub, web-client, ws-stub) |
| GUI 렌더 테스트 픽스처 갱신 (REST/팀 서버) | `node scripts/test-mongo.mjs` 후 `AIRSIM_E2E=1 node packages/protocol-server/test/client/record-fixtures.mjs` |
| GUI 렌더 테스트 픽스처 갱신 (JSON-RPC/WS 이벤트) | `node packages/protocol-server/test/client/record-rpc-ws-events.mjs` (Docker 이미지 불필요, 테스트 MongoDB만 필요) |

E2E 테스트는 `AIRSIM_E2E`가 없으면 `test.skip`으로 건너뛴다.

## 기준별 검증 위치

| AC | 검증 위치 | 비고 |
| --- | --- | --- |
| AC-1 (전체) | e2e/golden-full — `AC-1 (full): running run, ready proxies, Targets for every non-virtual service, none for ledger` | `examples/golden-store/sim.yaml`(store-api, store-db, fleet-gw, ledger, store-web) |
| AC-8 | e2e/meta-mismatch — `AC-8: metadata mismatch recompiles the plan to revision 2 and requests carry it` / `AC-8: strictMetadata fails the service with reason metadata-mismatch` | `examples/golden-store/meta-mismatch.yaml`. 보조: proxy probe-meta.test(메타데이터 probe가 `metadata` 필드로 전송), GUI service-page.test — `metadata mismatch warning box ...` |
| AC-11 | proxy jsonrpc.test — `AC-11: mixed batch - 1-element batch to the Target, 2 responses in order, 1 batch + 3 element events` | 프록시 단위 통합 테스트(실제 ingress + 인프로세스 Target). e2e/golden-full의 AC-28 테스트도 가상 서비스에 배치를 보낸다 |
| AC-12 | proxy ws.test — `AC-12: a T locationUpdate reaches the Target in S shape with a transform list`, `AC-12: Target pushes are synthesized to the T shape ...`, `AC-12: etaUpdated arrives repeatedly at the configured interval`, `AC-12: /v1/notifications is a synthesized channel ...` + e2e/golden-full — `AC-12: Fleet WS through the proxy (transform, triggers, synthesized channel, events)` | 변환 규칙 자체는 proxy transform.test. 이벤트 표시는 GUI logs-rpc-ws.test |
| AC-13 | 서버: e2e/dashboard-layout — `golden sim run: layout groups, card tabs and topology edges`, `AC-13: crashing a restart:on-failure Target shows restarting then healthy, layout.updated and header status`. GUI 렌더: client/dashboard-layout.test(`full golden run -> 5 group sections ...`, `SSE service.status restarting -> healthy updates the pill at once ...`), client/run-dashboard-page.test(`recorded run renders from the layout and a service.status SSE event updates the status pill`) | 시각적 부분(실제 브라우저에서 상태 pill이 2초 이내 변경)은 수동 GUI 확인 필요 |
| AC-15 | `npm run bench:proxy` (scripts/bench/bypass-overhead.mjs) | **이 개발 환경에서는 미충족**, 아래 참고 |
| AC-23 | client/dashboard-layout.test — `17 services -> compact list (one row per service), restart only for the owner/admin`, `compact list at a narrow width uses two-line rows`, `grid columns follow the viewport width ...` | happy-dom 렌더 테스트는 compact 모드·행 구조·그리드 열 수만 검증. 1920x1080 가로 스크롤 없음은 수동 GUI 확인 필요 |
| AC-28 | e2e/golden-full — `AC-28: virtual ledger simulates every Wallet Ledger RPC 2.0.0 method, calls and batches` | Target 컨테이너 없음·모든 method simulate. virtual 배지: client/dashboard-layout.test(`full golden run ...`의 virtual ledger) |

## AC-15 (프록시 오버헤드) 상태: 미충족

기준은 단일 홉 bypass 오버헤드 p95 3 ms 이하(1,000 req/s)이다. `npm run bench:proxy`는 현재 개발 Mac에서 **실패**한다.
이 문서는 통과를 주장하지 않는다.

벤치마크는 `GET /v1/categories`(직접)와 `GET /v2/categories`(실제 프록시 ingress 경유, bypass)를 autocannon으로 비교한다.
Target과 프록시는 별도 프로세스로 띄운다. 옵션: `--rate`(1000) `--duration`(20) `--connections`(50) `--rounds`(2) `--json`
`--assert`(p95 오버헤드 > 3 ms 또는 요청 실패 시 exit 1) `--profile <dir>`(프록시 프로세스의 V8 CPU 프로파일 저장)
`--baseline`(프록시 로직이 없는 최소 keep-alive Node 프록시도 측정해 추가 프로세스 홉 비용과 air-proxy 비용을 분리).

최근 측정(개발 Mac, 1000 req/s, 연결 50, 20초 x 2 라운드, `--baseline`):

| 구성 | p95 |
| --- | --- |
| 직접 (프록시 없음) | 2.09 ms |
| 최소 Node 프록시 (결정·캡처 없음) | 4.87 ms |
| air-proxy | 6.22 ms |

- air-proxy 오버헤드는 4.12 ms로 한계 3 ms를 넘는다.
- 최소 프록시 자체가 이미 2.78 ms p95를 추가하므로 이 머신에서는 Node 프로세스 홉 하나의 비용이 대부분이다.
  air-proxy는 최소 프록시 대비 약 1.35 ms p95를 더한다.
- 순차(부하 없음) 요청 p95: 직접 0.06 ms, 최소 프록시 0.12 ms, air-proxy 0.13 ms.
- CPU 프로파일: 요청당 프록시 CPU 약 0.08 ms, 프로세스는 대부분 유휴.
- Docker Desktop의 Linux 컨테이너 안에서의 실행은 측정 잡음이 너무 커서(직접 p95가 최소 프록시보다 높음) 사용할 수 없었다.

다음 단계: Linux 팀 서버에서 `npm run bench:proxy -- --baseline`으로 다시 측정하고, 필요하면 `--profile`로 프로파일을 확인한다.
그 결과가 나오기 전까지 AC-15는 충족으로 표시하지 않는다.

## 알려진 한계

- AC-13/AC-23의 시각적 부분은 자동화되지 않았다. 브라우저(1920x1080)에서 (1) compact 대시보드에 가로 스크롤이 없는지,
  (2) restart 중인 Target 카드의 상태 pill이 restarting → healthy로 2초 이내에 바뀌는지 수동으로 확인해야 한다.
  자동 테스트는 happy-dom 기반이라 실제 레이아웃·픽셀을 측정하지 않는다.
  → 2026-10-30 브라우저(Claude in Chrome, 1920x1080)로 확인: 서비스 17개 compact 대시보드는 가로 스크롤 없음,
  `__crash` 로 Target 을 죽이면 상태 pill 이 0.17초에 restarting, 0.32초에 healthy 로 바뀜(2초 이내).
- E2E(AC-1 전체, AC-8, AC-12, AC-13, AC-28)는 Docker, 프록시 이미지(`npm run build:proxy`), 픽스처 이미지가 필요하다.
- GUI 렌더 테스트는 기록된 픽스처(`packages/protocol-server/test/client/fixtures/*.json`)를 사용한다. API 응답 형태가 바뀌면
  위의 기록 스크립트로 갱신해야 한다.
- AC-11은 프록시 통합 테스트로 검증하며, 전체 스택 E2E에서는 가상 서비스(ledger)에 대한 호출·배치만 확인한다.
