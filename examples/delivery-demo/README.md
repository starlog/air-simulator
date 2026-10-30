# Delivery demo: 4개 플랫폼 + REST / JSON-RPC / WebSocket

배달 플랫폼 예제입니다. 프로토콜 3개를 Protocol Designer에 정의하고, 4개 Docker 플랫폼을 AIR Simulator로 실행합니다.

| 플랫폼 | 프로토콜 | 구현(S) | 목표(T)에서 추가된 것 → 판정 |
| --- | --- | --- | --- |
| `order-api` | REST `Order API` | 1.0.0: 주문 생성·목록·조회 | 1.1.0 `POST /orders/{orderId}/cancel` → simulate |
| `payment-rpc` | JSON-RPC `Payment RPC` | 1.0.0: `payment.charge`, `payment.status` | 1.1.0 `payment.refund` → simulate |
| `tracker-gw` | WebSocket `Delivery Tracker` | 1.0.0: `watch` → `snapshot`, `statusChanged` | 1.1.0 `etaUpdated` → 프록시가 5초마다 합성 |
| `ops-console` | 웹 콘솔(노출) | 1.1.0 기준으로 작성한 클라이언트 | - |

호출 흐름:

```
호스트 → ops-console ─REST→ order-api ─JSON-RPC→ payment-rpc
              ├─JSON-RPC(배치 포함)→ payment-rpc
              └─WebSocket⇄ tracker-gw
```

`ops-console`은 4초마다 자동으로 호출을 보내므로(`AUTO_TRAFFIC_MS`), 켜 두면 대시보드가 계속 갱신됩니다.

## 실행

```sh
(cd ~/aircode/protocol && ./run.sh start)                         # Protocol Designer http://127.0.0.1:4000
node examples/delivery-demo/designer/setup-protocols.mjs          # 프로토콜 3개, 각 1.0.0·1.1.0 릴리스
examples/delivery-demo/build.sh                                   # 이미지 4개 빌드
./run.sh start                                                    # AIR Simulator http://localhost:4300
node packages/cli/bin/airsim.js plan examples/delivery-demo/sim.yaml
node packages/cli/bin/airsim.js up examples/delivery-demo/sim.yaml
```

## 확인

- **콘솔** (Run의 노출 URL): 버튼별 호출의 HTTP 상태와 `x-air-decision`, 실시간 WebSocket 메시지.
- **Run 대시보드 → 토폴로지 → 컨테이너**: 프록시·Target·네트워크 구성과 호출 수. 요소를 누르면 상세 대화상자가 열립니다.
- **트래픽 로그**: `kind` 필터로 `JSON-RPC`, `WebSocket`을 볼 수 있습니다. 이벤트를 열면 판정 원인이 나옵니다.
- **트레이스**: 주문 생성 이벤트의 traceId를 열면 `ops-console → order-api → payment-rpc` 체인이 waterfall로 보입니다.

## 알아 둘 점

- JSON-RPC 시뮬레이션 응답은 요청 값을 복사하지 않습니다. `payment.refund`의 `paymentId`, `amount`는 Designer 모델의 예시값이며, 필요하면 `simulation.stubs`의 템플릿으로 채웁니다. (REST는 같은 이름의 필드를 복사합니다.)
- JSON-RPC 배치 응답의 `x-air-decision` 헤더는 요소별 판정을 나타내지 않습니다. 요소별 판정은 트래픽 로그의 `jsonrpc` 이벤트에서 확인합니다.

정리: `node packages/cli/bin/airsim.js down <runId>`
