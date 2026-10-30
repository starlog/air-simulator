# Market demo: 10개 플랫폼 + REST·JSON-RPC·WebSocket

음식 주문·배달 마켓플레이스입니다. 레이아웃과 판정을 서비스가 많은 구성에서 확인하기 위한 예제입니다.

```
portal → gateway → catalog → inventory
                 → orders  → inventory (배치), payment → ledger, dispatch → courier-gw, notify-gw
                 → dispatch, payment
portal ↔ notify-gw
```

| 플랫폼 | 프로토콜 | 구현 → 목표 | 1.1.0에서 추가된 것 | 판정 |
| --- | --- | --- | --- | --- |
| `portal` | 웹 (노출) | | | passthrough |
| `gateway` | Gateway API (REST) | 1.0.0 → 1.1.0 | `GET /recommendations` | simulate |
| `catalog` | Catalog API (REST) | 1.1.0 → 1.1.0 | 리뷰, 수요 예측 (구현 완료) | 격차 없음 |
| `orders` | Market Order API (REST) | 1.0.0 → 1.1.0 | `POST /orders/{orderId}/cancel` | simulate |
| `dispatch` | Dispatch API (REST) | 1.0.0 → 1.1.0 | `GET /dispatches/{dispatchId}/eta` | simulate |
| `payment` | Market Payment RPC (JSON-RPC) | 1.0.0 → 1.1.0 | `payment.refund` | simulate |
| `ledger` | Ledger RPC (JSON-RPC) | 1.1.0 → 1.1.0 | `ledger.balance` (구현 완료) | 격차 없음 |
| `inventory` | Inventory RPC (JSON-RPC) | 1.0.0 → 1.1.0 | `inventory.forecast` | simulate |
| `courier-gw` | Courier Realtime (WebSocket) | 1.0.0 → 1.1.0 | `etaUpdated` 푸시 | 프록시가 합성 |
| `notify-gw` | Notification Hub (WebSocket) | 1.0.0 → 1.1.0 | `promoPublished` 푸시 | 프록시가 합성 |

열 개 이미지는 `platform/server.js` 하나로 만들고 `SERVICE` 환경 변수로 역할을 고릅니다. 이미지 라벨이 각자 구현한 버전을 알립니다.

## 실행

```sh
# 1. Protocol Designer 실행 후 프로토콜 등록 (9개 프로토콜의 1.0.0, 1.1.0 릴리스)
(cd ~/aircode/protocol && ./run.sh start)
node examples/market-demo/designer/setup-protocols.mjs        # http://127.0.0.1:4000

# 2. 이미지 빌드
examples/market-demo/build.sh

# 3. AIR Simulator 실행, Plan 미리보기, Run 시작
./run.sh start                                                 # http://localhost:4300
node packages/cli/bin/airsim.js plan examples/market-demo/sim.yaml
node packages/cli/bin/airsim.js up --detach examples/market-demo/sim.yaml
```

`--detach` 없이 실행하면 CLI가 Run 이벤트를 계속 출력하며 터미널을 차지하고, Ctrl+C를 누르면 Run이 중지됩니다.

## 확인

- 노출 URL의 `portal` 화면은 5초마다 자동으로 호출을 보내며, 버튼으로 직접 보낼 수도 있습니다. `AUTO_TRAFFIC_MS`로 주기를 바꿉니다.
- 포털의 판정 칸은 portal → gateway 호출의 결과입니다. 안쪽 호출의 판정은 트래픽 로그에서 봅니다. 예를 들어 `주문 취소`는 포털에 `bypass`로 보이지만, 안쪽 `POST /orders/{orderId}/cancel`은 `simulate`입니다.
- 주문 하나의 트레이스는 gateway, catalog, inventory, orders, payment, ledger, dispatch의 7개 서비스를 지납니다. WebSocket 메시지(`assign`, `publish`)는 같은 트레이스에 묶이지 않습니다.
- `inventory`는 orders의 배치 호출을 요소별(`inventory.stock`, `inventory.reserve`)로 판정합니다.
- simulate로 판정된 호출은 실제 서버에 도달하지 않습니다. `docker logs airsim_<run>_payment`에 `payment.refund`가 없습니다.
- `catalog`의 리뷰와 `ledger.balance`는 구현되어 있지만 이 데모에는 호출하는 쪽이 없습니다.

정리: `node packages/cli/bin/airsim.js down <runId>`
