# Inventory demo: 두 플랫폼 + Protocol Designer + AIR Simulator

두 Docker 플랫폼이 REST API 하나로 연결된 가장 작은 예제입니다.

| 구성 | 내용 |
| --- | --- |
| 프로토콜 | Protocol Designer의 `Inventory API` (REST). 1.0.0: `GET /items`, `GET /items/{itemId}` / 1.1.0: `POST /reservations` 추가 |
| `inventory-api` (서버, `demo/inventory-api:1.0.0`) | 1.0.0만 구현. 이미지 라벨 `io.aircode.sim.protocols`로 S=1.0.0을 알림 |
| `order-web` (클라이언트, `demo/order-web:1.0.0`) | 1.1.0 기준으로 작성된 주문 화면. 재고 조회와 예약(`POST /reservations`)을 호출 |

`sim.yaml`은 T(목표 버전)를 1.1.0으로 둡니다. 그래서 AIR Simulator는

- `GET /items`, `GET /items/{itemId}` → **bypass**: 실제 inventory-api로 전달
- `POST /reservations` → **simulate**: 서버가 아직 구현하지 않았으므로 프록시가 1.1.0 `Reservation` 스키마로 응답

합니다. 서버 팀이 예약 기능을 끝내기 전에도 클라이언트 팀은 1.1.0 기준으로 연동 테스트를 할 수 있습니다.

## 실행

```sh
# 1. Protocol Designer 실행 후 프로토콜 등록 (1.0.0, 1.1.0 릴리스)
(cd ~/aircode/protocol && ./run.sh start)
node examples/inventory-demo/designer/setup-protocol.mjs        # http://127.0.0.1:4000

# 2. 두 플랫폼 이미지 빌드
examples/inventory-demo/build.sh

# 3. AIR Simulator 실행, Plan 미리보기, Run 시작
./run.sh start                                                   # http://localhost:4300
node packages/cli/bin/airsim.js plan examples/inventory-demo/sim.yaml
node packages/cli/bin/airsim.js up examples/inventory-demo/sim.yaml
```

`airsim plan` 결과:

```
[inventory-api]
OPERATION            CLASSIFICATION  DECISION  DECIDED BY
GET /items           unchanged       bypass    classification
GET /items/{itemId}  unchanged       bypass    classification
POST /reservations   added           simulate  classification
```

## 확인

- GUI `http://localhost:4300` → Run → 노출 URL(order-web)을 열어 상품을 예약합니다. 화면에 재고 조회는 `x-air-decision: bypass`, 예약은 `simulate`로 표시됩니다.
- Run 대시보드: 토폴로지 `order-web → inventory-api`, 판정 비율(bypass/simulate).
- 트래픽 로그: 호출마다 order-web egress와 inventory-api ingress 두 이벤트가 같은 traceId로 기록되고, 예약 이벤트의 판정 탭에 `added → simulate`, 원인 `Endpoints › POST /reservations`가 보입니다.
- 실제 서버 로그(`docker logs airsim_<run>_inventory-api`)에는 `GET /api/items`만 남습니다.

서버가 예약을 구현해 1.1.0 라벨로 다시 빌드하면 `airsim swap <run> inventory-api --image demo/inventory-api:1.1.0`으로 실행 중에 바꿔 끼울 수 있고, 그때부터 예약도 bypass가 됩니다.

정리: `node packages/cli/bin/airsim.js down <runId>`
