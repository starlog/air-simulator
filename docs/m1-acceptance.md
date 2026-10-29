# M1 수용 기준 검증 현황

PRD §13.1의 P0 수용 기준 중 M1 범위(AC-1~7, 9, 10, 14, 16~22, 24~27, 29~31, 33, 47, 48)를
어떤 테스트가 검증하는지 정리한다. M1.5/M2 기준(AC-8, 11~13, 15, 23, 28, 35~46)은 제외.

E2E 실행: `npm run build:proxy && bash examples/golden-store/fixtures/build.sh` 후
`AIRSIM_E2E=1 node --test --test-concurrency=1 packages/protocol-server/test/e2e/*.test.js`

| AC | 검증 위치 | 비고 |
| --- | --- | --- |
| AC-1 | e2e/lifecycle — REST subset run: reaches running | |
| AC-2 | e2e/lifecycle — … isolates targets | 네트워크 1개·공개 포트 없음·store-web에서 접근 불가 |
| AC-3 | e2e/decisions — bypass, simulate, reject … | `/v1/categories` 수신, `x-air-decision`, traceId 2건 |
| AC-4 | e2e/m1-acceptance — AC-4 / AC-21 / AC-48 | stub 병합 `status: succeeded`, T Payment 스키마 검증 |
| AC-5 | e2e/decisions — … (Product.price) / proxy capture.test | 원인 요약이 breaking 원인을 먼저 표시 |
| AC-6 | e2e/decisions — DELETE → 410, 모듈 미호출 | |
| AC-7 | e2e/lifecycle — missing metadata … CLI exits 3 | |
| AC-9 | e2e/observability — resilience … | ingest 리스너를 60초 중지(서버 프로세스 전체 중지 대신) |
| AC-10 | e2e/lifecycle — … leaves nothing after stop / failFast … cleanup done | |
| AC-14 | 수동 GUI 확인 (Claude in Chrome) | traceId 필터 → egress+ingress 2건, 드로어 Authorization `Bearer ****abcd` |
| AC-16 | e2e/observability — expose | `peer.from = host`, 본문 포함 |
| AC-17 | e2e/observability — tcp / proxy capture.test (open→closed) | |
| AC-18 | e2e/m1-acceptance — AC-18 | 이벤트 `against: supported` + heartbeat `violations` 카운터 |
| AC-19 | e2e/lifecycle — audit | 감사 주기 30초 + 정지 시간 포함 40초 이내 |
| AC-20 | e2e/decisions — floor version | |
| AC-21 | e2e/decisions (405, legacy) + e2e/m1-acceptance (OPTIONS 204 + Allow) | |
| AC-22 | e2e/m1-acceptance — AC-22 | `SIM_PROXY_RING_SIZE`로 링 버퍼 축소, `dropped`가 heartbeat로 보고 |
| AC-24 | e2e/lifecycle — failFast … exits 4 / CLI exits 5 | |
| AC-25 | compiler-golden.test — server-ahead / compiler-plan.test | 단위 |
| AC-26 | e2e/observability — egress routing | |
| AC-27 | e2e/overlay-conformance — CLI resolves the relative compatFile … | |
| AC-29 | e2e/decisions — declared features: 3.6.0-dev.2 … | |
| AC-30 | compiler-golden.test — pending declaration of archive / compiler-plan.test | 단위 |
| AC-31 | e2e/overlay-conformance (passed·unsafe·no-fixture·drift·includeUnsafe·마스킹) + e2e/m1-acceptance (`airsim conform`, `failed(auth)`) | 모듈 stub `REQUIRE_BEARER` |
| AC-33 | e2e/overlay-conformance — overlay --only … | baseline은 로컬 파일(서버 baseline은 M1.5) |
| AC-47 | e2e/decisions — overlay --declare (출처 `cli`) + compiler-plan.test (`declared-stale`) | |
| AC-48 | e2e/observability — export + e2e/m1-acceptance (마스킹) | |

## 알려진 차이

- **AC-9**: 테스트는 Protocol Server 프로세스 전체가 아니라 ingest 리스너(프록시가 붙는 포트)만
  60초 중지한다. 프록시 입장에서는 같은 장애다.

## 결정 사항

- **simulate 요청 검증 (2026-10-29 결정)**: simulate 판정 operation에 대한 요청이 T 요청 검증에 실패하면
  합성하지 않고 `400 { code: "request-invalid", violations }`로 응답한다(엄격한 T 구현처럼 동작).
  위반은 이벤트 `validation`에 그대로 기록된다. `policies.validateRequests: off`이면 검증하지 않는다.
  bypass·reject 요청의 검증은 기록만 한다. 검증: proxy http.test, e2e/m1-acceptance(AC-4).
