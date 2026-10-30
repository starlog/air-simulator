# AIR Simulator — 제품 요구사항 문서 (PRD)

| 항목 | 내용 |
| --- | --- |
| 문서 버전 | 0.8.1 |
| 작성일 | 2026-10-29 |
| 대상 저장소 | `~/aircode/air-simulator` (신규) |
| 연관 저장소 | `~/aircode/protocol` (Protocol Designer — 프로토콜 저작 도구, 라이브러리로 재사용) |
| 상태 | 팀 공유 서버 확정 반영본 (변경 이력: 부록 C) |

> **번호 규칙**: 문서 절은 `§1`~`§14`, 기능 요구사항 그룹은 `FR-n`, 그룹 내부 소절은 `FR-n-A/B/C…`, 개별 요구사항은 `FR-n.m`, 수용 기준은 `AC-n`이다.

---

## 1. 개요

### 1.1 배경

`~/aircode/protocol`(Protocol Designer)은 REST / JSON-RPC 2.0 / WebSocket 프로토콜을 설계하고, **불변 스냅샷 버전**(`1.0.0`, `1.1.0`, `2.0.0` …)으로 릴리스하며, 두 버전 사이의 **의미론적 diff**(추가/삭제/변경, breaking 여부)를 계산한다. 데이터는 MongoDB(`protocol_designer` DB, docker `mongodb` 컨테이너)에 저장된다.

그러나 프로토콜이 새 버전으로 릴리스되어도, 실제 서버(docker 이미지로 배포되는 각 서비스)는 각자 다른 시점의 프로토콜만 구현하고 있다. 그 결과:

- 새 프로토콜 버전을 쓰는 클라이언트/연동 서비스를 **서버 구현이 끝나기 전에는** 통합 테스트할 수 없다.
- 여러 서비스가 서로 다른 버전을 구현한 상태에서 **어디가 구현되었고 어디가 비어 있는지** 한눈에 보이지 않는다.
- 서비스 간 트래픽이 실제로 프로토콜 정의를 따르는지 **관측·검증할 수단**이 없다.

### 1.1b 제품 목적 — 프로토콜 우선 병렬 개발의 조기 연동 테스트

여러 개발자가 각자의 모듈을 docker 이미지로 개발하고 각자 버전을 관리한다. 새 기능은 다음 순서로 진행된다.

1. **프로토콜 확정**: 새 버전의 기능을 정의하면 Designer에서 프로토콜을 먼저 확정(릴리스)한다. 예: Online Store API 2.0.0.
2. **병렬 개발**: 각 개발자가 자기 모듈에서 새 프로토콜을 구현한다. 진행 속도는 모듈마다 다르다.
3. **조기 연동**: **먼저 완료된 모듈(또는 모듈의 완료된 기능 일부)을 이 플랫폼에 올려**, 아직 끝나지 않은 다른 모듈의 새 기능은 프로토콜 정의로 시뮬레이션하면서 연동 테스트를 한다.
4. **점진 교체**: 다른 모듈이 완료될 때마다 이미지를 교체한다. 시뮬레이션 비율이 0이 되고 스키마 위반이 0건이면 그 프로토콜 버전의 통합이 끝난 것이다.

따라서 이 플랫폼은 "모든 모듈이 준비되기를 기다리지 않는 통합 테스트 환경"이며, 요구사항의 우선순위도 이 흐름을 기준으로 정한다(§3.2).

**배포 형태 (확정, §14.2 Q6): 팀 공유 서버.** 플랫폼은 팀이 함께 쓰는 Linux 서버 한 대에서 실행된다. 개발자는 자기 PC에서 모듈 이미지를 빌드해 서버로 **push**하고, 웹 GUI와 CLI로 같은 서버에 접속해 Run을 만든다. 모든 Run과 결과는 팀 전체가 볼 수 있다. 1인 로컬 모드(인증 없음, loopback 전용)는 개발·테스트 편의를 위해 함께 지원한다(FR-11.16).

### 1.2 제품 정의

**AIR Simulator**는 시뮬레이션 설정 하나로 여러 docker 컨테이너를 격리된 시뮬레이터 네트워크에 띄우고, 각 컨테이너 앞에 **전용 프록시(air-proxy)** 를 강제로 배치한다. 프록시는 컨테이너가 구현한 프로토콜 버전(컨테이너의 릴리스 버전에서 도출)과 시뮬레이션 대상 프로토콜 버전을 비교하여,

- 이미 구현된 기능의 트래픽은 **실제 컨테이너로 그대로 전달(bypass)** 하고,
- 아직 구현되지 않은 새 기능/변경된 기능은 **프로토콜 정의로부터 응답을 생성해 시뮬레이션(simulate)** 한다.

모든 트래픽은 **Protocol Server**로 전송·저장되며, Protocol Server의 Web GUI가 로드된 컨테이너 구성에 맞춰 **동적으로 생성된 레이아웃**으로 상태·트래픽 지표·상세 로그를 보여준다.

### 1.3 목표 (Goals)

| ID | 목표 | 측정 지표 |
| --- | --- | --- |
| G1 | 설정 파일 하나로 N개 컨테이너 + 프록시를 재현 가능하게 기동/종료 | `airsim up` → 모든 서비스 `healthy` 까지 수동 개입 0회, 종료 후 잔여 리소스 0개 |
| G2 | 서버 구현 완료 전에도 새 프로토콜 버전 기준 통합 테스트 가능 | T의 모든 operation이 bypass / simulate / reject 중 하나로 응답 (미처리 0건) |
| G3 | 서비스 간 트래픽 100% 프록시 경유 | 프록시를 거치지 않는 서비스 간 경로 0개 (네트워크 구조로 보장, §4.3). 정상 운영 시 이벤트 유실률 < 0.1% |
| G4 | 구현 격차(feature gap)를 서비스·operation 단위로 가시화 | GUI에서 서비스별 bypass/simulate 비율과 원인(diff 항목) 확인 가능 |
| G5 | 서비스 수·프로토콜 종류에 관계없이 GUI가 자동 구성 | 설정 변경 시 GUI 코드 수정 0줄 |
| G6 | 부분 구현 모듈과 미착수 모듈이 섞여 있어도 연동 테스트 가능 | 기능 단위 구현 선언(FR-2.9)과 가상 서비스(FR-1.11)로 어떤 진행 상태 조합이든 Run 구성 가능 |
| G7 | 먼저 완료된 모듈을 호출자 없이도 검증 | 적합성 테스트(FR-10)가 T 기준 operation별 통과/실패 리포트를 생성 |
| G8 | 프로토콜 버전별 팀 통합 진척도 가시화 | 버전 준비도 뷰(FR-8.21)에서 operation × 모듈별 상태(verified / unverified / simulated / failed) 확인 |
| G9 | 여러 개발자가 서버 한 대를 안전하게 공유 | 로그인한 팀원만 접근, 남의 Run은 보기만 가능, 개인별 동시 Run 한도, 유휴 Run 자동 종료 (FR-11) |

### 1.4 비목표 (Non-Goals)

- docker 이미지 **빌드** (개발자 PC나 각 모듈의 CI에서 한다). Run 실행 시점에 이미지는 **서버 로컬에 존재해야 한다**. 개발자는 `airsim image push`로 서버에 올린다(FR-11.5). 레지스트리 pull은 P1 옵션이다(FR-11.7). air-proxy 이미지는 본 저장소에서 서버에 빌드한다 (§8).
- 프로덕션 트래픽 처리, 고가용성, Kubernetes 지원
- 프로토콜 저작 기능 (Protocol Designer의 역할 — 본 제품은 읽기 전용 소비자)
- Designer 모델이 없는 트래픽의 **판정·시뮬레이션**. 이런 트래픽은 HTTP passthrough(전체 HTTP 캡처) 또는 L4 TCP passthrough(연결·바이트 계측)로만 기록한다 (FR-4.9). gRPC·UDP는 대상이 아니다.
- 하드코딩된 IP로의 외부 접속 관측 (네트워크로 차단은 되지만 기록할 수 없음, §14.1)
- 서비스 내부 비즈니스 로직의 완전한 재현 (시뮬레이션은 스키마 기반 응답 + 규칙 기반 stub 수준)

---

## 2. 용어

| 용어 | 정의 |
| --- | --- |
| **Run** | 하나의 시뮬레이션 설정으로 기동된 실행 단위. 고유 `runId`(예: `r-20261029-a1b2`)를 가진다. |
| **Service** | 설정에 선언된 하나의 컨테이너. `serviceId`는 Run 내에서 유일하며 DNS 이름으로 쓰인다. 형식 `^[a-z][a-z0-9-]{1,30}$`(밑줄 불가). 예약어: `target`, `proxy`, `host`, `unknown`, `airsim`, `driver`. |
| **Target container** | 사용자가 제공한 실제 서비스 이미지로 기동한 컨테이너. |
| **air-proxy** | 각 Target 앞에 1:1로 붙는 본 플랫폼의 사이드카 프록시 컨테이너. |
| **Ingress** | 다른 서비스/호스트 → Target 방향 트래픽. **판정(decision)은 Ingress에서만 수행한다.** |
| **Egress** | Target → 다른 서비스 방향 트래픽. Egress 홉은 판정 없이 목적지 프록시로 중계하며 기록만 한다 (`decision: passthrough`). |
| **Server metadata** | 컨테이너가 반드시 제공해야 하는 `serverName`, `releaseVersion` 및 (선택) 구현 프로토콜 정보. |
| **S (Supported version)** | Target이 실제로 구현한 프로토콜 버전 (releaseVersion에서 도출, FR-2-C). |
| **T (Target version)** | 이번 Run에서 시뮬레이션하려는 프로토콜 버전 (설정 `protocols`에서 지정). |
| **Operation** | 판정 단위. REST endpoint(`METHOD path`), JSON-RPC method, WebSocket channel 내 (방향, message). |
| **Classification** | S↔T diff로 계산한 operation의 상태: `unchanged`, `cosmetic`, `added`, `changed`, `removed`. 런타임에 어느 operation에도 매칭되지 않으면 `unknown`. |
| **Decision** | 런타임 처리 방식: `bypass`(Target 전달), `simulate`(합성 응답), `reject`(거부 응답 합성), `adapt`(변환 후 전달, P1), `passthrough`(판정 비대상: egress 홉·시스템 경로·HTTP/TCP passthrough 서비스). |
| **Routing Plan** | 서비스별로 컴파일된 operation → decision 테이블 + 시뮬레이션에 필요한 스키마/stub. 프록시가 로드한다. |
| **Traffic Event** | 프록시가 기록하는 교환 1건(HTTP 요청/응답, JSON-RPC 호출, WS 연결/메시지, TCP 연결, DNS 질의)의 로그 레코드. |
| **Control channel** | 프록시가 Protocol Server로 먼저 연결해 유지하는 명령 스트림 (Plan 갱신·flush·주입 등). 호스트 → 컨테이너 직접 접속을 쓰지 않기 위함 (§4.3). |
| **Protocol Server** | 프로토콜 데이터 제공, Plan 컴파일, Run 제어, 로그 수집·조회, Web GUI를 담당하는 호스트 프로세스 (본 PRD에서 신규 개발, Designer와 별도 프로세스 — 확정). |
| **Feature selector** | 기능 단위 구현 선언에 쓰는 operation 선택식: operation key(`POST /orders/{orderId}/payments`), glob(`POST /orders/*/payments` — `*`는 경로 세그먼트 하나), `tag:<REST 첫 태그>`(예: `tag:Payments`), `ns:<JSON-RPC 네임스페이스>`(예: `ns:transfer`), `channel:<WS 채널 주소>`. |
| **Baseline 설정** | 팀이 공유하는 기준 Run 설정(각 모듈의 현재 기준 이미지). **서버에 이름과 revision으로 저장**되며(`baseline:<name>[@rev]`), 개발자는 자기 모듈의 이미지만 바꿔서(overlay) 실행한다 (FR-1.15, FR-11.8). |
| **User / Role** | 팀 서버 사용자. Google 계정으로 로그인하며 역할은 `admin`(baseline·호환성 규칙·한도·전체 Run 관리) 또는 `member`(Run 생성·자기 Run 제어·이미지 push)다 (FR-11). |
| **Run 소유자** | Run을 만든 사용자. 소유자와 admin만 그 Run을 제어(중지·swap·적합성 실행·삭제)할 수 있고, 다른 팀원은 조회만 한다. |
| **Image push** | 개발자 PC의 로컬 이미지를 서버 docker로 전송하는 것 (`docker save` 스트림 → 서버 `docker load`, FR-11.5). |
| **Driver** | 플랫폼 내장 가상 클라이언트 컨테이너(air-proxy 이미지, driver 모드). 적합성 테스트·시나리오 요청을 대상 서비스의 Ingress로 보낸다 (FR-10). serviceId `driver`는 예약어. |
| **적합성 테스트 (Conformance)** | T 정의에서 요청을 생성해 서비스에 보내고 응답을 T 스키마로 검증하는 operation 단위 테스트 (FR-10). |

---

## 3. 사용자와 시나리오

### 3.1 페르소나

| 페르소나 | 니즈 |
| --- | --- |
| 클라이언트/연동 개발자 | 서버 구현 전에 새 프로토콜(v2) 기준으로 개발·테스트하고 싶다. |
| 서버 개발자 | 내 릴리스가 대상 프로토콜 중 어디까지 구현했는지, 남은 격차가 무엇인지 알고 싶다. |
| QA / 통합 테스트 담당 | 여러 서비스 조합을 재현 가능하게 띄우고, 트래픽을 근거로 결함을 리포트하고 싶다. |
| 프로토콜 설계자 | 설계한 버전이 실제 트래픽에서 어떻게 쓰이는지, 스키마 위반이 있는지 보고 싶다. |

### 3.2 팀 개발 워크플로와 기능 매핑

| 워크플로 단계 (§1.1b) | 개발자가 하는 일 | 플랫폼 기능 | 우선순위 |
| --- | --- | --- | --- |
| 1. 프로토콜 확정 | Designer에서 2.0.0 릴리스 | 카탈로그·버전 고정(FR-3), 새 버전 감지(FR-3.6) | P0 / P1 |
| 2. 기준 환경 준비 | 팀이 baseline 설정에 각 모듈의 현재 이미지와 T=2.0.0을 지정 | baseline + overlay(FR-1.15), compat 규칙(FR-2-C) | P0 |
| 3a. 내 모듈 일부 완료 | 이미지 라벨에 "1.1.0 + 완료한 기능 목록(`featuresVersion: 2.0.0`)"을 선언하고 빌드 — 다시 빌드하지 않고 Run에서만 바꾸려면 `--declare` | 기능 단위 구현 선언(FR-2.9) → 완료 기능만 bypass | P0 |
| 3'. 서버에 올리기 | `airsim image push aircode/store-api:3.6.0-dev.2` | 이미지 push·메타데이터 미리보기·중복 전송 생략(FR-11.5, 11.6) | P0 |
| 3b. 내 모듈 전부 완료 | 라벨 또는 compat에서 2.0.0 구현 선언 | S=T → 전부 bypass | P0 |
| 3c. 아직 이미지가 없는 모듈 | (다른 개발자) — | 가상 서비스(FR-1.11) | P0 |
| 4. 내 모듈만 바꿔 연동 | `airsim up --baseline store-v2 --image store-api=…:3.6.0-dev.2` | 서버 baseline(FR-11.8), overlay CLI(FR-1.15), 재시작(FR-1.12), 실행 중 교체(FR-1.12b, P1), 개인 Run 한도·TTL(FR-11.9, 11.10) | P0 |
| 5a. 내가 클라이언트일 때 | 내 모듈이 상대 모듈의 새 기능을 호출 | 상대 프록시가 미구현 기능을 simulate, **내 요청을 T로 검증**(FR-6.8) | P0 |
| 5b. 내가 서버일 때 (호출자 미완성) | 호출해 줄 모듈이 아직 없음 | **적합성 테스트**: Driver가 T 기준 요청을 생성해 검증(FR-10.1) | P0 |
| 6. 결과 확인 | 구현이 T를 지키는지, 남은 격차가 무엇인지 확인 | bypass 응답 검증(FR-6.10), 커버리지 표(FR-8.3), 적합성 리포트(FR-8.22) | P0 |
| 7. 팀 진척 공유 | 버전 2.0.0의 모듈별 완료 현황 공유 | 버전 준비도 뷰(FR-8.21), CI assert(FR-9.5) | P1 |

### 3.3 핵심 시나리오 (Golden Scenario)

> 실제 `protocol_designer` DB의 **Online Store API**(1.0.0 / 1.1.0 / 2.0.0) 데이터를 기준으로 한다. 1.1.0 → 2.0.0 은 18개 operation: unchanged 3, changed 11, added 3, removed 1 (부록 A). 설정 전문은 §6.1.

1. 픽스처 이미지 `aircode/store-api:3.4.1`은 라벨로 `serverName=store-api`, `releaseVersion=3.4.1`**만** 선언한다(`io.aircode.sim.protocols` 없음). 설정의 호환성 규칙 `store-api >=3.2.0 <3.6.0 → Online Store API@1.1.0`에 의해 S=1.1.0이 되고, `supportedResolvedBy = compat:<ruleId>`로 기록된다.
2. 설정은 T를 `Online Store API@2.0.0`으로 지정한다. `store-web`(웹 UI를 가진 클라이언트, HTTP passthrough)이 `store-api`를 호출하고, `store-api`는 `store-db`(mongo, TCP)를 사용한다.
3. `airsim up examples/golden-store/sim.yaml` → Protocol Server가 1.1.0 ↔ 2.0.0 diff로 Plan을 만든다.
   - `GET /categories`, `GET|POST /products/{productId}/reviews` → **bypass** (경로 `/v2/...` → `/v1/...`로 재작성)
   - `POST /orders/{orderId}/payments` (2.0.0에서 추가) → **simulate**
   - `GET /products/{productId}` (`Product.price`: number → Money) → **simulate**
   - `POST /orders` (request body `CreateOrderRequest` → `OrderCreate`, 필수 헤더 `Idempotency-Key` 추가) → **simulate**
   - `DELETE /products/{productId}` (2.0.0에서 삭제) → **reject** (기본 `410 Gone`)
   - `store-api → store-db` 연결 → **passthrough** (L4, 연결·바이트 기록)
4. 개발자가 GUI의 Run 화면에 표시된 store-web expose URL(예: `http://airsim.team:20417`, 자동 할당 포트)로 웹 UI를 연다. store-web이 `http://store-api:8080/v2/...`를 호출하면 store-web 프록시(egress, 기록) → store-api 프록시(ingress, 판정) 순으로 처리되고, 모든 교환이 Protocol Server로 전송된다.
5. GUI의 `store-api` 카드에 정적 격차(bypass 3 / simulate 14 / reject 1 operation), 호출량 기준 비율, operation별 판정 원인(diff 항목)이 표시된다. 상세 로그에서 각 요청의 원문과 판정 근거를 확인한다.
6. store-api 개발자가 결제 기능만 먼저 완료한 `store-api:3.6.0-dev.2`를 만든다. 라벨은 `protocols=[{"name":"Online Store API","version":"1.1.0","featuresVersion":"2.0.0","extraFeatures":["POST /orders/*/payments","GET /orders/*/payments"]}]`로 선언한다. `airsim up sim.yaml --image store-api=aircode/store-api:3.6.0-dev.2`로 실행하면 결제 2개 operation은 bypass(decidedBy `declared`)로 바뀐다. `airsim conform <runId> --service store-api`로 적합성 리포트를 확인한다(FR-10.1).
7. 서버팀이 `store-api:3.6.0`(2.0.0 전체 구현)을 내놓으면 이미지 태그만 바꿔 재실행한다. 전 operation이 bypass이고 **bypass 응답의 S(=T) 스키마 위반 0건 + 적합성 테스트 전부 통과**이면 구현 완료로 판단한다.

### 3.4 부가 시나리오

- **가상 서비스(virtual service)**: 개발이 아직 시작되지 않아 이미지가 없는 모듈을 `virtual: true`로 선언 → 프록시만 떠서 전 operation simulate (완전한 mock 서버).
- **혼합 버전 체인**: A(프로토콜 X v2 구현) → B(X v1 구현) → C(프로토콜 Y v3 구현). 각 Ingress 프록시가 자기 Target 기준으로 독립 판정한다.
- **WebSocket 신규 push**: `fleet-gw:1.8.0`(Fleet Dispatch Realtime API 1.0.0 구현) + T 2.0.0. 2.0.0의 `etaUpdated`(server → client 신규)를 서버가 보내지 않으므로 프록시가 `interval` 트리거로 합성 주입한다. `/notifications` 채널(신규)은 프록시가 채널 전체를 합성한다.

---

## 4. 시스템 아키텍처

### 4.1 구성 요소

| 구성 요소 | 실행 형태 | 책임 |
| --- | --- | --- |
| **Protocol Server** (`packages/protocol-server`) | 팀 서버의 호스트 Node.js 22 프로세스 (docker socket 접근) | ① 프로토콜 카탈로그(Designer DB 읽기) ② Plan Compiler ③ Run Controller(docker 제어, 감사, reconcile) ④ 메타데이터·호환성 해석 ⑤ Ingest + Control channel ⑥ 조회/집계 API ⑦ 실시간 스트림(SSE) ⑧ Web GUI ⑨ 인증·권한·한도 ⑩ 이미지 수신·관리 ⑪ baseline 저장소 ⑫ 감사 로그 |
| **리버스 프록시** (Caddy 또는 nginx, 기존 운영 도구) | 팀 서버 | TLS 종단, `https://airsim.<team-domain>` → `127.0.0.1:4300`. 대용량 업로드(이미지 push) 스트리밍 허용 |
| **air-proxy** (`packages/proxy`) | docker 이미지 `aircode/air-proxy:<ver>`, Target마다 1개 | Ingress 판정·합성, Egress 중계·기록, HTTP/L4 passthrough, DNS 스텁(P1), Target health/메타데이터 프로브, 이벤트 배치 전송, 지표 사전 집계 |
| **Driver** (air-proxy 이미지, driver 모드) | Run마다 1개 (적합성/시나리오 테스트 시) | 가상 클라이언트: T 정의로 요청을 생성해 대상 서비스 Ingress로 전송, 결과 보고 (FR-10) |
| **airsim CLI** (`packages/cli`) | **개발자 PC** CLI (npm 전역 설치) | 팀 서버 API의 얇은 클라이언트: `login`, `image push/ls/rm/adopt`, `baseline ls/get/push`, `validate`, `plan`, `up`, `down`, `status`, `extend`, `logs`, `prune`, `restart`, `conform` (P1: `swap`, `scenario`, `assert`). 개인 토큰으로 인증하고(FR-11.3), baseline overlay(`--image`, `--virtual`, `--only`, `--declare`)와 로컬 파일 참조를 해석해 전송한다 (FR-1.14, FR-1.15) |
| **shared** (`packages/shared`) | 라이브러리 | 설정 스키마(zod), Plan/Event 타입, operation key 유틸, semver range |
| Protocol Designer (`~/aircode/protocol`) | 기존 앱 (:4000) | 프로토콜 저작·릴리스 (변경 최소화, 라이브러리로 재사용) |
| MongoDB (`mongodb` docker 컨테이너, standalone) | 기존 | `protocol_designer` DB(읽기 전용) + `air_simulator` DB(신규) |

**설계 결정 (확정, §14.2 Q1) — Protocol Server를 Designer와 별도 프로세스로 둔다.**
Designer는 GitHub 토큰을 보관하므로 `127.0.0.1`에만 바인딩한다. 반면 Protocol Server의 Ingest는 컨테이너에서 접근할 수 있어야 하므로 바인딩 조건이 다르다(§7). 두 서버를 분리하되, Designer 모듈(`versioning.js`, `store.js`의 `createStore`, `generators/schema.js`, `generators/openapi.js`의 `normalizePath`, `shared/wire.js`)은 **라이브러리로 import**하여 diff·샘플 생성 로직을 단일 소스로 유지한다 (§11.1).

### 4.2 전체 구조

```mermaid
flowchart LR
    subgraph DevPC["개발자 PC (여러 명)"]
        CLI[airsim CLI]
        BR[Browser]
        LD[[로컬 docker<br/>모듈 이미지 빌드]]
    end
    subgraph Host["팀 서버 (Linux)"]
        RP["리버스 프록시 (TLS)<br/>https://airsim.team"]
        PS["Protocol Server<br/>GUI/API 127.0.0.1:4300<br/>Ingest :4310 (토큰)"]
        PD["Protocol Designer :4000"]
        M[(MongoDB<br/>protocol_designer · air_simulator)]
        DS[[docker.sock]]
    end
    G["Google OAuth"]
    LD -. "docker save" .-> CLI
    CLI -- "HTTPS + 개인 토큰<br/>(image push, up, conform…)" --> RP
    BR -- "HTTPS + 로그인 세션" --> RP
    RP --> PS
    PS -. "OIDC" .-> G
    BR -- "expose (자동 할당 포트)" --> WP
    PD --> M
    PS --> M
    PS --> DS

    subgraph "Run r-xxx"
        subgraph "svc_store-web (internal)"
            W[store-web]
        end
        WP[air-proxy · store-web]
        AP[air-proxy · store-api]
        DP[air-proxy · store-db]
        subgraph "svc_store-api (internal)"
            A[store-api:3.4.1]
        end
        subgraph "svc_store-db (internal)"
            D[(store-db mongo:7)]
        end
    end
    WP -- "ingress http passthrough" --> W
    W -- "egress http://store-api:8080" --> WP
    WP -- "sim net (정적 IP)" --> AP
    AP -- "bypass" --> A
    A -- "egress mongodb://store-db:27017" --> AP
    AP -- "sim net, L4" --> DP --> D
    WP & AP & DP -. "ctl net: control channel · events · heartbeat" .-> PS
```

### 4.3 네트워크 토폴로지 (프록시 강제)

Run 하나당 다음 docker 네트워크를 생성한다. docker 객체 이름의 구분자는 `_`이며(serviceId에는 `_`를 쓸 수 없으므로 이름 충돌이 없다), 모든 객체에 `io.aircode.sim.run=<runId>` 라벨을 붙인다.

| 네트워크 | 이름 | internal | 연결 대상 | 용도 |
| --- | --- | --- | --- | --- |
| Control | `airsim_<runId>_ctl` | false | 모든 air-proxy (**기본 네트워크로 create**) | 프록시 → Protocol Server, `expose` 포트 공개 |
| Sim | `airsim_<runId>_sim` | true | 모든 air-proxy (정적 IP) | 프록시 ↔ 프록시 간 서비스 트래픽 |
| Service | `airsim_<runId>_svc_<serviceId>` | true | Target 1개 + 그 프록시 1개 | Target ↔ 자기 프록시 전용 |

**강제 규칙**

1. **Target은 자기 Service 네트워크에만 연결**된다. Sim/Control 네트워크, `host` 네트워크 모드, 공개 포트(`ports`)를 가질 수 없으며, 설정에서 요구하면 검증 단계에서 거부한다.
2. Service 네트워크는 `internal: true`이므로 Target은 인터넷과 호스트에 직접 나갈 수 없다. Target이 접근 가능한 유일한 상대는 자기 프록시다.
3. **Egress DNS**: 프록시는 Service 네트워크에서 **다른 모든 서비스의 `serviceId`를 DNS alias**로 가진다. Target이 `http://ledger:9000`을 호출하면 자기 프록시의 Service IP로 해석되어 Egress 리스너로 들어온다. 프록시는 Target을 고정 alias `target`으로 접근한다.
4. **피어 주소는 DNS로 해석하지 않는다.** 여러 네트워크에 연결된 컨테이너에서 Docker 내장 DNS가 자기 alias를 돌려줄 수 있어 루프가 생기기 때문이다. Run Controller가 Sim 서브넷에서 프록시마다 **정적 IP**를 할당하고, Plan의 `egress.destinations`에 `{serviceId, port, simIp}`를 넣는다. 프록시는 이 IP로만 피어에 연결한다.
5. 결과적으로 서비스 A → B 호출 경로는 항상 `A → A-proxy(egress, passthrough 기록) → B-proxy(ingress, 판정) → B`이다. 두 홉 모두 기록되며 `x-air-trace-id`로 묶인다. B-proxy는 **소스 IP(Sim 정적 IP)로 호출자 serviceId를 식별**한다 (`peer.from`).
6. **Egress 목적지 결정**: 리스너 포트에 목적지 서비스가 하나뿐이면 Host 헤더와 무관하게 그 목적지로 보낸다. 같은 포트에 여러 HTTP 목적지(B:8080, C:8080)가 있으면 `Host` 헤더의 호스트명(포트 제외)을 serviceId로 보고 구분한다. 모르는 Host는 `502` + `unknown-destination` 이벤트로 처리한다. 같은 포트에 TCP 목적지가 둘 이상이면 구분할 수 없으므로 **설정 검증 오류**로 처리한다.
7. **리스너 바인딩**: Ingress는 Sim IP와 Control IP(`expose` 용), Egress는 Service IP에 바인딩한다. 프록시는 기동 시 자기 인터페이스를 서브넷으로 식별하여 바인딩한다. 정적 할당은 Sim IP만 한다. 서브넷은 `SIM_SUBNET_POOL`(기본 `10.231.0.0/16`)에서 Run당 /20, 네트워크당 /26으로 나눈다.
8. **호스트 접근(`expose`)**: 포트는 프록시 컨테이너에만 `<EXPOSE_HOST>:<hostPort>`로 publish한다. 팀 서버에서는 `EXPOSE_HOST`가 팀 네트워크 인터페이스이고, hostPort는 기본 자동 할당이다(FR-11.11). 로컬 모드에서는 `127.0.0.1`이다. 프록시는 Control 네트워크로 create(=published port의 DNAT 대상)하고, Sim/Service 네트워크는 start 전에 connect한다. sim·svc는 internal이라 게이트웨이가 없으므로 기본 경로는 연결 순서와 무관하게 항상 Control로 잡힌다(검증됨). 따라서 `gw-priority`는 필요 없다. 호스트에서 들어온 요청은 소스 IP가 Control 게이트웨이이므로 이것으로 `peer.from: host`를 판별한다(검증됨).
9. **호스트 → 컨테이너 직접 접속을 사용하지 않는다.** macOS Docker Desktop에서는 호스트가 컨테이너 IP에 도달할 수 없다. 그래서 health 프로브, 메타데이터 조회, Plan 갱신, flush, WS 주입은 모두 **프록시가 수행하고 Control channel(§7.2)로 보고·수신**한다.
10. **DNS 스텁 (P1)**: Target 컨테이너의 `dns`를 자기 프록시의 Service IP로 지정한다. 프록시는 Run에 없는 이름에 NXDOMAIN을 반환하고 `kind: dns` 이벤트(`egress-blocked`)로 기록한다. 하드코딩된 IP로의 시도는 internal 네트워크에서 차단만 되고 기록되지 않는다 (비목표 §1.4).
11. **우회 감사(Bypass audit)**: 기동 직후와 이후 30초마다 Run Controller가 `docker inspect`로 규칙 1·2(네트워크 수, 네트워크 구성원, 공개 포트, network mode)를 검사한다. 위반 시 서비스를 `violation` 상태로 표시하고 `run.audit.onViolation: stop|warn`(기본 `stop`)에 따라 처리한다.
12. 외부(인터넷) Egress 허용 목록은 P2 (FR-4.8).
13. **Driver**: Driver 컨테이너는 Control + Sim 네트워크에만 연결되고, Run Controller가 **Prepare 때 미리 확보한** 정적 Sim IP를 가진다(그래야 모든 서비스 Plan의 `peers`에 처음부터 넣을 수 있다). Driver는 서비스와 같은 방식으로 자기 ingest 토큰(serviceId `driver`)을 받는다(Target이 없으므로 Service 네트워크 없음). 다른 프록시는 `peers` 맵으로 Driver 요청을 `peer.from: driver`로 식별한다. Driver의 요청은 일반 서비스 호출과 똑같이 대상 서비스의 Ingress를 거쳐 판정·기록된다.

### 4.4 데이터 흐름 요약

1. **Prepare**: CLI/GUI → `POST /api/sim/runs` (설정) → 인증·권한 → baseline 병합 → 검증 → 한도·수용 검사(FR-11.9) → 이미지 존재 확인(Target + air-proxy) → 메타데이터 추출(라벨/env) → S 해석(호환성 규칙) → 서비스별 Plan 컴파일 → 저장.
2. **Start**:
   1. 네트워크를 생성한다.
   2. 프록시를 Control 네트워크로 create한 뒤 Sim·Service 네트워크를 connect하고 start한다.
   3. 프록시는 Plan을 받아오고 Control channel을 연결한 뒤 `ready`를 보고한다.
   4. Target을 `dependsOn` 순서로 기동한다.
   5. 프록시가 Target health를 프로브해 보고하고, 메타데이터 엔드포인트로 런타임 검증을 한다. 결과가 다르면 Plan을 재컴파일해 반영한다.
   6. 모든 서비스가 healthy가 되면 Run이 `running`이 된다.
3. **Run**: 프록시가 트래픽을 처리하고 이벤트 배치·heartbeat를 Ingest로 보낸다. Protocol Server는 이를 저장·집계해 SSE로 GUI에 푸시한다.
4. **Stop**:
   1. Target을 `dependsOn` 역순으로 중지한다.
   2. Control channel로 `flush`를 지시하고 최대 10초 기다린다.
   3. 프록시를 중지하고 컨테이너·네트워크를 제거한다.
   4. 로그·지표는 retention 정책(FR-7.10)에 따라 보존한다.

---

## 5. 기능 요구사항

우선순위: **P0** = MVP 필수, **P1** = 1차 확장, **P2** = 후속.

### FR-1. 시뮬레이션 설정과 컨테이너 로딩

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-1.1 | 시뮬레이션 설정은 YAML(또는 JSON) 파일이며 `apiVersion: airsim/v1`을 따른다. 필드 정의는 §6.1 필드 레퍼런스가 정본이다. zod로 검증하고, 오류는 경로(`services[2].serves[0].port`)와 함께 **모두** 보고한다. | P0 |
| FR-1.2 | 설정에 선언된 서비스마다 Target 컨테이너 1개 + air-proxy 1개를 기동한다. | P0 |
| FR-1.3 | 이미지가 **서버 docker에** 있는지 `docker image inspect`로 확인한다. 없으면 Prepare 단계에서 Run을 `failed`로 끝내고, 누락 이미지 목록과 `airsim image push <ref>` 안내를 보고한다(레지스트리 pull 허용 시 FR-11.7). air-proxy 이미지도 같은 방식으로 확인하며, Protocol Server와 major 버전이 같아야 한다. | P0 |
| FR-1.4 | 서비스 옵션: `env`, `command`, `entrypoint`, `workingDir`, `files`(설정 파일 주입, FR-11.12), `resources`(cpu, memory — 미지정 시 서버 기본값, FR-11.9). 호스트 bind `volumes`는 admin만 쓸 수 있다(FR-11.12). | P0 |
| FR-1.4b | 추가 옵션: `envFile`, `tmpfs`, `user`, `labels`. | P1 |
| FR-1.5 | `dependsOn: [{service, condition: started|healthy}]` 순서로 기동하고, 역순으로 중지한다. 순환 의존은 검증 오류. | P0 |
| FR-1.6 | Health 판정 우선순위: ① 이미지 `HEALTHCHECK`(docker 상태로 판독) → ② 설정 `healthcheck.http` / `healthcheck.tcp` → ③ 없으면 `started` 즉시 healthy. ②는 **프록시가 Service 네트워크에서 Target으로 프로브**해 heartbeat로 보고한다(프로브 트래픽은 `system: true`). `startupTimeout`을 넘기면 서비스는 `unhealthy`가 되고 `failFast`에 따라 처리한다(FR-9-A). | P0 |
| FR-1.7 | 컨테이너 이름: `airsim_<runId>_<serviceId>`, `airsim_<runId>_<serviceId>_proxy`. 라벨: `io.aircode.sim.run`, `io.aircode.sim.service`, `io.aircode.sim.role=target|proxy`. | P0 |
| FR-1.8 | Target `restart: no|on-failure[:N]` (기본 `no`). 재시작 횟수와 종료 코드를 서비스 상태에 기록한다. | P0 |
| FR-1.8b | 프록시 컨테이너는 항상 `restart: on-failure:5`로 기동한다. 프록시가 down이면 Target은 고립된다(설계상 우회 경로 없음). 서비스는 `degraded`, Run은 `degraded`가 된다. 5회를 넘기면 서비스 `proxy-failed`. | P0 |
| FR-1.9 | 동시 Run 지원 (서버 전체 기본 최대 10개 `SIM_MAX_RUNS`, 사용자당 한도는 FR-11.9). Run마다 서브넷이 분리된다. | P0 |
| FR-1.10 | 변수 치환: 설정 내 `${VAR}` / `${VAR:-default}`를 CLI 환경변수와 `--set key=value`로 치환한다. 치환은 CLI에서 수행한다. | P0 |
| FR-1.11 | 가상 서비스: `virtual: true`이면 Target 없이 프록시만 기동하고, 모든 operation을 simulate한다(미착수 모듈 대체). 메타데이터는 필요 없고 S는 `none`이다. 대시보드·토폴로지에 `virtual` 배지를 표시한다. | P0 |
| FR-1.12 | **재시작**: `airsim restart <runId> <svc>`는 Prepare 때 고정한 **image ID**로 Target을 다시 만든다(태그가 그 사이 바뀌어도 같은 내용). `files`는 다시 주입한다. | P0 |
| FR-1.12b | **실행 중 이미지 교체(swap)**: `airsim swap <runId> <svc> --image <ref>|--virtual`. 순서: ① 새 이미지 존재·플랫폼 확인 → 메타데이터 판독 → Plan 컴파일까지 **기존 Target을 건드리지 않고** 검증(실패하면 아무것도 바꾸지 않음) ② 서비스 상태 `swapping`, 프록시는 그 서비스의 bypass 요청에 `503 {code: swapping}`(Retry-After)로 응답 ③ 기존 Target 중지 ④ 새 Plan을 프록시에 반영 ⑤ 새 Target 생성(`files` 재주입)·기동·health ⑥ 실패 시 이전 이미지 ID·Plan으로 롤백. virtual → 실제 전환은 Service 네트워크를 만들고 프록시에 connect한 뒤 진행한다. 이력(`swaps`)은 Run에 기록하고 GUI 타임라인에 표시한다. 다른 서비스와 프록시는 유지한다. | P1 |
| FR-1.13 | `replicas: N` (같은 프록시 뒤 라운드로빈). | P2 |
| FR-1.14 | **로컬 파일 참조**: 설정은 API로 내용만 전송되므로, CLI가 전송 전에 설정 파일 위치를 기준으로 해석한다. `files[].from`·`compatFile`·`envFile`은 내용을 읽어 인라인(`files[].content`, `compat`, `env`)하고, 로컬 `extends` 파일은 병합해서 보낸다(서버 baseline `baseline:<name>`은 서버에서 병합). GUI 업로드에서는 상대 경로 참조(`compatFile`, 상대 bind 경로)를 검증 오류로 처리한다. | P0 |
| FR-1.15 | **Baseline + overlay**: 설정은 `extends: baseline:store-v2[@rev]`(서버 baseline, 서버에서 병합 — FR-11.8) 또는 `extends: ./baseline.yaml`(로컬 파일, CLI에서 병합)로 다른 설정을 상속한다(여러 단계 가능, 순환 금지). 설정 파일 없이 `airsim up --baseline store-v2 --image …`도 된다. 병합 규칙은 §6.1.2를 따르되, `services`는 `id` 기준으로 항목 단위 병합하고 `protocols`/`compat`는 키(ref / serverName+protocol+range) 기준으로 병합한다. **CLI overlay 옵션**: `--image <svc>=<ref>`(이미지 교체, virtual 서비스였으면 `virtual: false`로 전환), `--virtual <svc>`(가상으로 대체), `--declare <svc>:+<selector>` / `:-<selector>`(Run 단위 extra/pending 기능 선언 추가, FR-2.9), `--only <svc,…>`. **`--only` 규칙**: 나열한 서비스와 그 `dependsOn` 폐쇄만 실제로 기동한다. 그 밖의 서비스는 Designer 프로토콜을 서빙하면 virtual로 대체하고, passthrough(`http`/`tcp`)만 서빙하면 제외한다. 실제 기동 서비스가 제외된 서비스로 egress가 필요하면(`dependsOn`·`consumes`·env의 호스트명으로 판단할 수 없으므로 Plan의 egress 대상 기준) validate 경고 `excluded-destination`. 우선순위: 명시적 `--image`/`--virtual` > `--only` 자동 대체. 존재하지 않는 serviceId는 오류. 최종 병합 결과는 Run의 `config`에, overlay 내역은 `config.overlay`에 남긴다. | P0 |

### FR-2. 서버 메타데이터 추출 계약 (Air Metadata Contract v1)

`virtual`이 아닌 모든 Target은 **serverName**과 **releaseVersion**(semver)을 아래 (A)/(B)/(C) 중 최소 하나로 **스스로 제공해야 한다.** 예외는 라벨을 붙일 수 없는 서드파티 이미지뿐이며, 이 경우에만 (D) 설정 오버라이드를 명시적으로 허용한다. 구현 프로토콜 선언(`protocols`)은 선택이며, 없으면 호환성 규칙으로 도출한다(FR-2-C).

#### FR-2-A. 제공 방법

**(A) 이미지 라벨 — 권장, 기동 전 판독 가능**

```dockerfile
LABEL io.aircode.sim.server.name="store-api" \
      io.aircode.sim.server.version="3.4.1" \
      io.aircode.sim.protocols='[{"name":"Online Store API","version":"1.1.0","port":8080}]' \
      io.aircode.sim.meta.endpoint=":8080/.well-known/air-meta"
```

- OCI 폴백: `io.aircode.sim.server.*` 라벨이 없을 때, `org.opencontainers.image.title`과 `org.opencontainers.image.version`이 **둘 다 있고 version이 semver일 때만** 쓴다. 이때 출처는 `label-oci`이며 `unverified`로 표시한다(베이스 이미지 라벨이 상속되기 때문. 예: `mongo:7`에는 ubuntu 베이스의 `version=22.04`만 있음).

**(B) 런타임 메타데이터 엔드포인트 — 권장, 실제 동작 검증용**

`GET /.well-known/air-meta` (포트/경로는 라벨 `io.aircode.sim.meta.endpoint` 또는 설정 `metadata.endpoint`)

```json
{
  "schema": "air-meta/v1",
  "serverName": "store-api",
  "releaseVersion": "3.4.1",
  "build": { "commit": "9f1c2ab", "builtAt": "2026-10-20T03:12:00Z" },
  "protocols": [
    { "name": "Online Store API", "version": "1.1.0", "port": 8080,
      "extraFeatures": ["POST /orders/{orderId}/payments"] }
  ]
}
```

- `extraFeatures` / `pendingFeatures`: 기능 단위 구현 선언(FR-2.9). 같은 필드를 (A) 라벨의 `io.aircode.sim.protocols` JSON, (C) `AIR_PROTOCOLS`, 설정 `serves[]`에서도 쓸 수 있다.

**(C) 이미지 환경변수** — `AIR_SERVER_NAME`, `AIR_SERVER_VERSION`, `AIR_PROTOCOLS`(JSON). 이미지 `Config.Env`에서 판독한다.

**(D) 설정 오버라이드** — `services[].metadata` + `metadataOverride: true`. GUI에 `unverified` 배지를 표시한다.

#### FR-2-B. 해석 규칙

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-2.1 | 기동 전 우선순위는 다음과 같다. `metadataOverride: true`이면 (D)를 쓴다. 그렇지 않으면 **(A) 전용 라벨 > (C) 환경변수 > (A) OCI 폴백** 순이다. 셋 다 없고 (B)가 선언되어 있으면 S를 기동 후 확정한다(FR-2.3). 이 경우 Plan은 "전 operation simulate" 임시본으로 시작했다가 확정본으로 교체된다. 어느 방법도 없으면 Prepare 실패(`metadata-missing`). | P0 |
| FR-2.2 | releaseVersion은 semver여야 한다(`v` 접두어는 정규화). 아니면 `metadata-invalid`. | P0 |
| FR-2.3 | (B)가 선언되어 있으면 Target이 healthy가 된 뒤 **프록시가 엔드포인트를 조회**(재시도 5회, 2초 간격)해 보고한다. 사전 판독값과 다를 때 `strictMetadata: true`면 서비스 실패로 처리한다. 기본(`false`)은 경고 이벤트를 남기고 **런타임 값으로 Plan을 재컴파일**해 반영한다(FR-5.5). | P0 |
| FR-2.4 | 최종 메타데이터와 **각 필드의 출처**(`label|label-oci|env|endpoint|config`)를 서비스 레코드에 저장하고 GUI에 표시한다. | P0 |
| FR-2.5 | 메타데이터·health 프로브 트래픽은 `system: true` 이벤트로 기록하고 지표에서 제외한다. | P0 |

#### FR-2-C. S 해석 (releaseVersion → 프로토콜 버전)

"이 릴리스가 어떤 프로토콜 버전을 구현했는가"는 서비스의 `serves[]` 중 **Designer 프로토콜 항목마다** 다음 순서로 결정한다(`http`/`tcp` passthrough 항목은 S 해석 대상이 아니다).

1. 설정 `serves[].supportedVersion` (명시 오버라이드, `none` 가능)
2. 메타데이터 `protocols[].version` (라벨/env/엔드포인트)
3. **호환성 규칙** `{serverName, releaseRange, protocol, protocolVersion}`
   - 출처: 설정 `compat:`(CLI가 `compatFile`을 인라인, FR-1.14) — P0. Protocol Server DB 레지스트리 — P1. 같은 serverName·protocol이면 설정 쪽 규칙을 먼저 평가한다.
   - 예: `store-api`, `>=3.2.0 <3.6.0` → `Online Store API@1.1.0` / `>=3.6.0` → `@2.0.0`
   - 범위 문법은 npm `semver`이며 `includePrerelease: true`로 매칭한다(`5.0.0-rc.2`는 `>=5.0.0-0`에 매칭).
   - 여러 규칙이 매칭되면 하한이 가장 높은 규칙을 쓰고, 동률이면 정의 순서를 따른다. 겹침은 경고한다.
4. 모두 없으면 Prepare 실패(`supported-version-unknown`).
5. `supportedVersion: none`은 "아무것도 구현하지 않음"이다. 모든 operation을 `added`로 분류해 simulate한다.

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-2.6 | 위 해석 순서를 구현하고, 결과와 근거(`config|metadata|compat:<ruleId>|none`)를 Plan에 기록한다. | P0 |
| FR-2.7 | S가 Designer에 릴리스되지 않은 버전이면 그 이하에서 **가장 높은 릴리스 버전**(floor)을 쓰고 경고한다. floor도 없으면 실패한다. | P0 |
| FR-2.8 | 호환성 레지스트리 DB 저장 + CRUD API + GUI 화면, 범위 겹침 경고. | P1 |
| FR-2.9 | **기능 단위 구현 선언 (부분 구현 모듈)**: 프로토콜 선언마다 둘 중 하나를 쓴다. ① **선행 구현** `version: <S>` + `extraFeatures: [selector…]` + **`featuresVersion: <V>`(필수)** — S를 기준으로 하되, selector에 해당하는 operation은 **V 정의대로** 이미 구현했다는 뜻이다(라벨은 불변이므로 T가 나중에 올라가도 의미가 변하지 않게 V를 고정). ② **미구현 목록** `version: <V>` + `pendingFeatures: [selector…]` — V를 구현하되 selector에 해당하는 operation은 아직이라는 뜻이다. 규칙: extra와 pending을 한 선언에 함께 두면 검증 오류. 설정 `serves[].supportedVersion`으로 version을 오버라이드하면 메타데이터의 기능 목록은 버린다(설정 `serves[].extraFeatures/pendingFeatures/featuresVersion`으로 다시 지정). 출처 우선순위: CLI `--declare`(FR-1.15) > 설정 `serves[]` > 메타데이터, 목록을 합치지 않는다(단 `--declare`는 그 아래 출처에 더한다). selector 매칭 대상은 ①은 V, ②는 V의 operation이며, 매칭이 없으면 Plan 경고 `selector-unmatched`. **경로 계약**: 선언으로 bypass되는 operation도 Target에는 **S base path**로 전달된다(모듈은 새 기능도 기존 base path 아래 구현). 다르게 구현했다면 `serves[].declaredBasePath`로 지정한다. 이 계약은 메타데이터 계약 문서(FR-2-A)에 포함한다. 판정 반영은 FR-5-C를 따른다. | P0 |

### FR-3. Protocol Server — 프로토콜 데이터 제공

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-3.1 | `protocol_designer` DB의 `protocols`/`versions` 컬렉션을 **읽기 전용**으로 조회한다. Designer의 `createStore(db)`를 재사용하되, 인덱스를 만드는 `connectDb()`는 호출하지 않는다. `settings` 컬렉션(GitHub 토큰)은 읽지 않는다. | P0 |
| FR-3.2 | 프로토콜 참조는 id 또는 이름이다(대소문자 무시, Designer `resolveProtocol`과 동일 규칙). 이름이 중복되면 오류. | P0 |
| FR-3.3 | 버전 참조: 정확한 버전(`2.0.0`) 또는 `latest`(가장 높은 정식 릴리스). | P0 |
| FR-3.3b | `latest-pre`(pre-release 포함), `allowDraft: true`일 때 Designer working copy(`current`) 사용(Plan에 `draft` 경고). | P1 |
| FR-3.4 | Plan 컴파일에 쓴 버전 스냅샷(`versions._id`, spec SHA-256)을 Plan에 고정하고 `air_simulator.plans`에 복제한다. Designer에서 버전이 삭제되어도 실행 중 Run은 영향을 받지 않는다. | P0 |
| FR-3.5 | 카탈로그 API: 목록, 버전 목록, 버전 상세(spec), 두 버전 diff(Designer `diffProtocols` 재사용). | P0 |
| FR-3.6 | Designer에서 새 버전이 릴리스되면(**10초 폴링**, MongoDB가 standalone이라 change stream 불가) Run 화면에 "T 갱신 가능" 배지를 표시한다. 사용자가 승인하면 재컴파일·반영하고, 자동 적용은 하지 않는다. | P1 |

### FR-4. 프록시 배치와 트래픽 강제

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-4.1 | §4.3 네트워크 토폴로지와 강제 규칙 1~9를 구현한다 (규칙 10은 FR-4.10, 11은 FR-4.4, 12는 FR-4.8). | P0 |
| FR-4.2 | 프록시는 Target `serves[]`의 각 포트에 Ingress 리스너를, Run의 다른 서비스 포트 집합에 Egress 리스너를 연다. | P0 |
| FR-4.3 | 프록시는 Plan 수신과 Control channel 연결을 마친 뒤에만 `ready`를 보고한다. Run Controller는 프록시가 ready가 되기 전에 Target을 기동하지 않는다. | P0 |
| FR-4.4 | 우회 감사(§4.3 규칙 11). | P0 |
| FR-4.5 | 지원 프로토콜: HTTP/1.1(REST, JSON-RPC over HTTP), WebSocket(RFC 6455, `ws://`). keep-alive, chunked, 요청/응답 **스트리밍 전달**(응답 검증은 비동기, FR-6.10). 버퍼링은 JSON-RPC 배치 병합처럼 꼭 필요한 경우에만 한다. | P0 |
| FR-4.6 | 헤더: 요청에 `x-air-trace-id`가 없으면 생성(UUIDv7)하고, 있으면 전파한다. Target으로 전달할 때도 유지한다. 응답에는 `x-air-trace-id`와 `x-air-decision: bypass|simulate|reject|adapt|passthrough`를 추가한다(`proxy.decisionHeader`, 기본 true). | P0 |
| FR-4.7 | HTTP/2(h2c), TLS 종단(자체 CA 발급, Target에 CA 주입). | P2 |
| FR-4.8 | 외부 Egress 허용 목록(`egress.allow: ["api.github.com"]`): 프록시가 Control 네트워크로 중계·기록한다. | P2 |
| FR-4.9 | **Passthrough 서비스**: Designer 모델이 없는 포트도 프록시 뒤에 둔다. ① `serves: [{protocol: http, port}]` — HTTP/WS를 판정 없이 전달하되 **HTTP 이벤트를 전부 캡처**한다(본문·헤더·마스킹 동일). `expose`도 허용한다(웹 UI 등). ② `serves: [{protocol: tcp, port}]` — L4 중계, 연결 단위 이벤트(`kind: tcp`, 시작·종료·지속시간·바이트 in/out·종료 사유). 기본은 내용을 남기지 않으며, 내용 캡처(FR-7.13)와 프로토콜 해석(FR-7.14)은 옵션이다. 두 경우 모두 판정은 `passthrough`이고 S 해석 대상이 아니다. | P0 |
| FR-4.10 | DNS 스텁 (§4.3 규칙 10). | P1 |
| FR-4.11 | **프로토콜 분할 소유**: 하나의 프로토콜을 여러 모듈이 나눠 구현하는 경우(예: Online Store API에서 catalog 모듈은 `tag:Catalog`·`tag:Reviews`, order 모듈은 `tag:Orders`·`tag:Payments`·`tag:Customers`), `serves[].scope: {include: [selector…], exclude: [selector…]}`로 그 모듈이 담당하는 operation만 Plan에 넣는다. 범위 밖 요청은 `scopePolicy`(기본 `reject` — REST 404, JSON-RPC -32601)를 따른다(엉뚱한 모듈로 bypass되는 것을 막기 위함). 클라이언트는 담당 모듈의 호스트로 호출해야 하며, 경로 기반 gateway는 범위 밖이다. | P1 |

### FR-5. 버전 기반 판정 (Bypass / Simulate)

#### FR-5-A. Operation key

| 프로토콜 | key (diff·표시용) | routeKey (매칭·내부 식별용) |
| --- | --- | --- |
| REST | `${METHOD} ${normalizePath(path)}` (예: `GET /products/{productId}`) — Designer diff와 동일 | 파라미터 이름 제거 `GET /products/{}` |
| JSON-RPC | method name (예: `user.get`) | 동일 |
| WebSocket | `${channel} › ${message}` (예: `/rooms/{roomId} › sendMessage`) — Designer diff와 동일 | `${channel}|${direction}|${message}` (direction 포함 — 방향 변경 시 구/신 항목 구분) |

#### FR-5-B. diff 항목 → operation 귀속 (Plan Compiler)

`changes = diffProtocols(S, T)`의 각 항목 `{kind, section, location, detail, breaking, code?, params?}`를 다음 규칙으로 operation에 귀속시킨다.

| section | 귀속 규칙 |
| --- | --- |
| `Endpoints` / `Methods` | `opKey = location.split(' › ')[0]`. **`kind ∈ {added, removed}`이고 `location === opKey`일 때만** operation 자체의 추가/삭제다. 그 밖의 항목은 모두 해당 operation의 changed 원인이다. 하위 위치의 `kind=added`(`… › query param cursor`, `… › response 200`)도, opKey 위치의 `kind=changed`(summary 등 text, `nowAuth/nowPublic`, `nowNotification/nowRequest`)도 마찬가지다. |
| `Channels` | 세그먼트 1개(`/driver`)는 채널 자체, 2개 이상(`channel › message …`)은 메시지 단위다. 채널 `added/removed`는 **소속 메시지 전부**의 added/removed로 펼친다(T/S 스펙에서 메시지 목록을 읽음). 채널 `description` 변경은 cosmetic이다. |
| `Models` | `model = location.split(/[.\[]/)[0]`. 모델 자체 `added`(새 모델)는 원인에서 뺀다(참조하는 operation 쪽 diff로 이미 드러남). 그 밖의 기능 변경은 그 모델을 참조하는 모든 operation의 changed 원인이 된다. 참조 집합은 S와 T 각각에서 구한 전이 폐쇄의 합집합이다(`operationModelRefs`, §11.1). |
| `Servers`, `Info` | 판정에 반영하지 않는다. Servers는 base path 재작성(FR-5-E)으로 흡수한다. |
| `Auth`, `Settings`(param structure), `Wire format` | **전역 변경**. 해당 프로토콜의 모든 operation에 changed 원인(`via: global`)으로 붙인다. |

**cosmetic 판정**: `code === 'text'`인 항목(description, summary, example, tags, operationId, JSON-RPC error `message`, result `name` 등)은 모두 cosmetic이다. 판정에는 반영하지 않고, 원인 목록에 `cosmetic: true`로 남긴다.

**경로 파라미터 이름 변경**: Designer diff는 `{id}` → `{productId}`를 endpoint removed + added로 보고한다. Compiler는 routeKey가 같은 removed/added 쌍을 하나로 합친다. 그다음 T 기준으로 경로 파라미터 이름을 맞춘 S 사본으로 그 endpoint를 다시 diff하고, 이름 변경 자체는 비기능 변경으로 본다.

**WebSocket 특수 변경**

- `directionChange`: 구 방향 메시지 removed + 신 방향 메시지 added로 펼친다(routeKey가 달라 충돌 없음).
- `reply` 변경: changed (reply를 합성해야 함).
- 메시지 이름 변경(예: `surgeChanged` 삭제 + `pricingUpdated` 추가): diff 그대로 removed + added.

#### FR-5-C. 분류와 decision

| 분류 | 정의 | 기본 decision | 정책 키 (값) |
| --- | --- | --- | --- |
| `unchanged` | S·T 모두 존재, 귀속된 기능 원인 없음 | **bypass** | — |
| `cosmetic` | 귀속된 원인이 모두 cosmetic | **bypass** | — |
| `added` | T에만 존재 | **simulate** | `addedPolicy` (`simulate` \| `reject`) |
| `changed` | 기능 원인이 하나 이상 | **simulate** | `changedPolicy` (`simulate` \| `bypass` \| `adapt`ᴾ¹) |
| `removed` | S에만 존재 | **reject** | `removedPolicy` (`reject` \| `bypass`) |
| `unknown` (런타임) | 요청이 S·T 어느 operation에도 매칭되지 않음 | **bypass** + 경고 | `unknownPolicy` (`bypass` \| `reject`) |

**변경 민감도** `changeSensitivity: any | impact` (기본 `any`)

- `any`: 기능 원인이 하나라도 있으면 changed.
- `impact`: **구버전 서버(S)가 T 클라이언트를 만족시키지 못하는 원인(serverImpact = true)** 이 있을 때만 changed. Designer의 `breaking`은 "구 클라이언트" 기준이라 방향이 반대이므로 쓰지 않는다.

**serverImpact 결정표**

입출력 구분(io)은 location 접미사로 정한다.

- 입력: `› … param …`, `› request body`, JSON-RPC `› param …`, WS client→server `› payload`
- 출력: `› response …`, `› result`, `› error …`, WS server→client `› payload`
- Models 항목은 `modelUsage` 기준. 양방향에 쓰이는 모델은 입력·출력 규칙 중 하나라도 영향이 있으면 영향 있음으로 본다.

code가 없는 항목(필드/파라미터 삭제, 응답·에러 추가/삭제, request body 추가/삭제)은 kind와 location으로 판정하며, 필요하면 S 스펙에서 required 여부를 조회한다.

| 원인 (code 또는 kind+위치) | 입력 측 | 출력 측 |
| --- | --- | --- |
| `requiredField` 추가 | 영향 | 영향 |
| `optionalField` 추가 | 영향 (S가 값을 무시) | **없음** (T 클라이언트는 없어도 됨) |
| 필드/파라미터 삭제 (code 없음) | S에서 optional이면 **없음**, required면 영향 | **없음** (S가 여분 필드를 보냄) |
| `nowRequired` | **없음** (T 클라이언트가 항상 보냄) | 영향 |
| `nowOptional` | 영향 | **없음** |
| `enum` 값 추가 | 영향 | **없음** |
| `enum` 값 삭제 | **없음** | 영향 (S가 삭제된 값을 보낼 수 있음) |
| `nullable` | 영향 | **없음** |
| `notNullable` | **없음** | 영향 |
| `type`, `contentType`, `schema`(추가/삭제) | 영향 | 영향 |
| request body 추가 (code 없음) | 영향 | — |
| request body 삭제 (code 없음) | S에서 optional이면 없음, 아니면 영향 | — |
| `order` (by-position 파라미터 순서) | 영향 | — |
| response status 추가 (code 없음) | — | **없음** |
| response status 삭제 (code 없음) | — | 영향 (S가 T에 없는 상태를 반환) |
| JSON-RPC error 추가 / 삭제 | — | 없음 / 영향 |
| `nowAuth` (T가 인증 요구) | **없음** (S는 자격 정보를 무시) | — |
| `nowPublic` (T가 공개) | 영향 | — |
| `nowNotification`, `nowRequest`, `reply` 변경 | 영향 | 영향 |
| 전역 변경 (Auth scheme, param structure, wire envelope) | 영향 | 영향 |

샘플 데이터 검증 예: `Product.compareAtPrice` / `Fare.tip` / `welcome.serverVersion`(출력 optional 추가) → 없음. `transfer.create › param idempotencyKey`(입력 nowRequired) → 없음. `locationUpdate › payload.headingDeg`(입력 required 추가) → 영향.

**버전 관계 예외**

- `S == T`: 전 operation bypass.
- `S > T` (server-ahead): 역방향으로 비교하므로 매핑을 따로 둔다. 영향 판정에는 Designer `breaking`(구 클라이언트 = T 클라이언트 기준)을 그대로 쓴다.

| T에서 본 operation | 정책 |
| --- | --- |
| T에만 있음 (서버가 삭제함) | `addedPolicy` (기본 simulate) |
| S에만 있음 (T 클라이언트는 모름) | 매칭되면 `unknownPolicy` |
| 양쪽에 있고 기능 변경 | `changedPolicy`. `changeSensitivity: impact`이면 `breaking=true`인 원인만 |
| 변경 없음 | bypass |

  경로 재작성은 T → S 방향으로 동일하게 적용한다. major가 다르면 Plan에 경고를 남긴다.
- 서비스가 서빙하는 Designer 프로토콜이 설정 `protocols:`에 없으면 T = S(전부 bypass)로 두고 Plan에 경고(`target-not-specified`)를 남긴다.

**기능 단위 구현 선언 반영 (FR-2.9)**

- ① `extraFeatures`(featuresVersion V): V = T이면 매칭 operation은 **bypass**(`decidedBy: declared`)이고 bypass 응답은 **T 스키마로** 검증한다(FR-6.10). V < T이고 V → T 사이에 그 operation에 기능 변경이 있으면 선언이 낡은 것이므로 changed로 보고 `changedPolicy`를 적용하며 경고 `declared-stale`을 남긴다(변경이 없으면 bypass). V > T이면 bypass + 경고 `declared-ahead`.
- ② `pendingFeatures`(version V): S = V로 두고 일반 규칙(V < T면 upgrade, V > T면 server-ahead)으로 분류한 뒤, 매칭 operation은 `pendingPolicy`(`simulate` \| `reject`, 기본 simulate, `decidedBy: declared`)를 따른다. V에서 이미 삭제된 구 operation(예: `DELETE /products/{productId}`)은 모듈 계약에 없으므로 `unknown`으로 처리된다. ①과 같은 410 결과를 원하면 `unknownPolicy: reject`를 쓴다.
- 적용 순서: classification → 정책(policy) → 구현 선언(declared) → overrides. `scope`(FR-4.11)가 있으면 범위 안의 operation에만 적용한다.

**오버라이드**: `simulation.overrides: [{operation, decision, protocol?}]`가 최종 우선이다(운영상 임시 조정용 — 모듈의 구현 상태는 구현 선언으로 표현한다). Plan에는 `decidedBy: classification|policy|declared|override`를 기록한다.

> **Golden 기대치**: Online Store API 1.1.0 → 2.0.0 은 `Product.price`, `Order.total` 등 핵심 모델의 타입 변경 때문에 18개 중 11개가 changed다. 정상 동작이며, "원인 → 영향 operation" 매트릭스(FR-8.7)로 서버팀이 우선순위를 판단한다.

#### FR-5-D. 런타임 매칭

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-5.1 | **REST 매칭 우선순위**: ① **시스템 경로**(health 프로브 경로, 메타데이터 엔드포인트, `serves[].systemPaths`)는 항상 `passthrough`(`system: true`). ② **base path 판별**(FR-5-E): T / S(legacy) / 해당 없음. 해당 없음이면 ⑥으로 간다. ③ **S∪T의 모든 operation 패턴으로 매칭**: 리터럴 세그먼트가 많은 패턴이 우선하고, 동률이면 T 정의 순서를 따른다. 따라서 removed operation(`DELETE /products/{id}`)도 매칭되어 reject가 된다. ④ `HEAD`는 같은 경로의 `GET` 판정을 따르고 본문은 생략한다. ⑤ `OPTIONS`: 해당 경로에 bypass operation이 하나라도 있으면 Target으로 전달하고, 없으면 `204` + `Allow`(T의 메서드)를 합성한다. `simulation.cors`가 설정되어 있으면 CORS 헤더도 붙인다. ⑥ 경로는 S∪T에 있는데 메서드가 없으면 `405` 합성(`Allow` 포함, `decision: reject`, `decisionReason: method-not-allowed`, `classification: unknown`). ⑦ 그 외는 `unknownPolicy`(`classification: unknown`). | P0 |
| FR-5.2 | **JSON-RPC**: 본문을 파싱해 method로 매칭한다. 배치는 원소별로 판정한다. bypass 원소만 배치로 묶어 Target에 전달하고(원소가 하나여도 배치 형태 유지), simulate/reject 원소는 합성한다. 응답은 원래 요청 순서로 병합한다. 경계 조건: ① 빈 배열은 `-32600` 단일 응답 ② 전 원소가 bypass면 원본 배치를 그대로 전달 ③ bypass 부분이 모두 notification이면 Target의 빈 응답/204를 "응답 0건"으로 병합 ④ 전체가 notification이면 클라이언트에 `204` ⑤ 파싱 실패는 `-32700`, 객체가 아닌 원소는 `-32600`을 합성. | P0 |
| FR-5.3 | **WebSocket**: 핸드셰이크 경로로 채널을 매칭한다. 채널이 `added`면 프록시가 업그레이드를 직접 수락해 채널 전체를 합성하고, `removed`면 reject 응답(FR-5-G)을 보낸다. 그 외에는 Target과 WS를 맺고 메시지 단위로 판정한다(FR-5-F). 메시지 식별: envelope `typed`/`flat`이면 type 필드, `none`이면 방향별 단일 메시지. | P0 |
| FR-5.4 | **한 포트에서 여러 프로토콜을 서빙**하는 경우: `Upgrade: websocket`이면 WS 프로토콜로 본다. 아니면 각 프로토콜의 T/S base path로 구분하고, 같은 경로면 `Content-Type: application/json` + 본문 `jsonrpc: "2.0"`일 때 JSON-RPC, 그 외는 REST다. | P0 |
| FR-5.5 | **Plan 갱신 반영**: Protocol Server가 Control channel로 `plan.updated(revision)`를 보내면 프록시가 새 Plan을 받아 원자적으로 교체한다. 진행 중 요청과 열린 WS 연결은 이전 Plan으로 끝내고, 새 연결부터 새 Plan을 쓴다. Control channel이 끊기면 `GET /plans/:serviceId`를 ETag로 5초마다 폴링한다. | P0 |
| FR-5.6 | 판정 결과, 분류, 원인 요약, operation key, Plan revision을 Traffic Event에 포함한다. | P0 |

#### FR-5-E. Base path 재작성 (세 프로토콜 공통)

- S·T 각각의 base path는 해당 버전 `servers[0].url`의 경로 부분이다(REST `/v1` → `/v2`, JSON-RPC `/rpc` → `/v2/rpc`, Fleet WS는 S·T 모두 `/v1`). `serves[].basePath`(S)와 `serves[].targetBasePath`(T)로 오버라이드할 수 있다.
- **판별**: 요청 경로가 T base path로 시작하면 T다. 아니고 S base path로 시작하면 legacy다. 둘 다 아니면 "해당 없음"이다(base path가 빈 문자열이면 모든 경로가 해당). S와 T의 base path가 같으면 legacy를 구분할 수 없으므로 항상 T로 본다.
- **REST**: T base path를 떼어낸 뒤 매칭한다. bypass할 때는 접두어를 T → S로 바꾸고, 응답의 `Location` 헤더는 반대로 바꾼다.
- **JSON-RPC**: bypass 원소는 S 엔드포인트 경로로 전달한다.
- **WebSocket**: 핸드셰이크 경로에서 T base path를 떼어내 채널을 매칭하고, Target 연결 시 S base path를 붙인다.
- **legacy**: `legacyPathPolicy: bypass|reject`(기본 bypass)를 따른다. bypass이면 S 기준으로 그대로 전달하고 이벤트에 `legacyPath: true`를 표시한다.

#### FR-5-F. WebSocket 메시지 판정

| 방향 | 분류 | 동작 |
| --- | --- | --- |
| client → server | unchanged / cosmetic | Target으로 전달 |
| client → server | changed | `changedClientPolicy`: **`forward`(기본)** — S 형태로 변환(FR-5-H)해 Target에 전달하고 `transform`을 기록한다. 서버 상태가 계속 흘러가게 하기 위함이다. / `simulate` — 전달하지 않고, `reply`가 정의되어 있으면 합성 reply를 전송 / `drop` |
| client → server | added | Target으로 전달하지 않는다. `reply`가 정의되어 있으면 합성 reply를 클라이언트로 전송한다. |
| client → server | removed | `removedPolicy: reject`면 전달하지 않고 이벤트만 기록한다(`wsRejectClose: 1008`이면 연결 종료). `bypass`면 전달. |
| server → client | unchanged / cosmetic | 클라이언트로 전달 |
| server → client | changed | `changedPushPolicy`: **`synthesize`(기본)** — T 형태로 변환(FR-5-H, 변환 불가 필드는 T 샘플로 채움) / `forward` — 원본 그대로 전달 + 스키마 위반 기록 / `drop` |
| server → client | added | Target은 보내지 않으므로 `simulation.triggers`(§6.1)로 합성 전송한다: `onConnect`, `interval`, `after: <client message>`, `manual`(GUI, P1). **트리거가 없으면 전송하지 않고 Plan에 경고를 남긴다.** 트리거 대상이 T에 없거나, server→client가 아니거나, `added`가 아니면 **설정 검증 오류**다. |
| server → client | removed | `drop`(기본) 또는 `forward` |

**WS 연결 처리** (프록시는 양쪽 연결을 각각 종단한다)

1. 클라이언트 업그레이드 요청을 받으면 **Target 연결을 먼저 맺는다**. 이때 클라이언트가 제시한 `Sec-WebSocket-Protocol` 목록을 그대로 전달한다.
2. Target이 고른 subprotocol로 클라이언트 업그레이드를 완료한다. Target 핸드셰이크가 실패하면 그 HTTP 상태와 본문을 클라이언트에 그대로 돌려준다(이벤트 `upstream-handshake-failed`). 합성 채널은 클라이언트 제시 목록의 첫 항목을 선택한다.
3. `permessage-deflate` 등 extension은 **연결마다 독립적으로 협상**한다(클라이언트↔프록시, 프록시↔Target).
4. ping/pong은 연결 단위로 각자 처리한다(전달하지 않음).
5. fragment는 재조립한 뒤 판정한다. binary 프레임과 envelope 파싱 실패는 판정 없이 전달하고 `parse-error`로 기록한다.
6. close는 상대 연결에도 같은 코드·사유로 전파한다.

#### FR-5-G. reject 응답

| 프로토콜 | 기본 응답 | 설정 키 |
| --- | --- | --- |
| REST | `410 Gone` + T의 Error 모델 샘플(없으면 `{"error":"removed in <T>"}`) | `rejectResponse.rest.status` |
| JSON-RPC | HTTP 200 + `{"error":{"code":-32601,"message":"Method not found"}}` | `rejectResponse.jsonrpc.code` |
| WS 핸드셰이크 | `404` | `rejectResponse.wsHandshake.status` |
| WS 메시지 | 전달하지 않음, 연결 유지 | `wsRejectClose` (기본 null) |

#### FR-5-H. 형태 변환 규칙 (WS forward/synthesize, P1 adapt 공용)

변환은 원본 값을 대상 스키마(S 또는 T)에 맞추는 작업이다. 필드별 결과를 `transform: [{path, action: copied|removed|filled|coerced|failed}]`로 기록한다.

| 경우 | 규칙 |
| --- | --- |
| 이름·타입이 같은 필드 | `copied` |
| 대상에 없는 필드 | `removed` |
| 대상 필수인데 원본에 없음 | 대상 스키마 샘플로 `filled` |
| number → integer | 반올림(half away from zero), `coerced` |
| integer → number | 그대로, `copied` |
| string ↔ number/integer/boolean | 파싱되면 `coerced`, 안 되면 `failed` |
| object ↔ primitive (예: Money ↔ number) | object 쪽에 `amount` 또는 `value` 숫자 필드가 하나 있으면 그 값으로 변환한다(primitive → object이면 나머지 필드는 샘플). 아니면 `failed`. `simulation.coercions`로 경로별 매핑 지정 가능(P1) |
| enum 값이 대상 enum에 없음 | `simulation.enumMap`에 매핑이 있으면 사용하고, 없으면 대상 enum 첫 값으로 `coerced` + 경고 |
| array ↔ scalar, 구조 불일치 | `failed` |

`failed`가 하나라도 있으면: forward(client → S)는 `strictTransform: true`일 때 메시지를 drop하고, 기본은 실패한 필드를 샘플로 채워 전달한다. 이벤트 `error.code = adapt-failed`.

### FR-6. 시뮬레이션 응답 생성

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-6.1 | 응답 본문은 T 스키마에서 Designer `shared/wire.js`의 `sampleValue`로 **결정적으로** 생성한다(example → enum 첫 값 → format 기반 값 → 타입 기본값). 같은 요청이면 같은 응답이 나와야 한다. | P0 |
| FR-6.2 | **요청 에코**: 경로 파라미터·쿼리·요청 본문 필드 중 응답 스키마에 **같은 이름**과 호환 타입의 필드가 있으면 값을 복사한다(깊이 3). 추가로, **마지막 경로 세그먼트가 파라미터**이고 응답이 그 리소스 자체일 때만(`GET|PUT|PATCH /products/{productId}`) 그 값을 응답 최상위 `id`에 복사한다. `POST /orders/{orderId}/payments`의 Payment.`id`에는 복사하지 않는다(`orderId` 필드에만 복사). | P0 |
| FR-6.3 | REST 응답 선택: stub → T operation 응답 중 **정의 순서상 첫 2xx**(없으면 첫 응답). 상태 코드와 `contentType`은 정의를 따르고, 본문 없는 응답(204 등)을 지원한다. | P0 |
| FR-6.4 | JSON-RPC: `result` 스키마로 결과를 생성하고, notification에는 응답하지 않는다. stub으로 `errors[]` 코드를 선택할 수 있다. | P0 |
| FR-6.5 | WebSocket: FR-5-F 규칙대로 envelope(`typed`/`flat`/`none`)에 맞춰 메시지를 생성한다(`wrapEnvelope`). | P0 |
| FR-6.6 | **Stub (operation 단위)**: `simulation.stubs[]` = `{operation, protocol?, respond: {status?, headers?, body? | bodyRaw? | rpcError?}}`. `body`는 생성된 샘플 위에 **deep-merge**되므로 일부 필드만 지정해도 스키마를 만족한다. 전체 교체가 필요하면 `bodyRaw`를 쓴다. 템플릿 변수: `{{request.path.<p>}}`, `{{request.query.<q>}}`, `{{request.body.<path>}}`, `{{uuid}}`, `{{now}}`, `{{seq}}`. Plan 컴파일 시 병합 결과를 T 스키마로 검증해 위반을 경고한다(템플릿 자리는 문자열로 간주). | P0 |
| FR-6.6b | **조건부 stub**: `match.headers|query|body`(JSONPath 값 일치), 첫 매칭 규칙 적용. | P1 |
| FR-6.7 | 지연·오류 주입: `latency: {fixedMs | minMs,maxMs}`, `faults: {rate, status | rpcError}`. operation/서비스 단위. | P1 |
| FR-6.8 | **Ingress 요청 검증 (모든 decision)**: 매칭된 모든 요청을 decision과 무관하게 T 요청 스키마(파라미터·본문·필수 헤더)로 검증한다. 호출하는 쪽 모듈(클라이언트)이 새 프로토콜을 올바르게 쓰는지 확인하기 위함이다. legacy 경로 요청은 S로 검증한다. 위반은 이벤트 `validation(against: target, where: request)`에 남기고, GUI는 **호출자(peer.from) 기준**으로도 집계해 "내 모듈이 보낸 요청의 위반"을 보여준다. bypass 요청은 스트리밍 전달을 막지 않도록 tee 복사본으로 **비동기 검증**한다(FR-4.5, FR-6.10과 같은 방식). `validateRequests: off | log`(기본 `log`). Designer `toJsonSchema`로 변환한 뒤 Ajv로 검증한다. | P0 |
| FR-6.8b | `validateRequests: enforce`: 위반 시 REST `400`(Error 모델 샘플), JSON-RPC `-32602`. | P1 |
| FR-6.9 | 인증 흉내: T operation이 인증을 요구하는데 자격 정보 헤더가 없으면 `401` (`enforceAuth`, 기본 false). | P1 |
| FR-6.10 | **bypass 응답 검증(log)**: 응답을 클라이언트로 스트리밍하면서 `maxBodyBytes`까지 복사본(tee)을 남기고, 응답이 끝나면 **비동기로** S 스키마 검증을 한다(`extraFeatures`로 bypass된 operation은 T 스키마). 잘린 본문이나 JSON이 아닌 본문은 `validation: [{skipped: true, reason}]`로 표시한다. Golden 6단계의 판단 기준이다. | P0 |
| FR-6.11 | `adapt` 정책(REST/JSON-RPC): changed operation을 Target으로 전달하되 요청은 S 형태로, 응답은 T 형태로 변환한다(FR-5-H). 이 경우 응답은 버퍼링한다. | P1 |
| FR-6.12 | Stateful 시뮬레이션: 리소스 컬렉션 단위 메모리 저장소(POST로 만든 항목을 GET이 반환). 연동 테스트의 "생성 → 조회" 흐름에 필요하다. | P1 |

### FR-7. 트래픽 로깅과 전송

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-7.1 | 프록시는 모든 교환을 Traffic Event로 기록한다(Ingress·Egress 모두). HTTP 요청-응답 1쌍 = 1건, JSON-RPC 배치 = 배치 1 + 원소 N, WS = 연결 1 + 메시지 N, TCP = 연결 1, DNS 차단 = 1. **오래 열린 교환**(WS 연결, TCP 연결, 30초 이상 걸리는 HTTP 응답)은 시작 시 `phase: open`으로 보내고, 종료 시 같은 `_id`로 `phase: closed`를 보내 갱신한다. | P0 |
| FR-7.2 | 이벤트 필드는 §6.4를 따른다. 본문은 `capture.maxBodyBytes`(기본 64 KiB)까지 저장하고 초과분은 `truncated: true`로 표시한다(전체 본문 보존은 FR-7.12 옵션). 텍스트가 아닌 본문은 base64 + `encoding: base64`. | P0 |
| FR-7.3 | 민감정보 마스킹: 헤더 `authorization`, `cookie`, `set-cookie`, `x-api-key`, `proxy-authorization`는 기본 마스킹한다(`Bearer ****abcd`). `capture.redact`로 JSON 경로(`$.card.number`)를 추가한다. 마스킹은 **프록시에서 전송 전에** 한다. | P0 |
| FR-7.4 | 전송: 1초, 500건, 압축 후 4 MiB 중 먼저 도달하는 조건에서 flush하여 NDJSON + gzip으로 `POST /ingest/v1/events`. 이벤트 id는 UUIDv7이다. 서버는 `(id, phase)`로 중복을 제거하고, `closed`는 `open`을 덮어쓴다(at-least-once + 멱등, 순서 역전 시 closed 유지). | P0 |
| FR-7.5 | 버퍼링: Protocol Server가 응답하지 않으면 메모리 링 버퍼(기본 1만 건)에 쌓는다. 가득 차면 본문부터 버리고, 그다음 이벤트를 버리며 그 수를 `dropped` 누적 카운터로 heartbeat에 보고한다. 재연결은 지수 백오프(최대 30초)로 한다. **트래픽 처리는 로깅 장애와 무관하게 계속된다.** | P0 |
| FR-7.5b | 디스크 스풀(볼륨, 기본 200 MiB)로 장시간 장애를 견딘다. | P1 |
| FR-7.6 | **Heartbeat(5초)**: 프록시 상태, `epoch`(프록시 프로세스 기동 시 생성하는 UUID), `seq`, Plan revision, 큐 길이, Target health 프로브 결과, 그리고 **프록시 기동 이후 누적(단조 증가) 카운터**를 보낸다. 카운터 키는 `direction × peer × operationKey × decision × statusClass`(statusClass는 §6.5 표)이며, 값은 count, bytesIn, bytesOut, 지연 히스토그램 버킷 카운트, schema violations(`where: request|response`별), dropped다. 게이지로 WS 활성 연결 수를 함께 보낸다. 서버는 `(epoch, key)`별 직전값과 비교해 delta를 계산해 저장하고, epoch가 바뀌면 baseline을 0으로 본다. 그래서 heartbeat가 유실되어도 다음 heartbeat에서 누락분이 복구된다(단 시간 해상도는 수신 시점 버킷으로 뭉침). 지표의 유일한 출처는 heartbeat다. | P0 |
| FR-7.7 | 샘플링: `capture.bodySampleRate`(기본 1.0). 본문만 샘플링하고 이벤트 메타데이터는 항상 기록한다. | P1 |
| FR-7.8 | 컨테이너 stdout/stderr: Run Controller가 docker logs를 수집해 `container_logs`에 저장하고 GUI에서 tail로 보여준다. | P1 |
| FR-7.9 | **내보내기(Export)**: Run의 이벤트를 현재 필터 그대로 파일로 내려받는다. 형식: ① **NDJSON** — 모든 kind(http, jsonrpc, ws, tcp, dns)를 §6.4 스키마 그대로 한 줄에 하나씩, gzip 압축 ② **HAR 1.2** — HTTP 이벤트만(REST·JSON-RPC·HTTP passthrough), 판정·trace 정보는 `_air` 확장 필드로 넣는다(HAR 뷰어·브라우저 개발자 도구에서 열림). 본문은 저장된 만큼 포함하고(전체 본문 보존 시 전체, FR-7.12), 마스킹된 값은 마스킹된 채로 나간다. GUI 로그 탐색기의 **내보내기** 버튼과 CLI `airsim export <runId> --format ndjson|har [--filter …] [-o file]`로 실행한다. 서버는 스트리밍으로 생성하며(메모리에 모으지 않음) 한 번에 최대 `SIM_EXPORT_MAX_EVENTS`(기본 100만 건)다. 권한은 그 Run을 볼 수 있는 사용자(FR-11.4)이며 감사 로그에 남긴다. | P0 |
| FR-7.10 | 보존: 이벤트·지표 기본 7일(`SIM_RETENTION_DAYS`), Run당 이벤트 상한 1천만 건(`SIM_MAX_EVENTS_PER_RUN`). 상한을 넘으면 오래된 이벤트의 본문부터 지우고, 그래도 넘으면 오래된 이벤트를 지운다. GUI에 표시한다. 아카이브(FR-7.11)를 켜 두면 Run이 끝날 때 파일로 남기므로 DB에서 지워진 뒤에도 다시 열 수 있다. | P0 |
| FR-7.11 | **Run 아카이브**: Run이 `stopped`/`failed`로 끝나면(그리고 보존 기간 만료로 지우기 전에) 그 Run의 기록 전체를 파일 하나로 묶는다: `run.json`(정규화된 설정, overlay, 서비스·메타데이터·image ID, 모든 Plan revision, 상태 이력), `events.ndjson.gz`(모든 이벤트), `bodies/`(전체 본문·TCP 내용, FR-7.12·7.13), `metrics.ndjson.gz`, `conformance.json`, `audit.ndjson`. 저장 위치는 `SIM_ARCHIVE_DIR`(기본 `/var/lib/airsim/archives/<runId>.tar.zst`), 보존은 `SIM_ARCHIVE_DAYS`(기본 90일), 전체 상한은 `SIM_ARCHIVE_QUOTA`(기본 500 GiB, 넘으면 오래된 것부터 삭제)다. **다시 열기**: GUI의 아카이브 목록 또는 `airsim archive import <runId>`로 DB에 읽기 전용 Run(`archived: true`)으로 복원하면, 로그 탐색기·지표·리포트를 그대로 쓸 수 있다(복원본은 `SIM_RETENTION_DAYS` 뒤 다시 정리됨). `airsim archive ls|get <runId> [-o file]`로 파일을 내려받아 외부 도구로 분석할 수도 있다. Run 설정 `run.archive: true|false`(기본 true). | P1 |
| FR-7.12 | **전체 본문 보존**: 서비스 단위 `capture.fullBody: true`이면 `maxBodyBytes`를 넘는 본문도 `capture.fullBodyMaxBytes`(기본 10 MiB, 상한 100 MiB)까지 전부 저장한다. 프록시는 이벤트에는 앞부분(`maxBodyBytes`)만 넣고, 전체 본문은 `PUT /ingest/v1/bodies/:eventId/:part`(request\|response)로 따로 스트리밍한다. 서버는 MongoDB GridFS(`event_bodies`)에 저장하고 이벤트에 `bodyRef`를 단다. 상세 드로어는 "전체 본문 내려받기"를 제공하고, 내보내기·아카이브에 포함된다. 마스킹(FR-7.3)은 JSON이면 전체 본문에도 적용한다. 보존 기간은 이벤트와 같고, Run당 전체 본문 저장 상한은 `SIM_FULLBODY_QUOTA_PER_RUN`(기본 20 GiB)이다(넘으면 앞부분만 저장 + `fullBodyDropped`). | P1 |
| FR-7.13 | **TCP 내용 캡처**: `serves: [{protocol: tcp, port, capture: {payload: true, maxBytesPerDirection: 65536}}]`이면 연결마다 방향별로 앞 `maxBytesPerDirection`(기본 64 KiB, 상한 10 MiB)의 원본 바이트를 저장한다. 바이트는 전송 순서와 타임스탬프(청크 단위)를 유지하고 `tcp.payload: {in: bodyRef, out: bodyRef, truncated}`로 연결한다. 상세 드로어는 hex·ASCII 보기와 청크 타임라인을 제공한다. 프로토콜 구조를 모르므로 JSON 경로 마스킹은 적용되지 않는다. 그래서 설정 검증 때 경고하고, GUI에서 "내용 캡처 중" 배지를 표시한다. | P1 |
| FR-7.14 | **TCP 프로토콜 해석기**: `capture.decoder: mongodb | redis | postgres`이면 캡처한 스트림을 해석해 명령 단위 이벤트(`kind: tcp-message`)를 만든다. 예: MongoDB `OP_MSG`의 `find`/`insert` 명령과 응답 문서, Redis RESP 명령·응답, PostgreSQL 쿼리 문자열·행 수. 연결 이벤트에 묶어 표시하고, 해석된 필드에는 `capture.redact`를 적용한다. 해석에 실패하면 원본 바이트 캡처로 되돌아간다. | P2 |

### FR-8. Web GUI

Protocol Server가 제공하며, 팀원은 `PUBLIC_URL`(예: `https://airsim.team`)로 로그인해 접속한다(FR-11.1). 스택은 React 19 + Vite(Designer와 동일), 언어는 한국어(기본)/영어이며 Designer의 i18n 구조를 재사용한다.

#### FR-8-A. 화면 구성

| ID | 화면 | 내용 | 우선순위 |
| --- | --- | --- | --- |
| FR-8.1 | **Run 목록** | 내 Run / 전체 탭, 소유자, baseline@rev, 남은 TTL, 상태, 이름, 시작/종료 시각, 서비스 수, T 버전, 이벤트 수, 오류율, cleanup 결과. 제어 버튼은 권한이 있을 때만 표시한다(FR-11.4). 새 Run(설정 YAML 업로드/편집 + 검증 결과 + Plan 미리보기 + 시작), 중지, 같은 설정으로 재실행, 기록 삭제, 고아 리소스 정리. | P0 |
| FR-8.2 | **Run 대시보드** (동적 레이아웃, FR-8-B) | 헤더 KPI(전체 RPS, 오류율, p95, decision 비율, ingest 지연, 드롭 수, 감사 위반), 토폴로지 뷰, 서비스 카드 그리드. | P0 |
| FR-8.3 | **서비스 상세** | 컨테이너 정보(이미지, 상태, 재시작, 업타임, CPU/메모리/네트워크), 메타데이터와 출처(`unverified` 배지), S ↔ T와 S 해석 근거, **기능 커버리지 표**(operation × 분류/decision/원인/호출 수/오류율/p95/스키마 위반, 정렬·필터), 지표 차트, 열린 WS/TCP 연결 목록, **보낸 요청 탭**(이 서비스가 호출자로 보낸 요청의 T 위반을 대상 operation별로 집계, FR-6.8), 이미지 ID·태그, Plan 원문. | P0 |
| FR-8.4 | **트래픽 로그 탐색기** | 가상 스크롤 테이블(시간, 방향, 출발→도착, operation, decision, status, 지연, 크기), 실시간 tail 토글(일시정지 중에는 버퍼링). 필터: 서비스, 방향, decision, kind, status 범위, operation, traceId, 시간 범위, 스키마 위반 여부, `system` 표시 여부. 필터 상태는 URL 쿼리에 유지한다. **내보내기** 버튼은 현재 필터로 NDJSON/HAR을 내려받는다(FR-7.9). 본문 텍스트 검색은 **시간 범위 필수(최대 1시간) + 스캔 상한 10만 건**으로 제한한다. | P0 |
| FR-8.5 | **이벤트 상세 드로어** | 탭: 개요 / 요청(헤더·본문, JSON 트리) / 응답 / **판정**(분류·decision·decidedBy·원인 diff 항목·적용 stub·Plan revision·경로 재작성 전후·transform) / 검증 / Raw. "curl로 복사". JSON-RPC 배치는 원소 트리로, WS 연결은 메시지 타임라인(방향별 색상, Designer PacketsPanel 스타일)으로, TCP 연결은 캡처 내용의 hex·ASCII와 청크 타임라인(FR-7.13), 해석된 명령 목록(FR-7.14)으로 보여준다. 잘린 본문에는 "전체 본문 내려받기"(FR-7.12)가 붙는다. | P0 |
| FR-8.6 | **Trace 뷰** | traceId 기준 홉 체인 waterfall. A→B 한 홉(egress+ingress)은 항상 묶인다. A→B→C로 이어지려면 **애플리케이션이 받은 `x-air-trace-id`를 다음 호출에 전파해야 한다**(화면에 안내). | P1 |
| FR-8.7 | **Plan / 격차 뷰** | 서비스별 S↔T diff(Designer DiffView와 같은 색상 체계), "원인(모델·전역 변경) → 영향 operation" 매트릭스, 정책 변경 시 판정 미리보기. | P1 |
| FR-8.8 | **호환성 레지스트리** | serverName별 releaseRange → 프로토콜 버전 규칙 CRUD, 겹침 경고. | P1 |
| FR-8.9 | **WS 메시지 주입** | 열린 연결(`phase: open`)을 선택해 server→client 메시지(added 포함)를 합성 전송(Control channel 경유). | P1 |
| FR-8.10 | 이벤트 Replay | 저장된 요청을 같은 프록시로 재전송(Control channel 경유). | P2 |
| FR-8.21 | **버전 준비도(Readiness) 뷰** | baseline과 프로토콜 버전(T)을 고르면 operation × **담당 모듈**(baseline의 serviceId — scope가 있으면 scope 기준, virtual 서비스 포함) 매트릭스를 보여준다. 셀 상태: `verified`(decidedBy가 classification(unchanged/cosmetic) 또는 declared인 bypass + 최근 적합성 통과 + 스키마 위반 0), `unverified`(그 조건의 bypass이지만 미검증), `overridden`(overrides·정책·impact 모드로 bypass된 것 — 구현 근거로 세지 않음), `declared-pending`, `simulated`(미구현·virtual), `failed`(적합성 실패 또는 위반). 각 셀은 근거 Run·releaseVersion·**image ID**·시각을 링크한다. 데이터는 Run 종료 시와 적합성 테스트 완료 시 `readiness`에 `(baseline, protocolId, version, serviceId, operation)` 키로 누적하고, 모듈별로 semver가 가장 높은 releaseVersion(pre-release 포함, 동률이면 최신 시각)의 결과를 표시한다. 버전 전체 진척률과 "남은 operation · 담당 모듈" 목록을 함께 보여준다. | P1 |
| FR-8.22 | **적합성 리포트** | 적합성 테스트(FR-10.1) 결과: operation별 passed / failed / inconclusive / skipped, 사유(상태 코드 불일치, 스키마 위반 경로, 타임아웃, fixture 없음, 인증 실패), 요청·응답 이벤트 링크, 실행 옵션·실행자·image ID·Plan revision. Run 화면과 서비스 상세에서 접근한다. 이전 리포트 대비 변화는 P1. | P0 |
| FR-8.23 | **로그인·내 정보** | Google 로그인, 내 역할, 개인 API 토큰 발급·폐기, 내 Run·한도 사용량 | P0 |
| FR-8.24 | **이미지** | 서버 이미지 목록(검색, 업로더, 크기, 메타데이터 미리보기, 사용처, 태그 이력), 삭제, 저장소 사용량 | P0 |
| FR-8.25 | **Baseline** | 목록, YAML 편집 + 검증 + Plan 미리보기, revision 이력, maintainers, "이 baseline으로 Run 시작"(변수 입력 폼, 이미지 overlay 선택 UI 포함). revision 간 diff는 P1 | P0 |
| FR-8.26 | **관리(admin)** | 사용자·역할, 사용자별 한도, 고아 리소스 정리 (P1: 서버 자원 현황, 감사 로그 조회 화면, 서비스 토큰) | P0 |
| FR-8.27 | **아카이브** | 종료된 Run의 아카이브 목록(크기, 만료일), 내려받기, "다시 열기"(읽기 전용 복원, FR-7.11) | P1 |

#### FR-8-B. 동적 레이아웃

GUI 레이아웃은 하드코딩하지 않는다. Protocol Server가 Run 설정과 서비스 실제 상태로 **Layout 문서**(`GET /api/sim/runs/:id/layout`, §6.7)를 만들고, 클라이언트는 위젯 레지스트리로 렌더링한다.

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-8.11 | **그룹화**: `services[].ui.group` → 없으면 첫 번째로 서빙하는 Designer 프로토콜 이름 → passthrough(`http`/`tcp`)만 서빙하면 `infra` → 서빙이 없으면 `clients`. 그룹은 대시보드 섹션이자 토폴로지 클러스터가 된다. | P0 |
| FR-8.12 | **정렬**: `ui.order` → `dependsOn` 위상 정렬(의존 대상 먼저) → serviceId. | P0 |
| FR-8.13 | **카드 위젯은 프로토콜 타입별 기본 세트로 자동 선택한다**: REST → 상태코드 분포, 상위 endpoint, decision 도넛 / JSON-RPC → method 표, error code 분포 / WebSocket → 활성 연결 수, 방향별 msg/s, message 타입 표 / HTTP passthrough → 상태코드 분포, 상위 경로 / TCP → 연결 수, 처리량 / 모든 서비스 → egress 대상별 RPS·오류(egress가 있을 때). 여러 프로토콜을 서빙하면 카드 안에서 탭으로 나눈다. 모든 카드에는 공통 헤더(상태, 이미지 태그, S→T, 격차 배지)가 있다. | P0 |
| FR-8.14 | **크기**: `ui.size: s|m|l`. 기본값은 operation 수로 정한다(≤10 s, ≤40 m, 그 이상 l). 서비스가 16개를 넘으면 카드 대신 **압축 리스트 모드**로 자동 전환한다. 열 수는 뷰포트에 따라 정한다(≥1920px 4열, ≥1280px 3열, <768px 1열). | P0 |
| FR-8.15 | **토폴로지**: 노드는 서비스(그룹 클러스터, 상태 색상), 엣지는 **관측된** 트래픽(heartbeat `peer` 차원, 굵기=RPS, 색=오류율)이다. 설정 `consumes`는 예상 엣지로 점선 표시한다. dagre 레이아웃을 쓰고, 노드를 클릭하면 서비스 상세로 간다. | P0 |
| FR-8.16 | **설정 기반 오버라이드**: `ui.widgets`(위젯 목록 교체), `ui.pinnedOperations`, `ui.color`, `ui.icon`, `ui.hidden`. | P1 |
| FR-8.17 | 서비스 상태 변화, 재시작, 이미지 교체가 있으면 레이아웃을 다시 계산해 SSE `layout.updated`로 푸시한다. | P0 |
| FR-8.18 | 사용자의 드래그/리사이즈 배치를 `layoutOverrides`로 저장한다(Run 단위, 같은 설정 `name`의 다음 Run에 재사용하는 옵션 포함). | P1 |

#### FR-8-C. 실시간성

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-8.19 | SSE `GET /api/sim/runs/:id/stream` 이벤트: `run.status`, `service.status`, `metrics.tick`(heartbeat 집계, 5초), `event.sample`(live tail용, 최대 50건/초로 스로틀), `plan.updated`, `layout.updated`, `alert`. 다시 연결하면 클라이언트가 현재 스냅샷을 새로 받는다. CLI `airsim up`(진행 상황)과 `airsim logs --follow`도 이 스트림을 쓴다. | P0 |
| FR-8.19b | `Last-Event-ID`로 최근 60초 누락분을 재전송한다. | P1 |
| FR-8.20 | 이벤트 발생 → GUI 반영 지연 p95 ≤ 2초(live tail), 지표 ≤ 7초. | P0 |

### FR-9. Run 수명주기와 CLI

#### FR-9-A. 상태 기계

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> preparing: 설정 검증 통과
    pending --> failed: 설정 검증 실패
    preparing --> starting: 이미지·메타데이터·Plan OK
    preparing --> failed: 이미지 누락 / 메타데이터 / S 해석 / Plan 오류
    preparing --> stopping: stop 요청
    starting --> running: 모든 서비스 healthy
    starting --> degraded: 일부 unhealthy (failFast=false)
    starting --> failed: startupTimeout·unhealthy (failFast=true)
    starting --> stopping: stop 요청
    running --> degraded: 서비스 unhealthy·exited·violation / 프록시 down
    degraded --> running: 모두 복구
    running --> failed: docker 제어 불가 (reconcile 실패)
    degraded --> failed: docker 제어 불가 (reconcile 실패)
    running --> stopping: stop 요청
    degraded --> stopping: stop 요청
    stopping --> stopped
    stopped --> [*]
    failed --> [*]
```

- **`failed`는 종단 상태다.** 실패 사실을 보존하기 위해 정리 단계를 상태로 만들지 않고 `cleanup` 하위 필드로 기록한다: `pending | running | done | partial | skipped`. `run.cleanupOnFailure: true`(기본)면 실패 직후 자동 정리하고, `false`면 `skipped`로 남겨 디버깅용으로 리소스를 유지한다.
- `stopped`도 `cleanup: done | partial`을 가진다. `partial`이면 남은 리소스 목록(`leftovers`)을 기록하며, `airsim prune`으로 정리한다.

| 대상 | 상태 |
| --- | --- |
| 서비스 | `created → starting → healthy ⇄ unhealthy → exited | restarting | violation | proxy-failed | swapping`(FR-1.12b, P1) |
| 프록시 | `starting → ready ⇄ degraded(ingest 불가·버퍼링 중) → down` (Control channel이 15초 이상 끊기면 down으로 간주) |
| audit `stop` | 위반 서비스는 중지되어 `violation`이 되고, Run은 `degraded`가 된다(다른 서비스는 계속 동작) |

#### FR-9-B. CLI와 수명주기 요구사항

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-9.1 | CLI 명령: `airsim login --server <url>`, `airsim image push|ls|rm`, `airsim baseline ls|get|push`, `airsim extend <runId> [--ttl]`, `airsim export <runId> --format ndjson|har [--filter] [-o]`, `airsim archive ls|get|import` (P1), `airsim validate <file>`, `airsim plan <file>`(dry-run: operation별 판정 표), `airsim up <file> [--name] [--set k=v] [--detach]`, `airsim down <runId|--all>`, `airsim status [runId]`, `airsim logs <runId> [--service] [--follow] [--filter]`, `airsim prune`(라벨 기반 고아 리소스 정리), `airsim restart <runId> <svc>`, `airsim conform <runId> --service <svc> [--select] [--include-unsafe] [--all]`, `airsim image adopt <ref>`(admin) (P1: `airsim swap`, `airsim scenario run`, `airsim assert`). `up`/`plan`/`validate`는 `--baseline <name[@rev]>`, `--image`, `--virtual`, `--only`(FR-1.15)를 지원한다. `status`/`ls`는 기본으로 내 Run만, `--all`이면 팀 전체를 보여준다. | P0 |
| FR-9.2 | `airsim up`은 기본적으로 진행 상황을 스트리밍하고, Ctrl+C를 누르면 Run을 정상 종료한다. `--detach`면 runId만 출력하고 끝낸다. 종료 코드: 0 성공, 2 설정 오류, 3 Prepare 실패, 4 기동 실패(starting → failed), 5 Protocol Server 연결 실패, 6 인증·권한 오류, 7 한도·수용 초과. | P0 |
| FR-9.3 | Protocol Server가 재시작되면 **Reconcile**: 라벨로 docker 객체를 다시 찾아 DB의 Run 상태와 맞춘다. 프록시는 Control channel을 다시 연결한다. DB에 없는 Run의 리소스는 `orphan`으로 표시하고, 삭제는 `prune`으로만 한다. | P0 |
| FR-9.4 | Run 종료: Target을 `dependsOn` 역순으로 중지(SIGTERM, `stopGracePeriod` 기본 10초) → 프록시에 `flush` 명령 후 완료 응답 대기(최대 10초) → 프록시 중지 → 컨테이너·네트워크 삭제(`run.keepContainers: true`면 유지). | P0 |
| FR-9.5 | `airsim assert <runId> [--service] --max-simulate-ratio 0 --max-violations 0 --conformance pass` (CI용 종료 코드 반환). 모듈 저장소의 CI에서 "baseline + 내 이미지" Run을 띄워 검증하는 용도다. | P1 |

### FR-10. 적합성 테스트와 시나리오 (Driver)

먼저 완료된 **서버 모듈**은 호출해 줄 클라이언트 모듈이 아직 없을 수 있다. 이때 플랫폼이 T 정의로 요청을 만들어 직접 호출한다.

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-10.1 | **적합성 테스트(conformance sweep, REST)**: `airsim conform <runId> --service <svc> [--protocol] [--select <selector>…] [--include-unsafe] [--all]` 또는 GUI 버튼으로 실행한다(소유자·admin, FR-11.4). 대상은 그 서비스의 T operation 중 decision이 bypass인 것(= 모듈이 구현했다고 주장하는 것)이고, `--all`이면 simulate 대상까지 포함한다. **요청 생성**: 경로·쿼리·헤더·본문을 T 스키마의 `sampleValue`로 만들고(필수 필드만, example 우선) `conformance.fixtures`와 `conformance.auth`(FR-10.2)를 덮어쓴다. **경로 파라미터에 fixture가 없는 operation은 `skipped(no-fixture)`**(샘플 ID로는 404가 나와 의미가 없으므로). **판정**: 응답이 T의 2xx 상태 중 하나이고 그 스키마를 만족하면 `passed`. T에 정의된 2xx가 아닌 상태(예: 404)면 `inconclusive`. 정의되지 않은 상태, 스키마 위반, 타임아웃(`conformance.timeout`, 기본 10s)이면 `failed`. 401/403은 `failed(auth)`. **안전성**: 기본은 `GET`/`HEAD`/`OPTIONS`만 실행하고, `--include-unsafe`이면 전부 실행한다(정의 순서, 생성 operation 먼저). 부작용은 그 Run의 컨테이너 안에만 남는다(Run마다 격리). 요청은 Driver가 보내고 대상 Ingress를 거쳐 기록된다(`peer.from: driver`). 결과는 `conformance_reports`에 저장하고 FR-8.22로 표시한다. | P0 |
| FR-10.1b | JSON-RPC·WebSocket 적합성: JSON-RPC는 notification이 아닌 method를 호출하며 안전성 구분이 없으므로 `--include-unsafe`가 있을 때만 실행한다(`--select ns:…`로 범위 지정). WebSocket은 채널마다 연결해 reply가 정의된 client→server 메시지를 보내고 reply를 검증한다. 연결 인증 메시지(예: Fleet `/connection › hello`의 `token`)는 `conformance.auth.ws`로 채운다. | P1 |
| FR-10.2 | **요청 데이터·인증 보강**: `conformance.fixtures: [{operation, protocol?, request: {path, query, headers, body, wsPayload}}]`로 operation별 값(예: 실제로 존재하는 `productId`, `Idempotency-Key`)을 deep-merge한다. `conformance.auth: {protocol?, headers: {Authorization: "Bearer ${TOKEN}"}, ws?: {message, payload}}`는 모든 요청에 적용한다. 인증 값은 **쓰기 전용**이다(API·GUI·리포트·이벤트에 다시 노출하지 않고 이벤트에서는 마스킹, FR-7.3). baseline·Run 설정에 둘 수 있다. | P0 |
| FR-10.3 | **시나리오**: `scenarios/*.yaml` = 단계 목록 `{call: <operation>, service, request(템플릿), capture: {var: JSONPath}, expect: {status, schema: true, jsonPath 조건}}`. 이전 단계의 캡처 값을 다음 요청에 쓸 수 있다(주문 생성 → 결제 → 조회). `airsim scenario run <runId> <file>`로 실행하고, 결과는 적합성 리포트와 같은 형식이다. | P1 |
| FR-10.4 | 부하 모드: 시나리오를 동시성 N, 지속 시간 T로 반복 실행(연동 성능 확인). | P2 |

### FR-11. 팀 공유 서버 (멀티유저)

#### FR-11-A. 인증과 권한

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-11.1 | **로그인**: Google OAuth 2.0 / OIDC(authorization code + PKCE)로 로그인한다. 허용 이메일 도메인 `AUTH_ALLOWED_DOMAINS`(예: `aircode.kr`) 밖 계정은 거부한다. 세션은 httpOnly·Secure·SameSite=Lax 쿠키(서명된 JWT, 기본 12시간, 슬라이딩 갱신)이며, `PUBLIC_URL`로 콜백 URL을 정한다. 같은 워크스페이스의 docker-manager와 같은 방식이다. | P0 |
| FR-11.2 | **역할**: `admin`과 `member`. 최초 admin은 `AUTH_ADMINS`(이메일 목록)로 지정하고, 이후 admin이 GUI에서 역할을 바꾼다. 처음 로그인한 허용 도메인 사용자는 자동으로 `member`가 된다. | P0 |
| FR-11.3 | **개인 API 토큰 (CLI·CI용)**: GUI에서 발급·폐기하며 이름, 만료(기본 90일), 마지막 사용 시각을 보여준다. 토큰은 발급 시 한 번만 표시하고, DB에는 SHA-256 해시만 저장한다. `airsim login --server <url>`은 브라우저로 토큰 발급 페이지를 열고 토큰을 붙여넣게 하며, `~/.airsim/config.json`(권한 600)에 저장한다. 개인 토큰으로 만든 Run의 소유자는 그 사용자다. | P0 |
| FR-11.3b | **서비스 토큰(모듈 CI용)**: admin이 발급하고 `maintainers`(이메일 목록)를 둔다. 이 토큰으로 만든 Run의 소유자는 `{kind: service, id, name}`이며, 제어 권한은 admin과 토큰 maintainers에게 있다. 동시 Run 한도는 `SIM_SERVICE_MAX_RUNS`(기본 4)다. | P1 |
| FR-11.4 | **권한 규칙**: 모든 로그인 사용자는 모든 Run, 이벤트, 리포트, 이미지, baseline을 **조회**할 수 있다. Run 제어(중지·swap·restart·적합성/시나리오 실행·WS 주입·삭제)는 **소유자와 admin**만 한다. baseline 수정은 admin과 그 baseline의 `maintainers`, 호환성 레지스트리·한도·사용자·전체 prune은 admin만 한다. 권한이 없으면 `403 {code: forbidden}`. | P0 |
| FR-11.16 | **로컬 모드**: `AUTH_MODE=none`은 GUI/API가 `127.0.0.1`에만 바인딩될 때만 허용하고(아니면 기동 거부), 단일 사용자 `local`(admin)로 동작한다. 개발·테스트·데모용이다. | P0 |
| FR-11.17 | **forward-auth**: `GET /auth/verify`가 세션을 확인해 204/401을 돌려준다. 같은 서버의 Protocol Designer 등 내부 도구를 리버스 프록시(Caddy `forward_auth`, nginx `auth_request`)로 보호하는 데 쓴다(§14.2 Q7). | P1 |

#### FR-11-B. 이미지

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-11.5 | **이미지 push**: `airsim image push <ref>…`. ① **플랫폼 확인**: CLI가 로컬 이미지의 OS/아키텍처를 서버 플랫폼(`GET /me`에 포함, 서버 `docker info`)과 비교해 다르면 거부한다. Apple Silicon(arm64) PC에서 amd64 서버로 올릴 때는 `docker buildx build --platform linux/amd64`를 안내한다. containerd 이미지 저장소(멀티 플랫폼)이면 `docker save --platform <서버 플랫폼>`을 쓴다. ② **중복 확인**: 키는 서버 플랫폼 이미지의 **config digest**다. CLI는 `docker image inspect`(containerd 저장소에서는 플랫폼 manifest)에서 이를 구해 `HEAD /api/sim/images/by-id/:digest`로 묻고, 있으면 태그만 연결한다(전송 생략). digest를 구할 수 없으면 사전 확인 없이 업로드하고 서버가 판정한다. ③ **업로드**: `docker save` 스트림을 gzip으로 `PUT /api/sim/images/upload?tags=`에 보낸다(상한 `SIM_MAX_IMAGE_UPLOAD` 기본 10 GiB, 진행률 표시, 중단 시 처음부터). ④ **안전한 적재**: 서버는 임시 파일로 받은 뒤 tar의 `manifest.json`에서 `RepoTags`를 **제거하고** load한다(tar 안의 태그로 다른 이미지를 덮어쓰지 못하게). 그다음 요청한 태그만 권한 확인(FR-11.6) 후 붙이고, 적재된 config digest가 ②와 같은지 확인한다. ⑤ 적재 후 FR-2 라벨을 판독해 **메타데이터 미리보기**(serverName, releaseVersion, protocols, extra/pendingFeatures, 판독 오류)를 출력한다. ⑥ 내부 이미지 이름(`aircode/air-proxy`)은 거부한다. | P0 |
| FR-11.6 | **이미지 관리·소유**: GUI/CLI(`airsim image ls/rm`)로 목록, 검색, 업로더, 업로드 시각, 크기, 플랫폼, 메타데이터, 사용 중인 Run·baseline, 태그 이력을 보여준다. **repository 소유**: repository(예: `aircode/store-api`)를 처음 push한 사용자가 소유자가 되고, 소유자가 다른 사용자를 공동 소유자로 추가한다. 그 repository에 대한 push·태그 덮어쓰기·삭제는 소유자·공동 소유자·admin만 한다. 서드파티 이미지(`mongo:7` 등)는 admin이 push하거나, 서버에 이미 있는 이미지를 `airsim image adopt <ref>`(admin)로 등록한다. **태그 규칙**: 정식 semver 태그(`3.6.0`)는 불변(`SIM_IMMUTABLE_RELEASE_TAGS=true`)이다. 그 밖의 태그(`3.6.0-dev.2`, `latest`)는 소유자가 덮어쓸 수 있고 이전 ID를 이력에 남긴다. baseline이 참조하는 태그를 덮어쓰면 경고하고 `--force`를 요구한다. 삭제는 사용 중이면 거부한다. 플랫폼은 Image 컬렉션에 등록된 이미지만 관리하며, 등록되지 않은 서버 이미지는 건드리지 않는다. | P0 |
| FR-11.6b | **GC·저장소 한도**: Run·baseline에서 참조되지 않고 `SIM_IMAGE_GC_DAYS`(기본 14일, `0`이면 나이 조건 없음) 동안 쓰이지 않은 **등록 이미지**를 매일 정리한다. `SIM_IMAGE_STORAGE_QUOTA`(기본 200 GiB)를 넘으면 오래된 미사용 이미지부터 정리하고, 그래도 넘으면 push를 거부한다. 로컬 모드에서는 꺼진다(서버 docker가 개발자 docker와 같으므로). | P1 |
| FR-11.7 | **레지스트리 pull**: `pullPolicy: ifNotPresent`를 `SIM_ALLOWED_REGISTRIES`(예: `registry.aircode.kr/`)에 속한 이미지에만 허용한다. 레지스트리 자격 정보는 서버 설정에만 둔다. 모듈 CI가 레지스트리에 push하는 팀을 위한 옵션이다. | P1 |

#### FR-11-C. Baseline·한도·공유 자원

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-11.8 | **서버 baseline**: 이름 있는 설정(예: `store-v2`)을 서버에 저장한다. 생성은 member 누구나 할 수 있고 생성자가 첫 maintainer가 된다. 저장할 때마다 revision이 증가하며(불변 이력), 설명·`maintainers`·변경 메모를 둔다. 수정은 admin과 maintainers, 삭제는 admin만 한다. **저장 형식**: 완전히 인라인된 설정만 저장한다. `airsim baseline push`가 `files.from`·`compatFile`·`envFile`·로컬 `extends`를 인라인하고, GUI 편집기에서는 로컬 경로 참조를 쓸 수 없다. `${VAR}`는 남겨 둘 수 있으며, Run 생성 시 서버가 요청의 `set` 값(CLI `--set`, GUI 변수 입력 폼)으로 치환한다. 기본값 없이 남은 변수가 있으면 검증 오류다. **이미지 고정**: 저장 시 각 이미지 ref를 그 시점의 image ID로 해석해 함께 기록한다. Run 생성 때 ref가 다른 ID를 가리키면 경고 `baseline-image-drift`를 남기고 현재 ref를 쓴다(`--pin`이면 기록된 ID를 쓴다). Run은 사용한 baseline 이름·revision을 기록한다. GUI에서 YAML 편집 + 검증 + Plan 미리보기를 제공하고, CLI는 `airsim baseline ls/get/push`다. | P0 |
| FR-11.9 | **한도(quota)**: 사용자당 동시 Run `SIM_USER_MAX_RUNS`(기본 2, admin이 사용자별로 조정), 서버 전체 `SIM_MAX_RUNS`(기본 10), Run당 서비스 30개(virtual 포함). `cleanupOnFailure: false`·`keepContainers`로 남긴 리소스도 소유자의 한도에 포함한다. 컨테이너 자원은 **limit**(기본 cpu 2 / memory 2 GiB, 상한 4 / 8 GiB)과 **reservation**(기본 memory 256 MiB)으로 나눈다. 한도 초과는 `429 {code: quota-exceeded}`다. | P0 |
| FR-11.9b | **수용 검사**: 새 Run의 memory reservation 합계(Target + 프록시 128 MiB + Driver 128 MiB 포함)와 실행 중 Run의 합계를 더한 값이 `docker info`의 `MemTotal` × `SIM_MEMORY_HEADROOM`(기본 80%)을 넘으면 `429 {code: capacity-exceeded}`. macOS에서는 Docker Desktop VM 메모리가 기준이다. GUI에 현재 예약·사용량을 보여준다. | P1 |
| FR-11.10 | **TTL·유휴 종료**: Run은 `run.ttl`(기본 8시간, 최대 24시간)이 지나거나, `run.idleTimeout`(기본 2시간) 동안 non-system 트래픽과 소유자 조작이 없으면 자동 종료된다. 종료 15분 전에 GUI 배너와 SSE `alert`로 알리고, 소유자는 연장할 수 있다(1회 최대 TTL만큼). 자동 종료 사유(`ttl-expired`, `idle`)는 `statusHistory`에 남는다. 실패 후 남긴 리소스(`cleanup: skipped`)와 `keepContainers` 리소스는 `SIM_RETAIN_TTL`(기본 24시간) 뒤 자동 정리한다. CI처럼 짧게 쓰는 Run은 `run.ttl`을 짧게 주면 된다. | P0 |
| FR-11.11 | **expose 포트**: `hostPort`를 생략하면 `SIM_EXPOSE_PORT_RANGE`(기본 20000–29999)에서 자동 할당하고, `EXPOSE_HOST`(팀 네트워크 인터페이스)에 바인딩한다. 할당된 URL은 GUI·CLI(`airsim status`)에 표시한다. 고정 `hostPort`는 admin만 지정할 수 있고, 충돌하면 검증 오류다. expose된 앱에는 플랫폼 인증이 걸리지 않으므로 팀 네트워크 안에서만 접근하도록 서버 방화벽으로 제한한다(§10). | P0 |
| FR-11.11b | 인증 게이트 expose: `https://<svc>--<runId>.airsim.team` 서브도메인을 리버스 프록시 + 플랫폼 세션으로 보호한다. | P1 |
| FR-11.12 | **파일 주입 (bind mount 대체)**: 공유 서버의 호스트 경로를 마운트하는 것은 위험하므로, member는 `volumes`(호스트 bind)를 쓸 수 없다. 대신 `files: [{path, content | from, mode?, uid?, gid?}]`를 쓴다(기본 mode 0444, uid/gid는 이미지 `User`). CLI가 `from`(로컬 파일)을 읽어 `content`로 인라인한다(파일당 1 MiB, 서비스당 10 MiB). 서버는 Target create 후 start 전에 `putArchive`로 넣고, restart·swap 때 다시 넣는다. 파일 내용은 API·GUI에서 소유자·admin에게만 보이고, 다른 팀원에게는 경로·크기만 보인다. 호스트 bind는 admin만 `SIM_ALLOWED_BIND_ROOTS` 안에서 read-only로 허용한다. | P0 |
| FR-11.13 | **비밀값 가리기**: `env` 중 키가 `*SECRET*`, `*TOKEN*`, `*PASSWORD*`, `*KEY*` 패턴이거나 `secretEnv:`에 둔 값은 API·GUI에서 소유자·admin이 아닌 사용자에게 `****`로 보인다. 저장은 서버 키(`SIM_SECRET_KEY`)로 암호화한다. | P1 |

#### FR-11-D. 감사·알림

| ID | 요구사항 | 우선순위 |
| --- | --- | --- |
| FR-11.14 | **감사 로그**: 로그인/로그아웃, 토큰 발급·폐기, Run 생성·중지·swap·restart·삭제·TTL 연장·자동 종료, 이미지 push·삭제·GC, baseline 저장, 호환성 규칙 변경, 역할·한도 변경, prune, 적합성/시나리오 실행을 `{at, actor, action, target, detail}`로 기록한다(보존 180일). admin GUI에서 필터해 조회한다. | P0 |
| FR-11.15 | **알림**: Slack 웹훅으로 Run 실패, 적합성 실패, baseline 변경, 새 프로토콜 버전 감지를 알린다(채널은 baseline별로 설정). | P2 |

---

## 6. 데이터 모델

### 6.1 시뮬레이션 설정 (airsim/v1)

#### 6.1.1 예시 — `examples/golden-store/sim.yaml`

```yaml
apiVersion: airsim/v1
name: store-v2-rehearsal
description: store-web을 Online Store API 2.0.0 기준으로 검증 (+ Fleet WS 2.0.0)

protocols:                      # 이번 Run의 T
  - { ref: "Online Store API", version: 2.0.0 }
  - { ref: "Fleet Dispatch Realtime API", version: 2.0.0 }
  - { ref: "Wallet Ledger RPC", version: 2.0.0 }

compat:                         # releaseVersion → S (P0). 또는 compatFile: ./compat.yaml (CLI가 인라인)
  - { serverName: store-api, releaseRange: ">=3.2.0 <3.6.0", protocol: "Online Store API", protocolVersion: 1.1.0 }
  - { serverName: store-api, releaseRange: ">=3.6.0",        protocol: "Online Store API", protocolVersion: 2.0.0 }
  - { serverName: fleet-gw,  releaseRange: ">=1.0.0 <2.0.0", protocol: "Fleet Dispatch Realtime API", protocolVersion: 1.0.0 }

run:
  audit: { onViolation: stop }
  cleanupOnFailure: true

defaults:
  simulation:
    changeSensitivity: any
    validateRequests: log
  capture:
    redact: ["$.password", "$.card.number"]

services:
  - id: store-api               # 픽스처 라벨: server.name=store-api, server.version=3.4.1 (protocols 없음)
    image: aircode/store-api:3.4.1
    env: { DB_URL: "mongodb://store-db:27017/store" }
    serves:
      - { protocol: "Online Store API", port: 8080, systemPaths: [/health] }
    healthcheck: { http: { port: 8080, path: /health } }
    dependsOn: [{ service: store-db, condition: healthy }]
    simulation:
      stubs:
        - operation: "POST /orders/{orderId}/payments"
          respond: { status: 201, body: { status: "succeeded" } }   # 샘플 위에 deep-merge
      # overrides: [{ operation: "GET /products", decision: bypass }]  # 부록 A는 overrides 없이 계산
    ui: { group: commerce, order: 1, pinnedOperations: ["POST /orders"] }

  - id: store-db
    image: mongo:7
    serves: [{ protocol: tcp, port: 27017 }]
    healthcheck: { tcp: { port: 27017 } }
    metadataOverride: true      # 서드파티 이미지 (OCI 라벨은 베이스 ubuntu 값이라 사용 불가)
    metadata: { serverName: mongo, releaseVersion: 7.0.0 }

  - id: fleet-gw                # 픽스처 라벨: server.name=fleet-gw, server.version=1.8.0
    image: aircode/fleet-gw:1.8.0
    serves: [{ protocol: "Fleet Dispatch Realtime API", port: 9000 }]
    simulation:
      triggers:                 # T의 server→client added 메시지만 허용
        - { message: "/trips/{tripId} › etaUpdated", interval: 5s }
        # /notifications 는 채널 전체가 added → 프록시가 채널을 합성.
        - { message: "/notifications › noticePublished", onConnect: true }

  - id: ledger                  # 미착수 모듈 → 가상 서비스 (FR-1.11)
    virtual: true
    serves: [{ protocol: "Wallet Ledger RPC", port: 7000 }]

  - id: store-web               # 픽스처 라벨: server.name=store-web, server.version=5.0.0-rc.2
    image: aircode/store-web:5.0.0-rc.2
    serves: [{ protocol: http, port: 3000 }]    # 웹 UI, HTTP passthrough (전체 캡처)
    expose: [{ port: 3000 }]                   # hostPort 생략 = 자동 할당 (FR-11.11)
    consumes: [store-api, fleet-gw]             # 토폴로지 예상 엣지
    ui: { group: clients }
```

AC-8(메타데이터 불일치)은 별도 설정 `examples/golden-store/meta-mismatch.yaml`을 쓴다. 이 설정은 `metadata.endpoint`를 선언하고, 픽스처 라벨은 1.1.0인데 엔드포인트는 2.0.0을 응답한다.

#### 6.1.2 필드 레퍼런스

**병합 규칙**: 서비스 수준 값 > `defaults` > 내장 기본값. 객체는 deep-merge하고 배열은 교체한다. `overrides`, `stubs`, `triggers`, `serves`, `expose`, `dependsOn`, `consumes`는 서비스 수준에만 둘 수 있다. 서비스가 Designer 프로토콜을 둘 이상 서빙하면 `overrides`/`stubs`/`triggers` 항목에 `protocol`을 반드시 지정해야 한다(하나면 생략 가능).

| 경로 | 스코프 | 타입 | 기본값 | FR |
| --- | --- | --- | --- | --- |
| `apiVersion` | run | `"airsim/v1"` | 필수 | 1.1 |
| `extends` | run | `baseline:<name>[@rev]`(서버에서 병합) \| path \| path[](CLI에서 병합) | — | 1.15, 11.8 |
| `conformance.fixtures[]` `{operation, protocol?, request: {path, query, headers, body, wsPayload}}` | run | — | `[]` | 10.2 |
| `conformance.auth` `{protocol?, headers, ws?: {message, payload}}` | run | 쓰기 전용 | — | 10.2 |
| `conformance.timeout` | run | duration | `10s` | 10.1 |
| `name`, `description` | run | string | name 필수 | 8.1 |
| `protocols[]` `{ref, version}` | run | ref: id\|name, version: semver\|`latest` | `[]` | 3.3, 5-C |
| `compat[]` `{serverName, releaseRange, protocol, protocolVersion}` | run | — | `[]` | 2-C |
| `compatFile` | run (CLI 전용) | path | — | 1.14 |
| `run.audit.onViolation` | run | `stop`\|`warn` | `stop` | 4.4 |
| `run.cleanupOnFailure` | run | bool | `true` | 9-A |
| `run.keepContainers` | run | bool | `false` | 9.4 |
| `run.allowUnsafe` | run | bool — **admin만** | `false` | §10-6 |
| `privileged`, `pidMode`, `dockerSocket` | service | bool / `host` / bool — `run.allowUnsafe` + admin 필요 | `false` / — / `false` | §10-6 |
| `pidsLimit` | service, defaults | int — 상향은 admin만 | `1024` | §10-8 |
| `services[].id` | service | `^[a-z][a-z0-9-]{1,30}$`, 예약어 제외 | 필수 | §2 |
| `image` | service | string | 필수(`virtual` 제외) | 1.3 |
| `virtual` | service | bool | `false` | 1.11 |
| `env`, `command`, `entrypoint`, `workingDir`, `volumes` | service | — | — | 1.4 |
| `envFile`, `tmpfs`, `user`, `labels` | service | — | — | 1.4b (P1) |
| `serves[]` `{protocol, port, basePath?, targetBasePath?, supportedVersion?, systemPaths?}` | service | protocol: Designer ref\|`http`\|`tcp` | `[]` | 4.2, 4.9, 5-E |
| `serves[].extraFeatures` / `pendingFeatures` / `featuresVersion` / `declaredBasePath` | service | selector[] / selector[] / semver / path | 메타데이터 값 / — / — / S base path | 2.9 |
| `serves[].scope` `{include, exclude}` | service | selector[] | 전체 | 4.11 (P1) |
| `simulation.scopePolicy` | service, defaults | `reject`\|`unknown` | `reject` | 4.11 (P1) |
| `simulation.pendingPolicy` | service, defaults | `simulate`\|`reject` | `simulate` | 5-C |
| `metadata` `{serverName, releaseVersion, protocols?, endpoint?}` | service | — | — | 2-A |
| `metadataOverride` | service | bool | `false` | 2.1 |
| `strictMetadata` | service, defaults | bool | `false` | 2.3 |
| `healthcheck` `{http:{port,path} \| tcp:{port}, interval, timeout, retries}` | service, defaults | — | interval 2s, timeout 1s, retries 3 | 1.6 |
| `startupTimeout` | service, defaults | duration | `120s` | 1.6 |
| `failFast` | service, defaults | bool | `true` | 9-A |
| `dependsOn[]` `{service, condition}` | service | condition: `started`\|`healthy` | `[]` | 1.5 |
| `restart` | service, defaults | `no`\|`on-failure[:N]` | `no` | 1.8 |
| `stopGracePeriod` | service, defaults | duration | `10s` | 9.4 |
| `expose[]` `{port, hostPort?}` | service | hostPort: 정수(admin만)\|생략=자동 | `[]` | §4.3-8, 11.11 |
| `files[]` `{path, content \| from(CLI), mode?}` | service | — | `[]` | 11.12 |
| `resources` `{cpus, memory, memoryReservation}` | service, defaults | — | limit 2 / 2g, reservation 256m (상한 4 / 8g) | 11.9 |
| `run.ttl` | run | duration | `8h` (최대 `24h`) | 11.10 |
| `run.idleTimeout` | run | duration | `2h` | 11.10 |
| `pullPolicy` | service, defaults | `never`\|`ifNotPresent`ᴾ¹ (허용 레지스트리만) | `never` | 11.7 |
| `secretEnv` | service | `{KEY: value}` | `{}` | 11.13 (P1) |
| `consumes[]` | service | serviceId[] | `[]` | 8.15 |
| `proxy.decisionHeader` | service, defaults | bool | `true` | 4.6 |
| `proxy.upstreamTimeout` | service, defaults | duration | `30s` | §8 |
| `simulation.changeSensitivity` | service, defaults | `any`\|`impact` | `any` | 5-C |
| `simulation.addedPolicy` | service, defaults | `simulate`\|`reject` | `simulate` | 5-C |
| `simulation.changedPolicy` | service, defaults | `simulate`\|`bypass`\|`adapt`ᴾ¹ | `simulate` | 5-C |
| `simulation.removedPolicy` | service, defaults | `reject`\|`bypass` | `reject` | 5-C |
| `simulation.unknownPolicy` | service, defaults | `bypass`\|`reject` | `bypass` | 5-C |
| `simulation.legacyPathPolicy` | service, defaults | `bypass`\|`reject` | `bypass` | 5-E |
| `simulation.changedClientPolicy` | service, defaults | `forward`\|`simulate`\|`drop` | `forward` | 5-F |
| `simulation.changedPushPolicy` | service, defaults | `synthesize`\|`forward`\|`drop` | `synthesize` | 5-F |
| `simulation.strictTransform` | service, defaults | bool | `false` | 5-H |
| `simulation.enumMap` | service, defaults | `{ "<schemaPath>": { from: to } }` | `{}` | 5-H |
| `simulation.validateRequests` | service, defaults | `off`\|`log`\|`enforce`ᴾ¹ | `log` | 6.8 |
| `simulation.enforceAuth` | service, defaults | bool | `false` | 6.9 (P1) |
| `simulation.cors` | service, defaults | `{allowOrigins, allowHeaders}` \| null | `null` | 5.1 |
| `simulation.rejectResponse` | service, defaults | `{rest:{status}, jsonrpc:{code}, wsHandshake:{status}}` | 410 / -32601 / 404 | 5-G |
| `simulation.wsRejectClose` | service, defaults | close code \| null | `null` | 5-G |
| `simulation.overrides[]` `{operation, decision, protocol?}` | service | — | `[]` | 5-C |
| `simulation.stubs[]` `{operation, protocol?, match?ᴾ¹, respond}` | service | — | `[]` | 6.6 |
| `simulation.triggers[]` `{message, protocol?, onConnect? \| interval? \| after?+delay? \| manual?ᴾ¹}` | service | message: `channel › message` | `[]` | 5-F |
| `simulation.latency`, `simulation.faults` | service, defaults | — | — | 6.7 (P1) |
| `capture.maxBodyBytes` | service, defaults | int | `65536` | 7.2 |
| `capture.redact` | service, defaults | JSONPath[] | `[]` | 7.3 |
| `capture.redactDefaults` | service, defaults | bool | `true` | 7.3 |
| `capture.bodySampleRate` | service, defaults | 0..1 | `1.0` | 7.7 (P1) |
| `capture.fullBody` / `capture.fullBodyMaxBytes` | service, defaults | bool / bytes | `false` / `10485760` (상한 100 MiB) | 7.12 (P1) |
| `serves[].capture` `{payload, maxBytesPerDirection, decoder?}` (tcp 전용) | service | bool / bytes / `mongodb`\|`redis`\|`postgres` | `false` / `65536` / — | 7.13 (P1), 7.14 (P2) |
| `run.archive` | run | bool | `true` | 7.11 (P1) |
| `ui` `{group, order, size, widgets, pinnedOperations, color, icon, hidden}` | service | — | — | 8-B |

### 6.2 Run / Service (MongoDB `air_simulator`)

```ts
Run {
  _id: string               // runId
  name, description
  config: object            // 변수 치환·파일 인라인·기본값 적용 후 정규화된 설정
  configHash: string
  status: 'pending'|'preparing'|'starting'|'running'|'degraded'|'stopping'|'stopped'|'failed'
  cleanup: 'pending'|'running'|'done'|'partial'|'skipped'
  statusHistory: [{ status, at, reason? }]
  error?: { code, message, details }
  protocols: [{ protocolId, name, type, targetVersion, versionDocId }]
  network: { subnet, ctl, sim, services: { [serviceId]: string } }
  leftovers?: [{ kind: 'container'|'network', id, name }]
  eventCount: number        // FR-7.10 상한 관리
  swaps: [{ serviceId, from: imageRef|'virtual', to: imageRef|'virtual', at, planRevision }]   // FR-1.12b (P1)
  layoutOverrides?: object
  owner: { kind: 'user'|'service', id, name }   // FR-11.4, FR-11.3b
  baseline?: { name, revision }   // FR-11.8
  expiresAt: Date, lastActivityAt: Date, extensions: number   // FR-11.10
  expose: [{ serviceId, port, hostPort, url }]   // FR-11.11
  createdAt, startedAt?, stoppedAt?
}

Service {
  _id: `${runId}:${serviceId}`
  runId, serviceId, virtual: boolean
  image: { ref, id /* Prepare 시 고정한 image ID */, platform, labels }
  metadata: {
    serverName, releaseVersion, build?,
    protocols: [{ name, version, port, featuresVersion?, extraFeatures?, pendingFeatures?, declaredBasePath? }],
    sources: { serverName: 'label'|'label-oci'|'env'|'endpoint'|'config', releaseVersion: ..., protocols: ... },
    unverified: boolean,               // metadataOverride 또는 label-oci
    runtimeVerified: boolean, mismatches?: [{ field, before, after }]
  }
  serves: [{
    protocol: string, protocolId?, type: 'rest'|'jsonrpc'|'websocket'|'http'|'tcp', port,
    supportedVersion?, supportedResolvedBy?: 'config'|'metadata'|`compat:${string}`|'none', floorOf?: string,
    targetVersion?, basePath?, targetBasePath?
  }]
  planId, planRevision
  tokenHash: string                    // 프록시별 ingest 토큰 (SHA-256)
  docker: { targetId?, proxyId, simIp }
  status, statusHistory, restarts, exitCode?
  proxy: { status, version, epoch, lastHeartbeatAt, queue, dropped, controlConnected: boolean }
}
```

### 6.3 Routing Plan

```ts
Plan {
  _id, runId, serviceId, revision: number, compiledAt
  designerVersion: string              // diff 규칙 재현성
  ingress: [{ port, mode: 'protocol'|'http'|'tcp', protocols: string[] /* protocolId */ }]
  egress:  [{ port, mode: 'http'|'tcp', destinations: [{ serviceId, simIp, port }] }]
  peers:   { [simIp]: serviceId }      // peer.from 식별
  system:  { healthPaths: string[], metaEndpoint?: string, probes: Probe[] }
  protocols: [{
    protocolId, name, type,
    supported: { version, versionDocId, specHash, basePath } | null,   // null = none
    target:    { version, versionDocId, specHash, basePath },
    relation: 'equal'|'upgrade'|'server-ahead'|'none',
    wire?: { envelope, typeField, dataField }
    targetModels: Model[], supportedModels: Model[]
    operations: [{
      key, routeKey, displayKey, kind: 'endpoint'|'method'|'message',
      classification: 'unchanged'|'cosmetic'|'added'|'changed'|'removed',
      decision: 'bypass'|'simulate'|'reject'|'adapt',
      decidedBy: 'classification'|'policy'|'declared'|'override',
      declared?: { kind: 'extra'|'pending', selector: string, source: 'config'|'label'|'env'|'endpoint' },
      causes: [{ ...DiffChange, via?: string /* 모델명 | 'global' */, cosmetic: boolean, serverImpact: boolean }],
      match: { method?, pattern?, rpcMethod?, channel?, message?, direction?: 'client'|'server' },
      target?: OperationSpec, supported?: OperationSpec,
      stubs: Stub[], latency?, faults?, triggers?: Trigger[]
    }]
  }]
  policies: { unknownPolicy, legacyPathPolicy, validateRequests, enforceAuth, cors, changedClientPolicy, changedPushPolicy, strictTransform, enumMap, rejectResponse, wsRejectClose }
  capture:  { maxBodyBytes, redact, redactDefaults, bodySampleRate }
  warnings: [{ code, message, operation? }]   // target-not-specified, trigger-missing, stub-schema, floor-version, draft, server-ahead-major …
}
```

### 6.4 Traffic Event

```ts
TrafficEvent {
  _id: string                       // UUIDv7 (프록시 생성)
  phase: 'complete'|'open'|'closed' // 오래 열린 교환만 open → closed (FR-7.1)
  runId, serviceId                  // 기록한 프록시의 서비스
  ts: Date                          // 요청 수신(연결 시작) 시각
  endTs?: Date
  kind: 'http'|'jsonrpc'|'jsonrpc-batch'|'ws-connection'|'ws-message'|'tcp'|'tcp-message'|'dns'
  system: boolean                   // health·meta 프로브 등 (지표 제외)
  direction: 'ingress'|'egress'
  peer: { from: serviceId|'host'|'driver'|'unknown', to: serviceId|string /* dns: 질의 이름 */ }
  conformanceRunId?: string         // Driver 적합성/시나리오 요청
  traceId, spanId, parentSpanId?, batchId?, connectionId?
  protocolId?, protocolType?
  operationKey?, routeKey?
  classification?: 'unchanged'|'cosmetic'|'added'|'changed'|'removed'|'unknown'
  decision: 'bypass'|'simulate'|'reject'|'adapt'|'passthrough'
  decidedBy?: 'classification'|'policy'|'declared'|'override'
  declared?: { kind: 'extra'|'pending', selector, source }
  decisionReason?: string           // 예: 'changed:Models.Product.price', 'method-not-allowed', 'unknown-operation'
  planRevision: number
  rewrite?: { from: string, to: string }
  legacyPath?: boolean
  request:  { method?, path?, query?, headers, body?, bodySize, truncated, bodyRef?, encoding?, rpcId?, wsDirection?, wsMessage? }
  response: { status?, headers, body?, bodySize, truncated, bodyRef?, encoding?, rpcError?: { code, message } }
  tcp?:     { bytesIn, bytesOut, durationMs, closeReason, payload?: { in?: bodyRef, out?: bodyRef, truncated }, decoder?: string }
  tcpMessage?: { connectionEventId, direction, command, summary, document? }   // FR-7.14 (P2)
  ws?:      { closeCode?, closeReason?, subprotocol?, messagesIn, messagesOut }
  timing:   { totalMs, upstreamMs?, simulatedDelayMs? }
  error?:   { code: 'upstream-timeout'|'upstream-refused'|'upstream-handshake-failed'|'unknown-destination'|'egress-blocked'|'parse-error'|'adapt-failed', message }
  validation?: [{ against: 'target'|'supported', where: 'request'|'response', path?, message?, skipped?: boolean, reason?: string }]
  transform?:  [{ path, action: 'copied'|'removed'|'filled'|'coerced'|'failed', from?, to? }]
}
```

- 인덱스: `{runId, ts}`, `{runId, serviceId, ts}`, `{traceId}`, `{runId, operationKey, ts}`, `{runId, decision, ts}`, `{runId, 'response.status', ts}`, `{runId, phase}`(열린 연결 조회). TTL은 `ts` 기준(FR-7.10).
- 본문은 이벤트 문서에 인라인으로 저장한다(최대 2 × 64 KiB). 목록 API는 projection으로 본문을 제외한다. 전체 본문(FR-7.12)과 TCP 내용(FR-7.13)은 GridFS `event_bodies`에 두고 `bodyRef`(`{fileId, size, sha256}`)로 참조한다.

### 6.5 지표 (Metrics)

- 출처는 프록시 heartbeat의 누적 카운터 delta(FR-7.6) **하나뿐**이다.
- 저장: MongoDB **time-series 컬렉션** `metrics`(`timeField: ts`, `metaField: {runId, serviceId, direction, peer, operationKey, decision, statusClass}`, 5초 버킷). 보존은 FR-7.10을 따르고, 조회 시 `step`(5s/1m/5m)에 맞춰 `$group`으로 합친다.
- 지연 히스토그램 고정 버킷(병합 가능): 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, +Inf ms. 백분위는 버킷 보간으로 구한다.
- 컨테이너 리소스: `container_stats` time-series(CPU %, mem, net rx/tx, 5초 간격). 호스트의 docker stats API로 수집하므로 macOS 제약이 없다.

**statusClass**

| kind | 값 |
| --- | --- |
| http (REST, passthrough) | `1xx` `2xx` `3xx` `4xx` `5xx`, 프록시 자체 오류는 `proxy-error` |
| jsonrpc (원소) | `ok`, `rpc-error`, 프록시 오류 `proxy-error` |
| ws-message | `ok`, `parse-error` |
| ws-connection (closed) | `ws-normal`(1000·1001), `ws-abnormal`(그 외·비정상 종료) |
| tcp (closed) | `ok`, `tcp-error`(reset, timeout) |
| dns | `blocked` |

| 지표 | 정의 |
| --- | --- |
| RPS | ingress, non-system 카운트 / 초 (WS msg/s, TCP 연결/s 별도) |
| 오류율 | (`5xx` + `proxy-error` + `rpc-error` + `ws-abnormal` + `tcp-error`) / 전체. `4xx`는 따로 표시 |
| 지연 | p50/p95/p99. bypass는 upstream 지연을 따로 표시 |
| 시뮬레이션 비율 | simulate / (bypass + simulate + reject + adapt), 호출량 기준 |
| 기능 격차 | Plan 기준 decision ≠ bypass인 operation 수 / 전체 operation 수, 정적 기준 |
| 스키마 위반 | heartbeat `violations` 카운터 |

### 6.6 호환성 규칙

```ts
CompatRule { _id, serverName, releaseRange /* npm semver range */, protocol /* id|name */, protocolVersion, note?, source: 'config'|'registry', createdAt?, updatedAt? }
```

### 6.7 Layout 문서

```ts
Layout {
  runId, revision, generatedAt
  kpis: WidgetRef[]
  topology: { nodes: [{ serviceId, group, status, protocols }], expectedEdges: [{ from, to }] }
  mode: 'cards'|'compact'
  groups: [{
    id, title, order,
    cards: [{ serviceId, size: 's'|'m'|'l', color?, icon?,
              header: { status, image, versions: [{ protocol, supported, target }], gap: { simulate, reject, total } },
              tabs: [{ key: string /* protocolId | 'http' | 'tcp' | 'egress' */, widgets: [{ type: 'statusCodes'|'topOperations'|'topPaths'|'decisionDonut'|'rpcMethods'|'rpcErrors'|'wsConnections'|'wsRates'|'wsMessages'|'tcpConnections'|'egressTargets'|'pinnedOperations', params? }] }] }]
  }]
}
```

### 6.8 적합성 리포트 / 버전 준비도

```ts
ConformanceReport {
  _id, runId, serviceId, kind: 'conformance'|'scenario', scenario?: string
  actor: { kind: 'user'|'service', id }, options: { select, includeUnsafe, all, protocol }
  target: { serverName, releaseVersion, image: { ref, id } }, planRevision
  protocols: [{ protocolId, version }]
  startedAt, finishedAt
  summary: { passed, failed, inconclusive, skipped }
  results: [{ operation, protocolId, status: 'passed'|'failed'|'inconclusive'|'skipped',
              reason?: 'status-mismatch'|'schema-violation'|'timeout'|'auth'|'unsafe-skipped'|'no-fixture'|'not-implemented'|'non-2xx-defined',
              eventIds: string[], violations?: Validation[] }]
}

ReadinessEntry {           // FR-8.21, 키: (baseline, protocolId, version, serviceId, operation)
  baseline, protocolId, version, serviceId, serverName, releaseVersion, imageId, operation,
  state: 'verified'|'unverified'|'overridden'|'declared-pending'|'simulated'|'failed',
  evidence: { runId, reportId?, at }
}
```

### 6.9 팀 서버 (사용자·토큰·이미지·baseline·감사)

```ts
User        { _id, email, name, picture?, role: 'admin'|'member', quota?: { maxRuns?, maxCpus?, maxMemory? }, createdAt, lastLoginAt }
ApiToken    { _id, userId | null /* 서비스 토큰 */, name, tokenHash, scopes: ['member'], expiresAt, lastUsedAt?, createdAt, revokedAt? }
Image       { _id /* image ID(sha256) */, refs: [{ ref, taggedAt, taggedBy }], sizeBytes, uploadedBy, uploadedAt, lastUsedAt,
              metadata: ParsedMetadata | { error },   // FR-2 라벨 판독 결과
              tagHistory: [{ ref, previousId, at, by }] }
Baseline    { _id /* name */, description, maintainers: string[], latestRevision, createdBy, createdAt }
BaselineRev { baselineId, revision, config /* airsim/v1 YAML 원문 + 정규화본 */, note, author, createdAt }
AuditEntry  { _id, at, actor: { userId | 'system', email }, action, target: { kind, id }, detail, ip }
```

- 인덱스: `User.email`(unique), `ApiToken.tokenHash`(unique), `Image.refs.ref`, `BaselineRev{baselineId, revision}`(unique), `AuditEntry{at}`(TTL 180일).

---

## 7. API 명세 (Protocol Server)

| 리스너 | 바인딩 | 용도 |
| --- | --- | --- |
| GUI/관리 API | `127.0.0.1:4300` (`HOST`, `PORT`). 팀 서버에서는 같은 호스트의 리버스 프록시(TLS)가 `PUBLIC_URL`(예: `https://airsim.team`)로 공개한다. `TRUST_PROXY=loopback`, `AUTH_MODE=google`(기본) \| `none`(로컬 모드, FR-11.16) | 브라우저(세션 쿠키), CLI·CI(개인/서비스 토큰) |
| Ingest + Control | `INGEST_HOST:4310`. macOS 기본값은 `127.0.0.1`이다(Docker Desktop의 `host.docker.internal`이 호스트 loopback에 도달). Linux 기본값은 `0.0.0.0` + **소스 IP 허용 목록**(`SIM_SUBNET_POOL` 대역 + loopback, 그 밖은 즉시 연결 종료)이다. | 프록시 전용. 관리 API 라우트는 마운트하지 않는다 |

프록시에는 `AIRSIM_INGEST_URL=http://host.docker.internal:4310`을 전달하고, Linux에서는 `extra_hosts: host.docker.internal:host-gateway`를 지정한다. 프록시는 기동 시 연결을 먼저 점검하고, 실패하면 원인(`ingest-unreachable`)을 stderr에 남긴다. Run Controller는 docker logs로 이를 읽어 Run 오류로 보고한다.

### 7.0 초기 설치 값 (localhost 단계, §14.2 Q8)

당분간은 팀 서버 주소 대신 **localhost**에서 운영한다. 설계는 팀 공유 서버 기준 그대로 두고, 아래 환경변수만 localhost에 맞춘다. 팀 서버로 옮길 때는 오른쪽 열의 값으로 바꾸면 된다.

| 변수 | localhost 단계 값 | 팀 서버 전환 시 |
| --- | --- | --- |
| `PUBLIC_URL` | `http://localhost:4300` | `https://airsim.<팀 도메인>` (TLS 리버스 프록시 뒤) |
| `HOST` / `PORT` | `127.0.0.1` / `4300` | 동일 (리버스 프록시가 공개) |
| `AUTH_MODE` | `none` (로컬 모드, FR-11.16 — 단일 사용자 `local` admin). Google 로그인 흐름을 시험할 때는 `google`로 바꾸고 OAuth 클라이언트에 콜백 `http://localhost:4300/api/sim/auth/callback`을 등록한다(Google은 localhost http 콜백을 허용) | `google` |
| `AUTH_ALLOWED_DOMAINS` / `AUTH_ADMINS` | 미지정 (`AUTH_MODE=google`로 시험할 때만 테스트 계정으로 지정) | 팀 도메인 / 최초 admin 이메일 |
| `EXPOSE_HOST` | `127.0.0.1` | 팀 네트워크 인터페이스 IP |
| `INGEST_HOST` | `127.0.0.1` (macOS Docker Desktop) / Linux는 `0.0.0.0` + 소스 IP 허용 목록 | Linux 기본값 |
| `MONGODB_URI` | `mongodb://localhost:27017` (`mongodb` docker 컨테이너) | 동일 또는 서버 MongoDB |
| Protocol Designer | `http://localhost:4000` 직접 접근 | 리버스 프록시 + forward-auth (Q7) |

- CLI도 같은 값을 쓴다: `airsim login --server http://localhost:4300` (로컬 모드에서는 토큰 없이 동작).
- localhost 단계에서도 M1.5의 다중 사용자 기능(권한, 한도, TTL, 이미지 push, baseline)은 구현·테스트한다. 테스트는 가짜 OIDC 제공자와 `AUTH_MODE=google` 설정으로 수행하므로 실제 팀 도메인이 없어도 된다(AC-35~46).
- **localhost 단계는 1인 사용이다.** 다른 개발자는 접속할 수 없으므로 §1.1b의 팀 워크플로는 팀 서버로 전환(위 표 오른쪽 열 + `AUTH_MODE=google`)한 뒤에 시작한다. 이 전환이 M1.5의 완료 조건이다(§12).

### 7.1 관리 API (`/api/sim`)

인증 규칙: `/auth/*`와 `/health`를 제외한 모든 경로는 세션 쿠키 또는 `Authorization: Bearer <apiToken>`이 필요하다(없으면 `401`). 쿠키 인증의 상태 변경 요청은 `Origin` 검사로 CSRF를 막는다. 권한은 FR-11.4를 따른다(위반 시 `403`).

| Method | Path | 설명 | 우선순위 |
| --- | --- | --- | --- |
| GET | `/catalog/protocols` | 프로토콜 목록 (Designer DB) | P0 |
| GET | `/catalog/protocols/:ref/versions` | 릴리스 버전 목록 | P0 |
| GET | `/catalog/protocols/:ref/versions/:version` | 버전 스냅샷 | P0 |
| GET | `/catalog/protocols/:ref/diff?from=&to=` | 의미론적 diff | P0 |
| POST | `/configs/validate` | 설정 검증 (오류 목록) | P0 |
| POST | `/plans/preview` | 설정 → 서비스별 Plan (dry-run, 기동 없음. 라벨 판독은 함) | P0 |
| POST | `/runs` | Run 생성·기동 `{config, name?}` → `202 {runId}` (config는 CLI가 치환·인라인 완료) | P0 |
| GET | `/runs?status=&owner=me|<userId>|all&limit=&cursor=` | Run 목록 (기본 `owner=me`) | P0 |
| GET | `/runs/:id` | Run 상세 (서비스 포함) | P0 |
| POST | `/runs/:id/stop` | 종료 | P0 |
| DELETE | `/runs/:id` | 기록 삭제 (`stopped`/`failed`만) | P0 |
| GET | `/runs/:id/services/:sid/plan` | Plan | P0 |
| GET | `/runs/:id/layout` | 동적 레이아웃 문서 | P0 |
| GET | `/runs/:id/events?service=&direction=&decision=&kind=&status=&op=&trace=&violations=&system=&phase=&from=&to=&cursor=&limit=` | 이벤트 목록 (본문 제외, cursor 페이징) | P0 |
| GET | `/runs/:id/events/search?q=&from=&to=` | 본문 텍스트 검색 (시간 범위 필수, 스캔 상한) | P0 |
| GET | `/runs/:id/events/:eventId` | 이벤트 상세 (본문 포함) | P0 |
| GET | `/runs/:id/metrics?from=&to=&step=&groupBy=service,peer,operation,decision` | 지표 시계열 | P0 |
| GET | `/runs/:id/coverage` | 서비스 × operation 커버리지 표 | P0 |
| GET | `/runs/:id/stream` | SSE | P0 |
| GET | `/orphans` | 라벨은 있으나 DB에 없거나 종료된 Run의 docker 리소스 목록 | P0 |
| POST | `/prune` | 고아 리소스 삭제 `{runId?}` | P0 |
| GET | `/health` | Protocol Server 상태 (DB, docker 연결) | P0 |
| GET | `/auth/login`, `/auth/callback` | Google OAuth 로그인 / 콜백 | P0 |
| POST | `/auth/logout` | 로그아웃 | P0 |
| GET | `/auth/verify` | 리버스 프록시 forward-auth용 세션 확인 (204/401) — Designer 보호용 (FR-11.17) | P1 |
| GET | `/me` | 내 정보·역할·한도 사용량 | P0 |
| GET/POST/DELETE | `/me/tokens[/:id]` | 개인 API 토큰 | P0 |
| HEAD | `/images/by-id/:imageId` | 이미지 존재 확인 (push 사전 검사) | P0 |
| PUT | `/images/upload?tags=<ref,…>` | `docker save` gzip 스트림 업로드 → load → 메타데이터 미리보기 반환 | P0 |
| POST | `/images/tag` | 이미 있는 이미지에 태그 연결 `{imageId, ref}` | P0 |
| POST | `/images/adopt` | 서버에 이미 있는 이미지를 등록 `{ref}` — admin (FR-11.6) | P0 |
| GET/PUT | `/images/repos/:repo/owners` | repository 소유자·공동 소유자 | P0 |
| GET | `/images?q=` / `/images/:ref` | 이미지 목록 / 상세(메타데이터, 사용처, 태그 이력) | P0 |
| DELETE | `/images/:ref` | 이미지(태그) 삭제 — 업로더·admin, 미사용일 때 | P0 |
| GET/POST | `/baselines` | baseline 목록 / 생성(생성자가 첫 maintainer) | P0 |
| PATCH | `/baselines/:name` | 설명·maintainers 수정 — admin·maintainers | P0 |
| DELETE | `/baselines/:name` | 삭제 — admin, 참조하는 실행 중 Run이 없을 때 | P0 |
| GET | `/baselines/:name[@rev]` | baseline revision 조회 | P0 |
| PUT | `/baselines/:name` | 새 revision 저장 `{config, note}` — admin·maintainers | P0 |
| GET | `/baselines/:name/diff?from=&to=` | revision 간 diff | P1 |
| POST | `/runs/:id/extend` | TTL 연장 | P0 |
| GET/PUT | `/admin/users[/:id]` | 사용자·역할·한도 | P0 |
| GET | `/admin/capacity` | 서버 자원 예약/사용 현황 | P1 |
| GET | `/admin/audit?actor=&action=&from=&to=` | 감사 로그 | P1 |
| GET/POST/DELETE | `/admin/service-tokens[/:id]` | 서비스 토큰 | P1 |
| POST | `/runs/:id/services/:sid/swap` | 이미지 교체 `{image | virtual: true}` (FR-1.12b) | P1 |
| POST | `/runs/:id/services/:sid/restart` | 서비스 재시작 | P0 |
| POST | `/runs/:id/conformance` | 적합성 테스트 실행 `{service, protocol?, select?, includeUnsafe?, all?}` → `202 {reportId}` | P0 |
| GET | `/runs/:id/conformance[/:reportId]` | 적합성 리포트 목록/상세 | P0 |
| POST | `/runs/:id/scenarios` | 시나리오 실행 `{scenario}` → `202 {reportId}` | P1 |
| GET | `/readiness?protocol=&version=` | 버전 준비도 매트릭스 | P1 |
| POST | `/runs/:id/services/:sid/plan/recompile` | 정책 변경 후 재컴파일·반영 | P1 |
| PUT | `/runs/:id/layout/overrides` | 사용자 배치 저장 | P1 |
| GET | `/runs/:id/traces/:traceId` | 홉 체인 | P1 |
| GET | `/runs/:id/events/export?format=ndjson\|har&<이벤트 목록과 같은 필터>` | 내보내기 (스트리밍, FR-7.9) | P0 |
| GET | `/runs/:id/events/:eventId/body/:part` | 전체 본문·TCP 내용 내려받기 (`request`\|`response`\|`tcp-in`\|`tcp-out`) | P1 |
| GET | `/archives` / `/archives/:runId` | 아카이브 목록 / 파일 내려받기 | P1 |
| POST | `/archives/:runId/import` | 아카이브를 읽기 전용 Run으로 복원 | P1 |
| GET | `/runs/:id/services/:sid/logs?tail=&since=` | 컨테이너 로그 | P1 |
| POST | `/runs/:id/services/:sid/ws/:connectionId/inject` | WS 메시지 주입 | P1 |
| GET/POST/PUT/DELETE | `/compat[/:id]` | 호환성 레지스트리 | P1 |

오류 형식은 Designer와 같다: `{ error: string, code?: string, ...details }` + HTTP 상태 코드.

### 7.2 Ingest + Control API (`/ingest/v1`, `Authorization: Bearer <proxyToken>`)

| Method | Path | 설명 |
| --- | --- | --- |
| GET | `/plans/:serviceId` | 프록시용 Plan (ETag / If-None-Match) |
| GET | `/control` | **Control channel** (SSE, 프록시·Driver가 연결 유지). 명령: `plan.updated {revision}`, `flush {requestId}`, `probe.meta`, `conform.run {reportId, plan}`(Driver), `scenario.run {reportId, steps}`(Driver, P1), `ws.inject {connectionId, message, payload?}`(P1), `replay {eventId}`(P2), `shutdown`. 15초마다 keep-alive |
| POST | `/conformance/:reportId/results` | Driver가 operation별 결과를 보고 |
| POST | `/control/ack` | 명령 결과 `{requestId, ok, result?, error?}` |
| POST | `/proxy/ready` | 프록시 준비 완료 (바인딩된 IP·리스너 목록) |
| POST | `/events` | NDJSON(gzip) 배치. 응답 `{accepted, duplicates, rejected: [{id, reason}]}` |
| PUT | `/bodies/:eventId/:part` | 전체 본문·TCP 내용 스트리밍 업로드 (FR-7.12, 7.13) |
| POST | `/heartbeat` | 프록시 상태 + epoch/seq + 누적 카운터 + health 프로브 결과 |
| POST | `/probe/meta` | 메타데이터 엔드포인트 조회 결과 (FR-2.3) |

- 토큰은 **프록시(서비스)마다** 발급한다(256-bit). 프록시 환경변수로만 전달하고 DB에는 해시만 저장한다. 토큰의 `runId`·`serviceId` 범위를 벗어난 데이터는 거부하며, Run이 종료되면 무효화한다.
- 요청 크기 상한은 10 MiB이고(배치는 FR-7.4의 4 MiB flush로 그 아래 유지), 프록시당 초당 요청은 20회로 제한한다.

### 7.3 MCP (P2)

Designer처럼 MCP 도구를 노출한다: `sim_list_runs`, `sim_get_run`, `sim_start_run`, `sim_stop_run`, `sim_query_events`, `sim_get_coverage`, `sim_preview_plan`.

---

## 8. air-proxy 상세

| 항목 | 요구사항 |
| --- | --- |
| 구현 | Node.js 22 (ESM), `node:http`, `node:net`(TCP), `ws`, `node:dgram`(DNS 스텁, P1). Designer 모듈은 **esbuild로 번들**한다(`file:../protocol` 심볼릭 링크는 docker build context에 들어가지 않기 때문). |
| 이미지 | `aircode/air-proxy:<semver>` (node:22-alpine 기반, non-root, read-only rootfs, `/tmp` tmpfs). `npm run build:proxy`로 로컬 빌드 |
| 재시작 | `restart: on-failure:5` (FR-1.8b). 재기동하면 새 `epoch`로 heartbeat 카운터를 다시 시작한다 |
| 입력 환경변수 | `AIRSIM_RUN_ID`, `AIRSIM_SERVICE_ID`, `AIRSIM_TOKEN`, `AIRSIM_INGEST_URL`, `AIRSIM_SUBNETS`(ctl/sim/svc 서브넷, 인터페이스 식별용) |
| 업스트림 | Target은 alias `target`으로 접근한다. 연결 풀(keep-alive)을 쓰고, 업스트림 타임아웃은 기본 30초(`proxy.upstreamTimeout`)다. 타임아웃이면 `504` + `upstream-timeout`, 연결이 거부되면 `502` + `upstream-refused`. |
| Egress | Plan의 `egress.destinations` 정적 Sim IP로 연결한다(DNS 미사용, §4.3 규칙 4). HTTP에는 `x-air-trace-id`를 주입하고, 판정 없이 `passthrough` 이벤트를 기록한다. |
| 프로브 | Target health(`healthcheck.http/tcp`)와 메타데이터 엔드포인트를 Service 네트워크에서 직접 호출하고, heartbeat와 `probe/meta`로 보고한다. |
| 장애 정책 | Plan을 받기 전에는 ready가 아니다(리스너 미개방). Ingest 장애 시에는 버퍼링하며 트래픽 처리를 계속한다. Target이 다운되면 bypass 요청은 `502`, simulate 요청은 정상 합성한다. Control channel이 끊기면 Plan을 폴링한다(FR-5.5). |
| 성능 | §9 참조 |

---

## 9. 비기능 요구사항

| 분류 | 요구사항 |
| --- | --- |
| 성능 — 프록시 | 단일 홉(ingress) bypass 추가 지연 p95 ≤ 3 ms, p99 ≤ 10 ms (1 KiB 본문, 1,000 req/s, 개발 노트북 기준, 응답 검증은 비동기라 제외). 서비스 간 호출(egress + ingress 2홉) 합산 p95 ≤ 6 ms. 메모리 ≤ 150 MiB/프록시(버퍼 제외), CPU ≤ 0.5 core @1,000 req/s |
| 성능 — Ingest | 지속 5,000 events/s, 버스트 20,000 events/s(10초) 수용. 필터 기반 이벤트 목록 조회는 Run당 1천만 건에서 p95 ≤ 500 ms (본문 텍스트 검색 제외, FR-8.4 제한 적용) |
| 성능 — 기동 | 프록시 ready ≤ 3초. 서비스 10개 Run의 플랫폼 오버헤드(앱 자체 기동 시간 제외) ≤ 30초 |
| 규모 | 사용자 50명, 서버 전체 동시 Run 10개(사용자당 2), Run당 서비스 30개(컨테이너 60개), 프록시당 WS 동시 연결 1,000 |
| 서버 사양 가이드 | 16 vCPU / 64 GiB RAM / 1 TB SSD 기준: memory reservation(Target 256 MiB + 프록시 128 MiB)으로 서비스 10개짜리 Run 10개 ≈ 38 GiB 예약. 실제 사용량은 모듈에 따라 다르므로 운영하며 limit·reservation을 조정한다. 이미지 저장소 200 GiB, MongoDB 이벤트 저장소 300 GiB |
| 성능 — 이미지 push | 1 GiB 이미지: 서버 적재(load) ≤ 30초(전송 시간 제외). 이미 있는 이미지 재push는 전송 없이 ≤ 3초 |
| 성능 — 내보내기·저장 | 내보내기는 10만 건을 30초 이내에 스트리밍한다. 서버 디스크 가이드에 아카이브 500 GiB와 GridFS 본문 저장소를 더한다(전체 본문·TCP 캡처를 켠 서비스 수에 비례) |
| 성능 — GUI 동시 사용 | 동시 접속 30명, 각자 live tail을 열어도 FR-8.20 지연 목표 유지 |
| 신뢰성 | 정상 운영 시 이벤트 유실률 < 0.1%. Protocol Server 재시작 중에도 트래픽 처리 무중단, 재시작 후 Reconcile ≤ 10초. 지표 카운트는 heartbeat 유실과 무관하게 정확(FR-7.6). Run 종료 후 고아 컨테이너/네트워크 0개 |
| 결정성 | 동일 설정·이미지·요청 → 동일 판정, 동일 합성 응답 (`{{uuid}}`/`{{now}}`/`{{seq}}` 제외) |
| 호환성 | **팀 서버: Linux**(Ubuntu 22.04+ 등, Docker Engine 24+, `gw-priority`는 28+에서 사용). 로컬 모드: macOS(Docker Desktop 4.30+)와 Linux. CLI: macOS·Linux·Windows(WSL2) + 로컬 docker(이미지 push용). Node.js 22+. MongoDB 7+ (`mongodb` 컨테이너, standalone) |
| 관측성 | Protocol Server 구조화 로그(JSON, pino), `/api/sim/health`, 프록시 버전·epoch·Plan revision을 GUI에 노출 |
| 사용성 | GUI 한국어 기본/영어. 1920×1080에서 대시보드 스크롤 없이 서비스 카드 12개 표시 |
| 유지보수 | Designer 모듈은 복사하지 않고 import/번들한다. diff 규칙은 Designer 테스트와 본 프로젝트의 Plan golden 테스트 양쪽에서 검증한다 |

---

## 10. 보안

1. **docker socket**은 Protocol Server만 접근한다. 프록시·Target에는 마운트하지 않는다.
2. **인증·권한**: 팀 서버는 Google OAuth(허용 도메인) + 역할 기반 권한(FR-11.1~11.4)이다. Protocol Server는 `127.0.0.1`에만 바인딩하고, TLS 리버스 프록시를 통해서만 공개한다. 인증 없는 모드는 loopback에서만 허용한다(FR-11.16). API 토큰은 해시로만 저장하고, 세션 쿠키는 httpOnly·Secure, 상태 변경 요청은 Origin을 검사한다.
3. Ingest는 프록시별 토큰 인증, 토큰 범위 검증, 소스 IP 허용 목록(Linux), 크기·속도 제한을 적용한다. Ingest 리스너에는 관리 API 라우트를 마운트하지 않는다.
4. Designer DB는 읽기 전용 사용자로 접근하는 것을 권장한다(`DESIGNER_MONGODB_URI`를 따로 설정할 수 있음). `settings` 컬렉션(GitHub 토큰)은 읽지 않는다.
5. 민감 헤더·JSON 경로 마스킹은 프록시에서 전송 전에 한다(FR-7.3). 기본 규칙을 끄려면 `capture.redactDefaults: false`를 명시해야 한다. 내보내기·아카이브·전체 본문도 마스킹된 값만 담는다. TCP 원본 캡처(FR-7.13)는 구조를 모르므로 마스킹할 수 없다. 그래서 켤 때 경고하고, 해석기(FR-7.14)가 있으면 해석된 필드에 마스킹을 적용한다.
6. 컨테이너 하드닝: 프록시는 non-root, `no-new-privileges`, read-only rootfs, `cap_drop: ALL`이다(1024 미만 포트를 쓸 때만 `NET_BIND_SERVICE` 추가). Target의 `privileged`, `pid: host`, docker socket 바인드는 기본 금지이며, `run.allowUnsafe: true`를 명시할 때만 허용하고 경고한다. `host` 네트워크는 프록시 강제와 양립할 수 없어 항상 금지한다.
7. 호스트 bind volume은 admin만, 허용 루트 디렉터리(`SIM_ALLOWED_BIND_ROOTS`) 안에서 read-only로 허용한다. member는 `files` 주입만 쓴다(FR-11.12).
8. **업로드된 이미지는 신뢰하지 않는다.** 팀원이 올린 임의 코드가 공유 서버에서 실행되기 때문이다. 대응: Target은 internal 네트워크에 격리되어 인터넷·호스트·다른 Run에 접근할 수 없다(§4.3). `privileged`·`pid: host`·docker socket·호스트 bind는 member에게 금지된다. 컨테이너마다 cpu/memory 상한과 `pidsLimit`(기본 1024, 상향은 admin)을 걸고, 감사 로그를 남긴다. 이미지 push는 tar 안의 태그를 무시하고 권한 확인을 거친 태그만 붙이므로(FR-11.5 ④), 다른 사람의 이미지나 플랫폼 내부 이미지를 덮어쓸 수 없다.
9. **expose 포트**는 인증 없이 열리므로, 서버 방화벽으로 `SIM_EXPOSE_PORT_RANGE`를 팀 네트워크(사내망/VPN)에만 허용한다. Ingest 포트(4310)는 외부에서 막는다. 설치 가이드와 `run.sh doctor`가 이를 점검한다.
10. 비밀값(`env`의 시크릿 키)은 다른 팀원에게 가려 보이고 암호화해 저장한다(FR-11.13, P1). 그 전까지는 시크릿을 Run 설정에 넣지 말라고 GUI에서 경고한다.

---

## 11. 저장소 구조와 기술 스택

```
air-simulator/
  package.json                  # npm workspaces
  packages/
    shared/                     # 설정 스키마(zod), 타입, op key, semver range, event schema
    protocol-server/
      server/
        index.js                # :4300 (GUI/관리) + :4310 (ingest/control)
        catalog/                # Designer DB 읽기 (protocol-designer import)
        compiler/               # Plan Compiler (diff 귀속 → 분류 → serverImpact → decision)
        runs/                   # Run Controller (dockerode), reconcile, audit, stats, logs, prune
        metadata/               # 라벨/env/엔드포인트 해석, compat 규칙
        ingest/                 # events, heartbeat(delta), control channel, plans (토큰 인증)
        query/                  # events, search, traces, metrics, coverage
        layout/                 # 동적 레이아웃 생성
        stream/                 # SSE hub
        auth/                   # Google OIDC, 세션, API 토큰, 권한 미들웨어, forward-auth
        images/                 # push 수신(load), 태그·이력, GC, 저장소 한도
        baselines/              # baseline 저장·revision·diff
        quota/                  # 사용자 한도, 수용 검사, TTL/유휴 종료 스케줄러
        audit/                  # 감사 로그
      client/                   # React 19 + Vite, i18n(ko/en)
    proxy/
      src/                      # 리스너(http/ws/tcp/dns), 매처, 합성기, 변환기, 검증기, 캡처, 전송기, control
      build.mjs                 # esbuild 번들
      Dockerfile
    cli/                        # airsim (login, image push: docker save 스트림, 변수 치환, 파일 인라인, SSE 진행 표시)
  examples/
    golden-store/               # sim.yaml, meta-mismatch.yaml, 픽스처 이미지 Dockerfile(store-api, fleet-gw, store-web)
  docs/PRD.md
  run.sh                        # Designer와 같은 start/stop/status/logs 스크립트
```

| 영역 | 선택 | 근거 |
| --- | --- | --- |
| 런타임 | Node.js 22, ESM | Designer와 동일, 모듈 재사용 |
| HTTP | Express 5 (관리 API), `node:http` (프록시 핫패스) | 프록시 오버헤드 최소화 |
| WS | `ws` | |
| Docker | `dockerode` | Engine API: 라벨, 네트워크, 정적 IP, stats, logs |
| DB | `mongodb` 드라이버 7, time-series 컬렉션 | 기존 `mongodb` docker 컨테이너 사용 |
| 검증 | `zod`(설정), Ajv(payload — Designer `toJsonSchema` 변환 후) | Designer `validator.js`는 설계 검증기라 런타임 검증에 쓰지 않음 |
| semver | Designer `parseSemver`/`compareSemver` + npm `semver`(range 전용) | |
| GUI | React 19, Vite, `uPlot`(시계열), `@xyflow/react` + dagre(토폴로지), `@tanstack/react-virtual`(가상 스크롤) | 대량 실시간 데이터 |
| 인증 | `openid-client`(Google OIDC + PKCE), `jose`(세션 JWT) | 표준 OIDC, docker-manager와 같은 방식 |
| 테스트 | `node:test`, 임시 DB(테스트 후 drop), 가짜 OIDC 제공자 | Designer와 같은 패턴 |

### 11.1 `~/aircode/protocol` 쪽에 필요한 변경 (최소)

1. `package.json`에 `exports`를 추가한다: `./versioning`(diffProtocols, modelUsage, compareSemver, parseSemver), `./store`(createStore), `./model`, `./wire`(shared/wire.js), `./schema`(generators/schema.js — toJsonSchema, walkSchema, typeLabel), `./openapi`(normalizePath).
2. `versioning.js`에 `operationModelRefs(type, spec)` 헬퍼를 추가해 export한다. operation(routeKey)별 참조 모델 집합을 입력/출력으로 나눠 돌려주며, `modelUsage`와 같은 순회를 쓴다. Plan Compiler와 diff가 같은 규칙을 공유하게 하기 위함이다.
3. Designer 쪽에 `diffProtocols` 출력 형식(`location` 문자열, `code`) 회귀 테스트를 추가한다. 이 형식은 Plan Compiler의 귀속 규칙이 의존하는 계약이다.
4. 위 변경은 하위 호환이어야 하며, Designer 기존 `npm test`가 모두 통과해야 한다.
5. 의존 방식: air-simulator `package.json`에 `"protocol-designer": "file:../protocol"`을 두고, 프록시 이미지는 esbuild로 번들한다.

---

## 12. 마일스톤

| 단계 | 범위 | 완료 조건 |
| --- | --- | --- |
| **M0 — 기반** (1주) | 모노레포, shared 설정 스키마(§6.1.2 전체), Designer `exports`·헬퍼·회귀 테스트, Protocol Server 골격(:4300/:4310), 카탈로그 API, `air_simulator` DB 스키마·인덱스, **Plan Compiler**(REST/JSON-RPC/WS 공통 귀속·분류·serverImpact·server-ahead)와 golden 테스트, CLI `validate`/`plan`(변수 치환·파일 인라인 포함) | `airsim plan`이 Golden 설정으로 부록 A 판정표를 출력한다. 샘플 3종 golden 테스트(any/impact 모드)와 AC-25(server-ahead)가 통과한다 |
| **M1 — REST MVP** (2~3주) | 메타데이터(라벨/env/OCI/override) + compat + **기능 단위 구현 선언**(featuresVersion, `--declare`), **baseline overlay CLI(로컬 `extends`, `--image`, `--virtual`, `--only`, `--declare`)**, **가상 서비스(REST)**, **Driver + REST 적합성 테스트·리포트**(auth·fixtures), 모든 ingress 요청 T 검증(호출자 집계), Run Controller(네트워크·정적 IP·프록시 강제·감사·health·dependsOn·역순 teardown·reconcile·prune·restart), air-proxy(REST ingress 판정·매칭 우선순위, egress 중계, HTTP/TCP passthrough, base path 재작성, 요청 에코, stub, reject, 요청/응답 검증 log, Control channel, Plan 폴링, 링 버퍼), 이벤트 전송, heartbeat 누적 지표, 조회 API, **내보내기(NDJSON/HAR)**, **SSE**, CLI(`up/down/status/logs --follow/prune/restart/conform`), GUI(Run 목록, 기본 대시보드, 로그 탐색기 live tail, 이벤트 상세, 서비스 상세의 보낸 요청 탭, 적합성 리포트) — 로컬 모드 | AC-1(REST), 2~7, 9, 10, 14, 16~22, 24, 26, 27, 29~31, 33, 47, 48 통과 |
| **M1.5 — 팀 서버** (1~2주) | Google OAuth 로그인·역할·개인 토큰·권한 규칙, 로컬 모드 정리, **이미지 push**(플랫폼 확인, config digest 중복 확인, 안전한 적재)·관리·repository 소유·태그 규칙·adopt, **서버 baseline**(revision·인라인 저장·변수·이미지 고정/drift·maintainers), image ID 고정 restart, 사용자 개수 한도, TTL/유휴 종료·남긴 리소스 정리, expose 자동 포트, `files` 주입, 감사 로그 기록, GUI(로그인/내 정보, 이미지, baseline, 관리-사용자·한도), 리버스 프록시·방화벽 설치 가이드(`run.sh doctor`) | AC-35~46 통과 + **팀 서버로 전환(§7.0 오른쪽 열, `AUTH_MODE=google`)해 팀원 2명 이상이 로그인·push·Run을 수행**. 이 시점부터 팀이 REST 모듈로 실제 사용을 시작한다 |
| **M2 — 전 프로토콜 + 동적 GUI** (2~3주) | JSON-RPC(배치), WebSocket(연결 처리, 메시지 판정, forward/synthesize 변환, 트리거, 합성 채널), 가상 서비스(JSON-RPC/WS), 메타데이터 엔드포인트 검증 + 재컴파일 반영, 동적 레이아웃(그룹/정렬/위젯/크기/토폴로지/compact), 서비스 상세·커버리지 표 | AC-1(전체), 8, 11, 12, 13, 15, 23, 28 통과. 서비스 수를 3→20으로 바꿔도 GUI 코드 변경 없음 |
| **M3 — 팀 확장** (2~3주) | P1 전체: **버전 준비도 뷰**, **실행 중 이미지 교체(swap)**, JSON-RPC/WS 적합성, 서비스 토큰, 이미지 GC·저장소 한도, 수용 검사, baseline diff·관리 자원/감사 화면, **Run 아카이브·전체 본문 보존·TCP 내용 캡처**, **시나리오 테스트**, **CI assert**, **프로토콜 분할 소유(scope)**, **stateful 시뮬레이션**, 호환성 레지스트리 DB + GUI, adapt, 조건부 stub, 지연·오류 주입, enforce, 디스크 스풀, DNS 스텁, Designer 새 버전 감지, Trace·Plan/격차 뷰, WS 주입, 컨테이너 로그, Export, 사용자 레이아웃 저장, Last-Event-ID, 레지스트리 pull, 비밀값 가리기, forward-auth | AC-P1-1~18 통과 |
| **M4 — 후속** (3~4주) | P2 항목: TLS·h2c(FR-4.7), 외부 egress(FR-4.8), replicas(FR-1.13), 부하 모드(FR-10.4), Replay(FR-8.10), MCP(§7.3), TCP 프로토콜 해석기(FR-7.14), Slack 알림(FR-11.15). 단계: M4-A 관측·운영 → M4-B 트래픽 → M4-C 네트워크(스파이크 먼저) | AC-P2-1~12 통과 (§13.3) |

---

## 13. 수용 기준과 테스트 계획

### 13.1 수용 기준 — P0

| ID | 조건 | 검증 |
| --- | --- | --- |
| AC-1 | **M1**: REST 부분 설정 `examples/golden-store/sim-rest.yaml`(store-api, store-db, store-web)로 `airsim up`을 하면 Target과 각 프록시가 기동되고 Run이 `running`이 된다. **M2**: 전체 Golden 설정(§6.1.1 — fleet-gw, 가상 서비스 ledger 포함)으로도 같다 | E2E |
| AC-2 | store-api Target은 `airsim_<run>_svc_store-api` 네트워크 하나에만 연결되고 공개 포트가 없다. store-web 컨테이너에서 store-api Target IP로 직접 접근할 수 없다 | E2E (`docker exec` + `docker inspect`) |
| AC-3 | `GET /v2/categories` → Target이 `/v1/categories`를 받고, 응답에 `x-air-decision: bypass`가 있다. 이벤트 2건(store-web egress passthrough, store-api ingress bypass)이 같은 traceId로 묶인다 | E2E (픽스처가 받은 경로를 기록) |
| AC-4 | `POST /v2/orders/{id}/payments` → Target 호출 없음, `201` + T Payment 스키마를 만족하는 본문(stub 병합 `status: succeeded`, `orderId` 에코, `id`는 orderId가 아님) | E2E |
| AC-5 | `GET /v2/products/{id}` 이벤트의 판정 원인에 `Models › Product.price (type: number → Money)`가 있다 | 단위 + E2E |
| AC-6 | `DELETE /v2/products/{id}` → `410`, Target 호출 없음 (405가 아님) | E2E |
| AC-7 | 메타데이터 라벨/env/OCI가 없고 override도 없는 이미지 → Prepare 실패, `metadata-missing`, CLI 종료 코드 3 | 통합 |
| AC-8 | `meta-mismatch.yaml`: 라벨 1.1.0 / 엔드포인트 2.0.0 → 경고 + Plan revision 2가 Control channel로 반영되고, 이후 새 요청은 전부 bypass | 통합 (M2) |
| AC-9 | Protocol Server를 60초 중지했다가 재시작해도 트래픽은 정상 처리된다. 링 버퍼 용량 이내의 이벤트는 유실·중복 없이 적재되고, 중지 구간의 지표 카운트 합계가 실제 요청 수와 일치한다 | E2E (장애 주입) |
| AC-10 | `airsim down` 후 `io.aircode.sim.run=<id>` 라벨이 붙은 docker 객체가 0개다. 실패한 Run도 `cleanupOnFailure` 기본값으로 정리되고, 상태는 `failed` + `cleanup: done`이다 | E2E |
| AC-11 | JSON-RPC 배치 `[bypass, simulate, notification(simulate)]` → Target은 원소 1개짜리 배치를 받고, 클라이언트는 응답 2개를 원래 순서로 받는다 | 통합 (M2) |
| AC-12 | fleet-gw(S 1.0.0) + T 2.0.0: `locationUpdate`(필수 필드 `headingDeg` 추가, `GeoPoint.accuracyM` number→integer)는 S 형태로 변환되어 Target에 전달되고, `transform`에 `removed`/`coerced`가 기록된다. `etaUpdated`가 5초 간격으로 클라이언트에 도착한다. `/notifications`는 프록시 합성 채널로 동작하며 `noticePublished`가 연결 시 도착한다 | 통합 (M2) |
| AC-13 | GUI 대시보드가 설정의 그룹 수·서비스 수·프로토콜 타입대로 섹션/카드/위젯을 만든다(Golden: `commerce`, `Fleet Dispatch Realtime API`, `Wallet Ledger RPC`, `infra`, `clients` 5개 그룹 — FR-8.11 규칙). `restart: on-failure`인 Target을 kill하면 카드 상태가 2초 이내에 restarting → healthy로 바뀐다 | GUI (M2) |
| AC-14 | 로그 탐색기에서 traceId로 필터하면 egress + ingress 2건이 나오고, 상세 드로어에서 Authorization 헤더가 마스킹되어 있다 | GUI (Claude in Chrome) |
| AC-15 | 단일 홉 bypass 오버헤드 p95 ≤ 3 ms @1,000 req/s | 벤치마크 (M2, autocannon, 프록시 유/무 비교) |
| AC-16 | 개발자 PC에서 GUI에 표시된 store-web expose URL로 `curl`을 하면 프록시 ingress를 거쳐 응답하고, HTTP passthrough 이벤트(`peer.from = host`, 본문 포함)가 기록된다 (macOS·Linux 모두) | E2E |
| AC-17 | store-api → store-db(mongo) 연결이 2홉 L4 passthrough로 동작하고, `kind: tcp` 이벤트가 `open` → `closed`로 갱신되며 바이트 수가 기록된다 | E2E |
| AC-18 | 응답에서 S 스키마 필수 필드를 빼는 픽스처 모드 → bypass 이벤트에 `validation(against: supported)` 위반이 기록되고 heartbeat `violations` 카운터가 증가한다 | 통합 |
| AC-19 | 실행 중 Target에 sim 네트워크를 수동으로 connect → 30초 이내에 감사가 `violation`을 감지하고, 해당 서비스는 중지, Run은 `degraded`가 된다 | E2E |
| AC-20 | 메타데이터가 S=`1.0.5`를 선언하면(미릴리스) floor `1.0.0`을 쓰고 Plan 경고 `floor-version`을 남긴다. `0.9.0`이면 Prepare 실패 | 단위 + 통합 |
| AC-21 | `PATCH /v2/categories` → `405` + `Allow`. `GET /v1/categories`(legacy) → bypass + `legacyPath: true`. `OPTIONS /v2/products` → `204` + `Allow`(bypass operation이 없는 경로) | 통합 |
| AC-22 | 링 버퍼를 넘기는 장애(용량을 작게 설정) → `dropped` 누적 카운터가 heartbeat로 보고되어 GUI KPI에 표시되고, 트래픽 처리는 계속된다 | 통합 |
| AC-23 | 서비스 17개 설정 → 대시보드가 compact 모드로 렌더링되고, 1920×1080에서 가로 스크롤이 없다 | GUI (M2) |
| AC-24 | 종료 코드: Target이 기동 직후 exit(failFast) → 4, Protocol Server 미기동 상태에서 `airsim up` → 5 | 통합 |
| AC-25 | S=2.0.0, T=1.1.0(server-ahead): T에만 있는 `DELETE /products/{id}`는 simulate, 변경 없는 `GET /categories`는 bypass + 역방향 경로 재작성(`/v1` → `/v2`), Plan에 `server-ahead-major` 경고 | 단위 |
| AC-26 | 같은 포트에서 HTTP 목적지가 둘인 egress(B:8080, C:8080)는 Host 헤더로 구분된다. 같은 포트의 TCP 목적지가 둘이면 설정 검증 오류가 난다 | 통합 |
| AC-27 | `compatFile: ./compat.yaml`(상대 경로)과 `${STORE_TAG:-3.4.1}` 치환을 쓴 설정을 다른 디렉터리에서 `airsim up`해도 정상 해석된다. 같은 설정을 GUI로 업로드하면 상대 경로 검증 오류가 난다 | 통합 |
| AC-28 | Golden 설정의 미착수 모듈 `ledger`(`virtual: true`, Wallet Ledger RPC) → Target 없이 프록시만 기동되고, Wallet Ledger RPC 2.0.0의 모든 method가 simulate되며, 대시보드에 virtual 배지가 표시된다 | E2E (M2) |
| AC-29 | `store-api:3.6.0-dev.2`(라벨: 1.1.0 + `featuresVersion: 2.0.0` + `extraFeatures: ["POST /orders/*/payments", "GET /orders/*/payments"]`) → 두 operation은 bypass(`decidedBy: declared`)로 Target에 T 형태 그대로, S base path(`/v1/orders/{orderId}/payments`)로 전달되고, 응답은 T 스키마로 검증된다. 나머지는 부록 A와 같다 | 통합 |
| AC-30 | 라벨이 `version: 2.0.0` + `pendingFeatures: ["POST /products/*/archive"]` → archive만 simulate(`declared`), 나머지 16개는 bypass(T 2.0.0의 operation은 17개). 매칭되지 않는 selector는 `selector-unmatched` 경고 | 단위 + 통합 |
| AC-31 | `airsim conform <run> --service store-api`(설정에 `conformance.auth`의 테스트 Bearer 토큰과 `productId` fixture가 있음) → Driver가 bypass operation 중 안전한 것(`GET /categories`, `GET /products/{productId}/reviews`)만 실행해 `passed`를 기록하고, `POST /products/{productId}/reviews`는 `skipped(unsafe-skipped)`다. `productId` fixture를 빼면 reviews는 `skipped(no-fixture)`, 응답 타입을 틀리게 주는 픽스처 모드는 `failed(schema-violation)`, 토큰을 빼면 `failed(auth)`다. `--include-unsafe`이면 POST reviews도 실행한다. 요청 이벤트는 `peer.from: driver`이고, 인증 헤더는 리포트·이벤트에서 마스킹된다 | E2E |
| AC-33 | `airsim up --baseline store-v2 --image store-api=aircode/store-api:3.6.0-dev.2 --only store-web,store-api` → store-web, store-api와 그 dependsOn(store-db)이 실제로 기동되고, Designer 프로토콜을 서빙하는 나머지(fleet-gw)는 virtual로 대체된다(ledger는 원래 virtual). Run `config.overlay`에 내역이 남는다. 존재하지 않는 serviceId를 `--only`에 주면 오류다. store-web이 `Idempotency-Key` 없이 `POST /v2/orders`를 보내면 `validation(against: target, where: request)` 위반이 store-web 서비스 상세의 '보낸 요청' 탭에 나타난다 | E2E |
| AC-35 | 허용 도메인 계정으로 로그인하면 `member`가 되고, 다른 도메인 계정은 거부된다. 인증 없는 API 호출은 `401`이다. `airsim login` 후 CLI 명령이 동작하고, 토큰을 폐기하면 `401`(종료 코드 6)이다 | 통합 (M1.5, 가짜 OIDC) |
| AC-36 | 개발자 PC(macOS)에서 `airsim image push aircode/store-api:3.6.0-dev.2` → 서버에 적재되고, 메타데이터 미리보기(serverName, releaseVersion, extraFeatures)가 출력된다. 같은 이미지를 다시 push하면 전송 없이 3초 이내에 끝난다. 이미 있는 정식 태그 `3.6.0`에 다른 내용을 push하면 거부된다 | E2E (M1.5) |
| AC-37 | 사용자 B는 사용자 A의 Run을 조회할 수 있지만 중지·swap·적합성 실행은 `403`이다. admin은 할 수 있다. 이 조작들이 감사 로그에 남는다 | 통합 (M1.5) |
| AC-38 | 사용자가 세 번째 동시 Run을 만들면 `429 quota-exceeded`(종료 코드 7)다. `cleanupOnFailure: false`로 남은 실패 Run도 한도에 포함되며, 24시간 뒤 자동 정리된다 | 통합 (M1.5) |
| AC-39 | `run.ttl: 20m`인 Run은 종료 15분 전에 경고가 표시되고, 연장하지 않으면 자동 종료된다(사유 `ttl-expired`). 연장하면 `expiresAt`이 늘어난다. 유휴 타임아웃도 같은 방식으로 동작한다 | 통합 (M1.5) |
| AC-40 | 같은 baseline으로 Run 두 개를 띄우면 store-web expose가 서로 다른 자동 포트를 받고, URL이 GUI와 `airsim status`에 표시된다. member가 고정 `hostPort`를 지정하면 검증 오류다 | E2E (M1.5) |
| AC-41 | member가 baseline `store-v2`를 만들어 rev 1, 2로 저장한다(`${STORE_TAG:-3.4.1}` 변수 포함). 설정 파일 없이 `airsim up --baseline store-v2 --set STORE_TAG=3.5.0 --image store-api=aircode/store-api:3.6.0-dev.2`가 동작하고, Run에 `store-v2@2`와 overlay가 기록된다. 저장 이후 baseline이 참조하는 태그가 다른 이미지로 바뀌면 `baseline-image-drift` 경고가 나고, `--pin`이면 기록된 ID로 실행된다. maintainer가 아닌 member가 저장하면 `403`이다 | E2E (M1.5) |
| AC-42 | member 설정에 호스트 bind `volumes`가 있으면 검증 오류다. `files: [{path: /app/config.json, from: ./config.json}]`는 CLI가 인라인하고, Target 기동 시 그 경로에 내용이 들어 있다 | 통합 (M1.5) |
| AC-43 | `AUTH_MODE=none` + `HOST=0.0.0.0`이면 Protocol Server가 기동을 거부한다. `HOST=127.0.0.1`이면 `local` admin으로 동작한다 | 단위 (M1.5) |
| AC-44 | `restart`는 Prepare 때 고정한 image ID로 다시 만든다: Run 실행 중 `3.6.0-dev.2` 태그를 새 이미지로 덮어써도 restart된 Target의 image ID는 바뀌지 않는다 | 통합 (M1.5) |
| AC-45 | arm64 이미지를 amd64 서버로 push하면 CLI가 플랫폼 불일치로 거부하고 buildx 안내를 출력한다. tar의 `RepoTags`에 `mongo:7`·`aircode/air-proxy`가 들어 있는 조작된 업로드는 그 태그를 바꾸지 못한다(요청 태그만 부착) | 통합 (M1.5) |
| AC-46 | 사용자 A가 처음 push한 `aircode/store-api`에 사용자 B가 push하면 `403`이다. A가 B를 공동 소유자로 추가하면 성공한다. 정식 태그 `3.6.0` 덮어쓰기는 소유자라도 거부된다 | 통합 (M1.5) |
| AC-47 | `airsim up … --declare store-api:+"POST /orders/*/payments"`로 이미지를 다시 빌드하지 않고 결제 operation을 bypass(`declared`, 출처 `cli`)로 바꿀 수 있다. `featuresVersion`이 1.1.0인 선언은 2.0.0에서 바뀐 operation에 대해 `declared-stale` 경고와 함께 simulate된다 | 통합 (M1) |
| AC-48 | 로그 탐색기에서 `service=store-api, decision=simulate` 필터로 내보내기 → NDJSON에는 해당 이벤트만 §6.4 스키마로 들어 있고, HAR 파일은 브라우저 개발자 도구(HAR import)에서 열리며 `_air.decision`이 보인다. Authorization 헤더는 마스킹된 값이다. `airsim export`도 같은 결과다 | 통합 (M1) |

### 13.2 수용 기준 — P1 (M3)

| ID | 조건 |
| --- | --- |
| AC-P1-1 | 버전 준비도: store-api 3.4.1 Run과 3.6.0-dev.2 Run + 적합성 테스트 후, Online Store API 2.0.0 매트릭스에서 결제 2개는 `verified`, 리뷰 2개·카테고리는 `unverified`(적합성 미실행 시), archive 등은 `simulated`로 보이고, 남은 operation 목록에 담당 모듈 `store-api`가 표시된다 |
| AC-P1-2 | 호환성 레지스트리에 규칙을 추가하면 설정에 compat가 없어도 S가 해석된다. 범위가 겹치면 경고가 난다 |
| AC-P1-3 | `changedPolicy: adapt` → `GET /v2/products/{id}`가 Target(1.1.0)에 전달되고, 응답이 T 형태(`price`가 Money)로 변환된다 |
| AC-P1-4 | DNS 스텁: Target에서 `curl https://example.com`을 하면 `kind: dns`, `egress-blocked` 이벤트가 생긴다 (스파이크 결과에 따라 범위 조정, §14.1) |
| AC-P1-5 | Designer에서 새 버전을 릴리스하면 10초 이내에 배지가 뜨고, 승인하면 revision이 증가한다 |
| AC-P1-6 | WS 주입: GUI에서 열린 연결로 `etaUpdated`를 보내면 클라이언트가 수신한다 |
| AC-P1-7 | Trace 뷰: trace를 전파하는 3홉 픽스처(A→B→C)가 waterfall 하나로 표시된다 |
| AC-P1-8 | 디스크 스풀: 10분 동안 Ingest가 중단돼도 스풀 용량 이내 이벤트가 유실되지 않는다 |
| AC-P1-9 | 시나리오 `주문 생성 → 결제 → 주문 조회`가 캡처 변수로 이어서 실행되고(stateful 시뮬레이션 사용), 단계별 결과가 리포트에 남는다 |
| AC-P1-10 | `airsim assert <run> --service store-api --max-simulate-ratio 0 --conformance pass`는 3.6.0에서 0, 3.4.1에서 0이 아닌 코드를 반환한다 |
| AC-P1-11 | Online Store API를 catalog(`tag:Catalog`, `tag:Reviews`)와 order(`tag:Orders`, `tag:Payments`, `tag:Customers`) 모듈이 scope로 나눠 서빙하면, 각 Plan에는 담당 operation만 들어가고 준비도 뷰의 담당 모듈이 scope대로 표시된다 |
| AC-P1-12 | (구 AC-32) 실행 중 `airsim swap <run> store-api --image aircode/store-api:3.6.0` → 검증이 끝난 뒤에만 기존 Target을 멈추고, 전환 중 bypass 요청은 `503 swapping`, 이후 Plan revision이 증가하며 전 operation이 bypass가 된다. 다른 서비스 컨테이너 ID와 열린 fleet-gw WS 연결은 유지되고, 존재하지 않는 이미지로 swap하면 아무것도 바뀌지 않는다. `swaps` 이력이 GUI 타임라인에 표시된다 |
| AC-P1-13 | (구 AC-34) JSON-RPC(Wallet Ledger RPC)와 WS(Fleet) 적합성: JSON-RPC는 `--include-unsafe --select ns:transfer`로 method별 결과 스키마를 검증하고, WS는 `conformance.auth.ws`로 `/connection › hello`(필수 `token`)를 보내 `welcome` reply를 검증한다 |
| AC-P1-14 | 이미지 GC: 14일 미사용·미참조 등록 이미지는 정리되고, baseline이 참조하는 이미지와 미등록 서버 이미지는 남는다. 저장소 한도를 넘으면 push가 거부된다. 로컬 모드에서는 GC가 동작하지 않는다 |
| AC-P1-15 | 수용 검사: reservation 합계가 `MemTotal × 80%`를 넘는 Run은 `429 capacity-exceeded`이고, 관리 화면에 예약·사용량이 표시된다 |
| AC-P1-16 | Run을 멈추면 아카이브 파일이 생기고, 보존 기간 만료로 DB에서 이벤트가 지워진 뒤에도 `airsim archive import`로 복원해 로그 탐색기에서 같은 이벤트·본문·지표를 볼 수 있다 |
| AC-P1-17 | `capture.fullBody: true`인 서비스의 5 MiB 응답은 이벤트에는 앞 64 KiB만, 상세 드로어의 "전체 본문 내려받기"로는 5 MiB 전체(sha256 일치)가 나오고, 내보내기·아카이브에도 포함된다 |
| AC-P1-18 | store-db에 `capture.payload: true`를 켜면 store-api → mongo 연결 이벤트에서 방향별 앞 64 KiB의 원본 바이트를 hex로 볼 수 있고, 설정 검증 시 마스킹 불가 경고가 난다 |

### 13.3 수용 기준 — P2 (M4)

> **확정 (2026-10-30)**: 아래 기준은 §12 M4 행의 P2 항목을 검증 가능한 조건으로 옮긴 것이다. 굵게 표시한 설계 선택은 §14.2 Q9~Q13에서 기본안으로 확정했다. 네트워크 계열(AC-P2-2~5)은 구현 전에 `spikes/`에서 macOS·Linux 동작을 먼저 확인한다(M1의 docker 네트워크 검증과 같은 방식).

| ID | 조건 | 검증 |
| --- | --- | --- |
| AC-P2-1 | **replicas** (FR-1.13): `store-api`에 `replicas: 3`을 주면 Target 컨테이너 3개가 같은 svc 네트워크에 붙고 프록시는 1개다. 요청 30건은 라운드로빈으로 replica마다 10건씩 가고, 이벤트에 `target.replica`(0~2)가 기록된다. replica 1개를 `POST /__crash`로 죽이면 이후 요청은 남은 2개로만 가고(실패 요청 0건), 서비스 상태는 `degraded` → 재시작 후 `healthy`가 된다. 수용 검사(AC-P1-15)는 reservation을 replica 수만큼 곱해 계산하고, `airsim down` 후 라벨 객체가 0개다 | E2E |
| AC-P2-2 | **h2c** (FR-4.7): expose된 store-api에 `curl --http2-prior-knowledge`로 `GET /v2/categories`를 보내면 HTTP/1.1과 같은 판정(`bypass`)·응답이고 이벤트에 `http.version: "2"`가 기록된다. 한 연결의 동시 스트림 10개가 각각 이벤트 1건씩 남는다. Target으로는 **기본 HTTP/1.1**로 전달하고, `serves[].http2: true`이면 h2c로 전달한다. h2c bypass 오버헤드가 AC-15 기준(p95 ≤ 3 ms @1,000 req/s)을 지킨다 | 통합 + 벤치마크 |
| AC-P2-3 | **TLS 종단** (FR-4.7): `run.tls.enabled: true`이면 Run마다 자체 CA를 발급해 Target에 주입하고(`/etc/airsim/ca.pem`, `NODE_EXTRA_CA_CERTS`·`SSL_CERT_FILE`), store-web이 인증서 검증을 끄지 않고 `https://store-api/v2/categories`를 호출해 성공한다. 프록시는 피어 이름(serviceId)용 인증서를 제시하고, 이벤트는 HTTP와 같은 판정에 `tls: {sni, version}`이 붙는다. CA를 신뢰하지 않는 클라이언트는 실패하고 `tls-handshake-failed` 이벤트가 남는다. CA 개인키는 DB·로그·내보내기에 나오지 않고 Run 종료 시 삭제된다 | E2E |
| AC-P2-4 | **외부 egress 허용** (FR-4.8): `egress.allow: ["ext-api.test"]`인 서비스에서 Target이 그 이름으로 HTTP·HTTPS 요청을 보내면, DNS 스텁이 프록시 Service IP를 돌려주고 프록시가 Control 네트워크로 중계해 응답이 돌아온다. HTTP는 `kind: http`, `peer.to: external:ext-api.test`, 판정 `passthrough`로 기록되고, HTTPS는 **SNI 기반 L4 중계**(복호화 없음)로 `kind: tcp`·`tls.sni`가 기록된다. 목록에 없는 이름은 지금처럼 NXDOMAIN + `egress-blocked`다. 테스트는 인터넷 없이 Control 네트워크에 붙인 가짜 외부 서버로 한다 | E2E |
| AC-P2-5 | egress 허용 보안: 허용 목록은 baseline 설정·Run 설정 검증 단계에서 와일드카드 `*` 단독·IP 리터럴·사설 대역 이름을 거부한다(admin 설정 `SIM_EGRESS_ALLOW_PRIVATE=true`일 때만 허용). 허용된 외부 호출이 있는 Run은 Run 상세에 "외부 egress 사용" 표시와 대상 목록이 보이고 감사 로그에 남는다 | 단위 + GUI |
| AC-P2-6 | **TCP 해석기 — MongoDB** (FR-7.14): store-db에 `capture: {payload: true, decoder: mongodb}`를 켜면 store-api의 `find`·`insert`가 `kind: tcp-message` 이벤트(`command: find`, `summary: "find products (1 doc)"` 형태, 응답 문서 포함)로 남고, 연결 이벤트(`connectionEventId`)에 묶여 GUI 연결 상세에서 순서대로 보인다. `capture.redact: ["password", "card.*"]` 필드는 해석된 문서에서 `****`로 가려진다 | E2E |
| AC-P2-7 | **TCP 해석기 — Redis·PostgreSQL**: `redis:7`에 `decoder: redis`면 `SET`/`GET` 명령과 응답이, `postgres:16`에 `decoder: postgres`면 쿼리 문자열·행 수(`rows: 3`)가 `tcp-message`로 남는다(테스트 픽스처 서비스는 Golden에 추가). 해석할 수 없는 바이트(예: TLS 연결, 잘못된 프레임)는 오류 없이 원본 바이트 캡처(AC-P1-18)로 되돌아가고 이벤트에 `decoder.status: fallback`이 기록된다 | E2E |
| AC-P2-8 | **이벤트 Replay** (FR-8.10): 로그 탐색기에서 HTTP ingress 이벤트를 골라 Replay하면, Control channel `replay {eventId}`로 같은 프록시가 저장된 요청(메서드·경로·헤더·본문)을 다시 보내고, 새 이벤트에 `replayOf: <원 eventId>`·`decidedBy`가 원래 판정 규칙대로 남는다. 마스킹된 헤더(Authorization 등)는 원래 값이 없으므로 **보내지 않고** 결과 화면에 "마스킹 헤더 제외"가 표시된다. Run 소유자·admin만 할 수 있고(다른 member 403), 종료된 Run·import한 아카이브 Run에서는 `409 run-not-running`이다. JSON-RPC 호출과 WS 메시지(서버 방향 = 주입, 클라이언트 방향 = Target으로 재전송)도 같은 규칙이다 | E2E |
| AC-P2-9 | **부하 모드** (FR-10.4): `airsim scenario run <run> examples/golden-store/scenarios/order-payment.yaml --load --concurrency 20 --duration 60s`는 Driver가 시나리오를 동시성 20으로 60초 반복하고, 리포트에 반복 수·단계별 p50/p95/p99·오류율·판정별 비율이 남는다. 실행 중 GUI에 초당 요청 수가 갱신된다. 동시성 상한(`SIM_LOAD_MAX_CONCURRENCY`, 기본 50)을 넘으면 `400`, 실행 중 `airsim scenario stop <run> <reportId>`(신규)나 Run 종료로 즉시 멈춘다. 부하 이벤트는 기본 **샘플링(1%)** 해 저장하고 지표는 전체를 센다 | E2E |
| AC-P2-10 | **MCP** (§7.3): `airsim mcp`(stdio)와 `/api/sim/mcp`(Streamable HTTP, 토큰 인증)가 도구 7개(`sim_list_runs`, `sim_get_run`, `sim_start_run`, `sim_stop_run`, `sim_query_events`, `sim_get_coverage`, `sim_preview_plan`)를 노출한다. MCP 클라이언트로 `sim_preview_plan` → `sim_start_run`(Golden sim-rest) → `sim_query_events`(trace 필터) → `sim_stop_run`이 이어서 동작한다. 권한은 토큰 주인과 같고(다른 사람 Run stop은 오류), 결과의 비밀값·마스킹 규칙은 REST API와 같다 | 통합 (MCP SDK 클라이언트) |
| AC-P2-11 | **Slack 알림** (FR-11.15): baseline `notify.slack.webhook`을 설정하면 그 baseline으로 만든 Run의 실패, 적합성 실패, baseline 변경, Designer 새 버전 감지가 각각 메시지 1건으로 간다(가짜 웹훅 서버로 검증). 같은 사건은 중복 전송하지 않고, 웹훅 실패는 3회 재시도 후 감사 로그에 남기며 Run 동작에는 영향이 없다. 웹훅 URL은 비밀값으로 저장되어 maintainer가 아니면 가려진다 | 통합 |
| AC-P2-12 | **회귀**: M0~M3 테스트(`npm test`, 전체 E2E)가 모두 통과하고, P2 기능을 하나도 켜지 않은 설정의 Plan·이벤트 모양은 M3와 같다 | 전체 |

**권장 진행 순서**: M4-A(관측·운영: AC-P2-6~8, 10, 11) → M4-B(트래픽: AC-P2-1, 9) → M4-C(네트워크: AC-P2-2~5, 스파이크 후). A는 기존 구조 위에서 동작하고, C는 프록시 리스너·DNS 스텁·인증서 관리를 바꾸므로 마지막에 둔다.

### 13.4 테스트 계층

- **단위**: Plan Compiler — 실제 샘플 3종 스냅샷을 픽스처로 고정한다(Online Store API 1.0.0/1.1.0/2.0.0, Wallet Ledger RPC 1.0.0/1.1.0/2.0.0, Fleet Dispatch 1.0.0/2.0.0). operation별 기대 분류·decision·serverImpact 표(golden file, any/impact 모드)와 비교한다. 경로 파라미터 rename, 채널 전개, direction 변경, server-ahead는 합성 픽스처로 다룬다. 이 밖에 매처(우선순위, 시스템 경로, HEAD/OPTIONS/405, legacy), 합성기(결정성, 에코 규칙, 첫 2xx, stub 병합), 변환기(FR-5-H 표 전체), 마스킹, semver floor/range(prerelease), heartbeat delta(epoch 리셋)를 테스트한다.
- **통합**: 프록시 단독(가짜 업스트림 + 가짜 ingest/control)과 Run Controller(실제 docker, 경량 픽스처 이미지)를 테스트한다. 픽스처 이미지는 `examples/golden-store/fixtures/*`에 있으며, 받은 요청을 기록하는 echo 서버에 라벨만 다르게 붙인 여러 태그다. 응답 변조 모드는 AC-18용이다.
- **E2E**: `airsim up` → 트래픽 생성기 → DB·API 검증 → `airsim down`. CI는 Linux docker, 로컬은 Docker Desktop(macOS)이며, AC-16은 양쪽에서 필수다.
- **인증**: 가짜 OIDC 제공자로 로그인·도메인 제한·세션 만료·토큰 폐기·권한 매트릭스(역할 × API)를 자동 테스트한다.
- **GUI**: Claude in Chrome으로 주요 흐름을 검증한다(Playwright는 요청 시에만, 1920×1080).

---

## 14. 리스크와 오픈 이슈

### 14.1 리스크

| 리스크 | 영향 | 대응 |
| --- | --- | --- |
| 모델 타입 변경 하나로 대부분 operation이 simulate가 되어 bypass가 거의 없음 | 실제 서버 검증 가치 저하 | `changeSensitivity: impact`, operation `overrides`, P1 `adapt`, 원인 → 영향 매트릭스 |
| Designer diff 출력 형식(`location`, `code`) 변경 | 귀속 규칙이 깨져 판정 오류 | Plan에 `designerVersion`·spec 해시 기록, golden 테스트, Designer 측 회귀 테스트(§11.1-3) |
| Docker Desktop(macOS)과 Linux의 네트워크 동작 차이 (host 접근, published port DNAT, 다중 네트워크 DNS) | 프록시 → Ingest 연결 실패, expose 실패 | **macOS Docker Desktop 29.8.2에서 검증 완료(2026-10-29, `spikes/docker-network/RESULTS.md`, 16/16 통과)**: 정적 IP 다중 네트워크, 격리, expose DNAT, `host.docker.internal`로 loopback Ingest 도달, 피어 DNS 자기 루프(정적 IP 필요) 확인. **Linux 팀 서버는 같은 스크립트로 전환 전에 재검증한다**(소스 IP 허용 목록, host-gateway, 방화벽) |
| Linux 호스트 방화벽(ufw/firewalld)이 docker bridge → host:4310을 차단 | 모든 프록시가 ready 되지 않음 | 프록시 `ingest-unreachable` 진단을 Run 오류로 노출, `run.sh doctor`로 방화벽 규칙 점검·안내 |
| Target의 커스텀 `dns`가 internal 네트워크에서 프록시로 전달되지 않을 가능성 | 외부 도메인 시도 관측 불가 | **macOS에서 동작 확인**(검증 C13). 스텁은 즉시 NXDOMAIN을 응답해야 한다(정상 응답이 없으면 클라이언트가 여러 번 재시도함). Linux는 팀 서버 재검증에 포함 |
| 하드코딩 IP를 쓰는 Target | 차단은 되지만 기록되지 않음 | 비목표로 명시, Target 로그(FR-7.8)로 연결 실패 확인 |
| 이벤트 대량 발생으로 MongoDB 부하 | GUI 지연 | 배치 insert(`ordered: false`), 목록 projection, TTL·상한(FR-7.10), 지표는 heartbeat 집계만 사용 |
| 전체 본문·TCP 캡처·아카이브로 저장소 급증 | 디스크 고갈 | 서비스 단위 옵트인, 연결·본문·Run별 상한, 아카이브 보존 기간·전체 상한, 관리 화면에 저장소 사용량 표시 |
| 시뮬레이션 응답의 비현실성(샘플 값) | 클라이언트 로직 오동작 | stub(deep-merge), 요청 에코, P2 stateful, Designer example을 채우도록 가이드 |
| WS `forward` 변환이 S 서버에 의미적으로 틀린 값을 보냄(샘플로 채운 필드, enum 대체) | 서버 상태 왜곡 | `transform` 기록을 GUI에 강조, `strictTransform`, `enumMap`, 정책을 `simulate`/`drop`으로 변경 가능 |
| 프록시 장애 시 Target 고립 | 해당 서비스 전체 불통 | `restart: on-failure:5`(FR-1.8b), 상태 표시. 우회 경로는 의도적으로 두지 않음 |
| 공유 서버 자원 경합(한 사람의 Run이 서버를 점유) | 다른 팀원 Run 실패·지연 | 사용자 한도, 컨테이너 자원 상한, 수용 검사, TTL·유휴 종료(FR-11.9, 11.10), admin 자원 현황 화면 |
| 팀원이 올린 이미지의 악성·오동작 코드 | 서버·다른 Run 영향 | §10-8 격리·권한 제한·자원 상한, 감사 로그 |
| 이미지 push 용량·시간 (대형 이미지, 원격 근무 회선) | 업로드 지연, 저장소 고갈 | 이미지 ID 사전 검사로 중복 전송 생략, 저장소 한도·GC, P1 레지스트리 pull(FR-11.7) — 레이어 단위 전송이 필요하면 레지스트리 방식 사용 |
| 단일 서버 장애 | 팀 전체 사용 중단 | MVP는 단일 서버를 수용(비목표: HA). MongoDB 일일 백업, 재시작 시 reconcile |
| Google OAuth 장애·도메인 정책 변경 | 로그인 불가 | 발급된 API 토큰은 계속 동작, admin 비상용 서비스 토큰 |

### 14.2 오픈 이슈

> **기본안 반영** 항목은 본문에 제안대로 반영되어 있다. 이견이 없으면 그대로 확정한다.

| # | 질문 | 상태 |
| --- | --- | --- |
| Q1 | Protocol Server를 Designer와 별도 프로세스로 둘지 병합할지 | ✅ **결정 (2026-10-29): 별도 프로세스** |
| Q2 | 호환성 레지스트리의 영구 저장 위치: Protocol Server DB vs Designer 프로토콜 메타데이터(`implementations` 필드) | ✅ **결정 (2026-10-30): 제안안 확정.** Protocol Server DB (Designer 스키마 변경 회피). P0는 설정 `compat:`라서 이 결정과 무관 |
| Q3 | `changed` 기본 정책: `simulate` vs `adapt` | ✅ **결정 (2026-10-30): 제안안 확정.** `simulate`(예측 가능). adapt 안정화(M3) 후 재검토 |
| Q4 | 이벤트 보존 기간·최대 저장량 기본값 | ✅ **결정 (2026-10-30): 제안안 확정.** 7일 / Run당 1천만 건 (FR-7.10, 환경변수로 변경 가능) |
| Q5 | `changeSensitivity`를 operation별로 다르게 둘 필요가 있는지 | ✅ **결정 (2026-10-30): 제안안 확정.** MVP는 서비스 단위 + `overrides`로 충분 |
| Q6 | **배포 형태**: ① 개발자별 로컬 실행 vs ② 팀 공유 서버 | ✅ **결정 (2026-10-29): 팀 공유 서버.** FR-11, §10, M1.5로 반영. 아래는 결정 전 검토 내용 — 결정 전 본문은 ①을 전제로 했다(127.0.0.1 바인딩, 인증 없음, "이미지는 로컬에 존재"). ②라면 다음이 P0로 추가되어야 한다: GUI/API 인증과 사용자 식별(Run 소유자), 원격 바인딩, 이미지 업로드 경로(`airsim image push` = `docker save` 스트림 → 서버 `docker load`, 또는 사내 registry에서 pull 허용), 사용자별 동시 Run 한도, 공유 baseline 관리 권한. 버전 준비도 뷰(FR-8.21)는 ②에서 가치가 가장 크다 |
| Q7 | 팀 서버에서 **Protocol Designer**(프로토콜 저작, GitHub 토큰 보관, loopback 전용)에 팀원이 어떻게 접근하는가 | ✅ **결정 (2026-10-29): 제안안 채택.** Designer도 같은 서버에서 실행하고, 리버스 프록시 forward-auth로 Protocol Server 세션(`/auth/verify`, FR-11.17)을 재사용해 보호한다. Designer 코드는 바꾸지 않는다. localhost 단계(Q8)에서는 Designer를 `http://localhost:4000`으로 직접 쓰고, 팀 도메인으로 옮길 때 forward-auth를 적용한다 |
| Q8 | 허용 이메일 도메인, 최초 admin, 팀 서버 주소(`PUBLIC_URL`) | ✅ **결정 (2026-10-29): 당분간 localhost.** 초기 설치 값은 §7.0 표를 따른다. 허용 도메인·최초 admin·팀 도메인은 팀 서버로 옮길 때 환경변수만 바꿔 지정한다(코드·설계 변경 없음) |
| Q9 | TLS 종단 방식(AC-P2-3): 프록시가 Run CA로 피어 인증서를 발급하고 Target에 CA를 주입 vs Target이 직접 TLS를 서빙하고 프록시는 L4 중계만 | ✅ **결정 (2026-10-30): 기본안 채택.** 프록시 종단 + CA 주입(판정·검증 유지). Target이 자기 인증서를 꼭 써야 하는 경우만 `serves[].tls: passthrough`로 L4 중계 |
| Q10 | 외부 egress의 HTTPS 처리(AC-P2-4): SNI 기반 L4 중계(내용 미기록) vs Run CA로 복호화(내용 기록, Target에 CA 필요) | ✅ **결정 (2026-10-30): 기본안 채택.** L4 중계. 복호화는 Q9 결정 후 옵트인 검토 |
| Q11 | 부하 모드 이벤트 저장(AC-P2-9): 전체 저장 vs 샘플링 | ✅ **결정 (2026-10-30): 기본안 채택.** 기본 1% 샘플링 + 오류·reject는 전부 저장, 지표는 heartbeat로 전체 집계 |
| Q12 | Replay에서 마스킹된 헤더 처리(AC-P2-8): 제외 vs 사용자가 값을 다시 입력 | ✅ **결정 (2026-10-30): 기본안 채택.** 제외하고 표시. 재입력은 GUI에서만 선택적으로 허용(값은 저장하지 않음) |
| Q13 | MCP 노출 위치(AC-P2-10): CLI stdio만 vs 서버 HTTP 엔드포인트도 | ✅ **결정 (2026-10-30): 기본안 채택.** 둘 다. HTTP는 개인/서비스 토큰 필수, 로컬 모드는 loopback만 |

---

## 부록 A. Golden scenario 판정표

> Online Store API S=`1.1.0` → T=`2.0.0`, 기본 정책(`changeSensitivity: any`), overrides 없음. 18개 operation. 최종 값은 Plan Compiler golden 테스트로 확정한다.

| Operation | 분류 | Decision | 대표 원인 |
| --- | --- | --- | --- |
| `GET /categories` | unchanged | bypass | — |
| `GET /products/{productId}/reviews` | unchanged | bypass | — |
| `POST /products/{productId}/reviews` | unchanged | bypass | — |
| `GET /products` | changed | simulate | query `page`/`pageSize` 삭제, `cursor`/`limit`/`includeArchived` 추가, `ProductList.nextCursor` 추가 |
| `POST /products` | changed | simulate | `ProductInput.price` number → Money, `ProductInput.currency` 삭제 |
| `GET /products/{productId}` | changed | simulate | `Models › Product.price` number → Money |
| `PUT /products/{productId}` | changed | simulate | `ProductInput`, `Product` 변경 |
| `POST /customers` | changed | simulate | `CustomerInput.firstName/lastName` 필수 추가, `name` 삭제 |
| `GET /customers/{customerId}` | changed | simulate | `Customer.name` → `firstName`/`lastName` |
| `PATCH /customers/{customerId}` | changed | simulate | `Customer`/`CustomerInput` 변경 |
| `GET /orders` | changed | simulate | 페이지네이션 변경, `status` enum 변경 |
| `POST /orders` | changed | simulate | 필수 헤더 `Idempotency-Key` 추가, request body `CreateOrderRequest → OrderCreate` |
| `GET /orders/{orderId}` | changed | simulate | `Order.total` number → Money, `Order.status` enum 변경 |
| `POST /orders/{orderId}/cancel` | changed | simulate | request body `CancelOrderRequest` 추가(필수) |
| `POST /products/{productId}/archive` | added | simulate | 2.0.0 신규 |
| `POST /orders/{orderId}/payments` | added | simulate | 2.0.0 신규 |
| `GET /orders/{orderId}/payments` | added | simulate | 2.0.0 신규 |
| `DELETE /products/{productId}` | removed | reject (410) | 2.0.0에서 삭제 |

## 부록 B. 프록시 요청 처리 흐름 (REST, Ingress)

```mermaid
flowchart TD
    R[요청 수신] --> P0[peer.from 식별: 소스 IP → serviceId / host]
    P0 --> T{x-air-trace-id?}
    T -- 없음 --> G[UUIDv7 생성] --> SY
    T -- 있음 --> SY{시스템 경로?}
    SY -- 예 --> PT[Target 전달, passthrough · system]
    SY -- 아니오 --> BP{base path 판별}
    BP -- 해당 없음 --> U
    BP -- T / legacy --> M{S∪T operation 매칭}
    M -- 성공 --> D{decision}
    M -- 경로만 일치 --> X5[405 합성 · reject]
    M -- 실패 --> U{unknownPolicy}
    U -- bypass --> B
    U -- reject --> X
    D -- bypass --> B[경로 재작성 T→S → Target 스트리밍 전달 → tee 후 S 스키마 비동기 검증]
    D -- simulate --> V[요청 T 스키마 검증 log] --> S[stub 병합 · 첫 2xx · sampleValue · 에코]
    D -- reject --> X[rejectResponse 합성 410]
    D -- adapt --> A[요청 S 변환 → Target → 응답 T 변환]
    PT & B & S & X & X5 & A --> L[응답 헤더 · 마스킹 · 이벤트 큐 · 누적 카운터] --> O[응답 반환]
```

## 부록 C. 변경 이력

| 버전 | 변경 |
| --- | --- |
| 0.1 | 초안 |
| 0.2 | 1차 독립 리뷰 34건 반영: serverImpact 도입, diff 귀속 규칙, L4 TCP passthrough, base path 일반화, 정적 IP 피어 연결, Control channel(macOS 대응), Plan 갱신 P0, compat 설정 파일, WS forward, path param rename, reject 응답, 매칭 우선순위, Ingest 바인딩, expose 네트워크 순서, egress passthrough, DNS 스텁, 프록시별 토큰, 배치 바이트 flush, 상태 기계 보완, 필드 통일, 본문 검색 제한, bypass 응답 검증 P0, 부록 A 정정, WS 트리거, server-ahead, Designer 재사용 주의, 메타데이터 제공 의무, P0 범위 축소 |
| 0.2.1 | Q1 결정: Protocol Server는 Designer와 별도 프로세스 |
| 0.3 | 2차 독립 리뷰 25건 반영: ① §6.1 예시 해석 불가 수정(Fleet을 protocols/compat에 추가, 트리거를 실제 메시지 `noticePublished`로, changed 메시지 트리거 금지 + 검증) ② 지표에 `peer` 차원 ③ heartbeat를 누적 카운터 + epoch delta로 변경(유실 내성), violations 카운터, statusClass 표 ④ 설정 필드 레퍼런스 표 + 병합 규칙 + 다중 프로토콜 `protocol` 지정 ⑤ 요청 에코 `id` 복사 규칙을 리소스 자체로 한정 ⑥ stub body는 샘플 위 deep-merge, `bodyRaw`, 컴파일 시 스키마 검증 ⑦ operation 자체 추가/삭제 판정을 `kind ∈ {added, removed}`로 한정 ⑧ serverImpact를 Designer code·위치 기준 결정표로 재작성(실제 샘플 검증 예 포함) ⑨ WS routeKey에 direction 포함 ⑩ server-ahead 전용 매핑표 ⑪ WS 연결 처리: Target 먼저 연결, subprotocol 반영, extension 연결별 협상 ⑫ 형태 변환(coercion) 규칙 FR-5-H ⑬ bypass 응답 검증은 tee + 비동기 ⑭ `failed` 종단 상태 + `cleanup` 필드, 누락 전이 추가 ⑮ CLI가 로컬 파일 참조 해석·인라인(FR-1.14) ⑯ HTTP passthrough 서비스 타입(`protocol: http`) ⑰ SSE·`--set`을 M1/P0로, AC-13을 restart on-failure 기반으로, Golden 설정에서 메타 엔드포인트 분리 ⑱ P0 수용 기준 추가(AC-18~27), P1 수용 기준(AC-P1-1~8) ⑲ OCI 라벨 폴백 조건 강화, passthrough는 S 해석 제외 ⑳ FR 소절 번호를 `FR-n-A` 형식으로 변경 ㉑ 버전·변경 이력 순서, Q6를 FR-5.4로 이동, Q3/Q4 기본안 반영, Golden 픽스처 라벨 명시, 무의미한 override 예시 제거 ㉒ REST 매칭: S∪T 매칭, HEAD/OPTIONS, base path 판별 규칙 ㉓ 오래 열린 교환의 open/closed 이벤트 ㉔ 405·unknown의 decision/classification, `x-air-decision: passthrough` ㉕ docker 이름 구분자 `_`, 예약어 `unknown`, `/orphans`·`/prune` API, 프록시 restart 정책, Linux 방화벽 리스크, 중지 순서(dependsOn 역순) |
| 0.4 | 제품 목적(프로토콜 우선 병렬 개발의 조기 연동 테스트) 적합성 검토 반영: §1.1b 목적·§3.2 워크플로-기능 매핑 추가, G6~G8. **부분 구현 모듈**: 기능 단위 구현 선언 `extraFeatures`/`pendingFeatures`(FR-2.9, P2→P0) + Feature selector + `decidedBy: declared`. **미착수 모듈**: 가상 서비스 P1→P0(FR-1.11). **내 모듈만 교체**: baseline `extends` + `--image`/`--virtual`/`--only`(FR-1.15), 실행 중 swap P1→P0(FR-1.12). **호출자 없는 서버 모듈 검증**: Driver + 적합성 테스트(FR-10.1, P0), 시나리오(FR-10.3, P1). **클라이언트 모듈 검증**: 모든 ingress 요청을 T로 검증하고 호출자 기준으로 집계(FR-6.8). **팀 진척**: 버전 준비도 뷰(FR-8.21), 적합성 리포트(FR-8.22), CI assert P2→P1, 프로토콜 분할 소유 scope(FR-4.11, P1), stateful 시뮬레이션 P2→P1. AC-28~34, AC-P1-1/9~11. 오픈 이슈 Q6(배포 형태) 추가 |
| 0.5 | Q6 결정: **팀 공유 서버**. §1.1b 배포 형태, G9, 용어(User/Role, Run 소유자, Image push), 워크플로에 push 단계 추가. **FR-11 신설**: Google OAuth(허용 도메인)·역할(admin/member)·개인/서비스 API 토큰·권한 규칙, 이미지 push(ID 사전 검사, docker save 스트림 → load, 메타데이터 미리보기)·관리·정식 태그 불변·GC·저장소 한도, P1 레지스트리 pull, 서버 baseline(revision·diff·maintainers), 사용자 한도·수용 검사, TTL·유휴 종료, expose 자동 포트, `files` 주입(member의 호스트 bind 금지), 비밀값 가리기(P1), 감사 로그, forward-auth(P1), 로컬 모드. 동시 Run P1→P0, 컨테이너 자원 기본값 P0. GUI: 로그인·이미지·baseline·관리 화면(FR-8.23~26), Run 목록 소유자/TTL. API: auth·me·images·baselines·admin. 데이터 모델 §6.9. 보안 §10-2·7~10. NFR: 사용자 50명·동시 Run 10·서버 사양·push 성능. 마일스톤 M1.5(팀 서버). AC-35~44. 리스크 5건, Q7(Designer 팀 접근)·Q8(설치 값) 추가 |
| 0.5.1 | Q7 결정(Designer는 forward-auth로 보호, localhost 단계에서는 직접 접근), Q8 결정(당분간 localhost) → §7.0 초기 설치 값 표 추가 |
| 0.6 | 3차 독립 리뷰 25건 반영: ① 적합성 테스트에 `conformance.auth`(쓰기 전용)·fixtures 확장(headers·WS payload)·timeout, 판정을 2xx 기준으로 강화(`inconclusive`, `skipped(no-fixture)`, `failed(auth)`), 리포트에 실행자·옵션·image ID·Plan revision ② 실데이터 정정: AC-30 16개, AC-31을 실제 bypass operation 기준으로, selector 예시 `POST /orders/*/payments`, FR-4.11 `tag:Customers` ③ 기능 선언에 `featuresVersion` 필수(`declared-stale`/`declared-ahead`), extra·pending 동시 금지, version 오버라이드 시 목록 폐기, 경로 계약(S base path, `declaredBasePath`), ②의 구 operation 처리 명시, `--declare` overlay ④ 이미지: 플랫폼 확인(arm64↔amd64, `docker save --platform`), config digest 중복 키, tar `RepoTags` 제거 후 적재, repository 소유·공동 소유자, `image adopt`, baseline 참조 태그 덮어쓰기 `--force`, 미등록 이미지 불간섭 ⑤ image ID 고정(restart), baseline 이미지 고정·drift 경고·`--pin` ⑥ 자원 limit/reservation 분리, 수용 검사 P1(프록시·Driver 포함, MemTotal 기준), 서버 사양 재계산 ⑦ 마일스톤: M1은 REST 부분 설정, AC-28→M2, compact 기준 16개 초과(AC-23 17개), M1.5 완료 조건에 팀 서버 전환·실사용 포함, localhost 단계는 1인 사용 명시 ⑧ `--only` 규칙 재정의(dependsOn 폐쇄, Designer 프로토콜만 virtual 대체, passthrough 제외, 명시 옵션 우선) ⑨ 서버 baseline은 인라인 저장·서버 측 `${VAR}` 치환·GUI 변수 폼, `extends` 필드 정정 ⑩ 서비스 토큰 P1·owner kind ⑪ GC·저장소 한도 P1, 로컬 모드 GC 비활성 ⑫ `allowUnsafe`·privileged 등 admin 전용 필드, `pidsLimit` ⑬ swap P1 + 검증 후 중지·`503 swapping`·롤백·`swapping` 상태 ⑭ 준비도: 담당 모듈 = baseline serviceId, `overridden` 상태, 최신 판정 규칙, image ID 근거 ⑮ scope 밖 요청 기본 reject ⑯ 이벤트 `decidedBy/declared`, 메타데이터 기능 필드, Driver IP 사전 확보·토큰, violations request/response 차원, bypass 요청 비동기 검증 ⑰ 서비스 상세 '보낸 요청' 탭 ⑱ 남긴 리소스 24시간 TTL·한도 포함 ⑲ files uid/gid/mode·내용 가림·재주입 ⑳ CLI/API 목록 정리(extend, restart, adopt, baseline PATCH/DELETE, `owner=` 필터), FR-11.16/17 순서 ㉑ P0 축소: 서비스 토큰·GC·수용 검사·baseline diff·관리 자원/감사 화면·swap·JSON-RPC/WS 적합성 → P1. AC-38·41·44 수정, AC-45~47·AC-P1-12~15 추가 |
| 0.7 | 통신 데이터 분석 보강: **내보내기 NDJSON/HAR P1→P0**(FR-7.9, 스트리밍, CLI `airsim export`, AC-48), **Run 아카이브**(FR-7.11, P1 — 종료 시 tar.zst, 90일 보존, 읽기 전용 복원), **전체 본문 보존**(FR-7.12, P1 — GridFS, `bodyRef`), **TCP 내용 캡처**(FR-7.13, P1 — 방향별 원본 바이트·hex 보기, 마스킹 불가 경고), **TCP 프로토콜 해석기**(FR-7.14, P2 — MongoDB·Redis·PostgreSQL). 이벤트 모델·필드 레퍼런스·API·GUI(FR-8.27 아카이브)·보안·NFR·마일스톤·리스크 갱신, AC-P1-16~18 |
| 0.7.1 | docker 네트워크 검증 결과 반영(macOS Docker Desktop 29.8.2, 16/16 통과, `spikes/docker-network/`): gw-priority 불필요, 호스트 요청 판별 = Control 게이트웨이 소스 IP, DNS 스텁 동작·즉시 NXDOMAIN 필요, Linux 재검증 항목 명시 |
| 0.8.1 | Q2~Q5 제안안 확정(2026-10-30), `SIM_IMAGE_GC_DAYS=0` 은 나이 조건 없음(FR-11.6b) |
| 0.8 | M4 인수 기준 확정(2026-10-30): §13.3 AC-P2-1~12 신설(replicas, h2c, TLS 종단, 외부 egress 허용·보안, TCP 해석기 MongoDB/Redis/PostgreSQL, Replay, 부하 모드, MCP, Slack 알림, 회귀), §12 M4 행에 범위·단계(M4-A/B/C)·완료 조건, §14.2 Q9~Q13 결정(기본안 채택), 테스트 계층을 §13.4로 이동 |

