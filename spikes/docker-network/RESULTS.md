# Docker 네트워크 검증 결과 (PRD §4.3)

- 일시: 2026-10-29
- 환경: Docker Desktop, Engine 29.8.2, linux/arm64 (macOS 호스트, containerd 이미지 저장소)
- 방법: `./run.sh` — nginx:1.27-alpine으로 air-proxy 2개와 대상 모듈 2개를 PRD 토폴로지대로 구성해 16개 항목 확인
- 결과: **16/16 통과**. 재현: `./run.sh` (전체 실행 후 정리), `./run.sh keep` (리소스 유지), `./run.sh clean`

## 구성

| 네트워크 | 서브넷 | internal | 구성원 |
| --- | --- | --- | --- |
| `airsim_spike_ctl` | 10.231.0.0/26 | 아니오 | proxy-a .10, proxy-b .11 |
| `airsim_spike_sim` | 10.231.0.64/26 | 예 | proxy-a .70, proxy-b .71 |
| `airsim_spike_svc_a` | 10.231.0.128/26 | 예 | proxy-a .130 (alias `b`), target-a .131 (alias `target`, `--dns .130`) |
| `airsim_spike_svc_b` | 10.231.0.192/26 | 예 | proxy-b .194 (alias `a`), target-b .195 (alias `target`, `--dns .194`) |

프록시는 ctl 네트워크로 `create`(포트 publish 포함) → sim·svc를 정적 IP로 `connect` → `start` 순서로 만들었다.

## 항목별 결과

| ID | 확인 내용 | 결과 | 근거 |
| --- | --- | --- | --- |
| C1 | 여러 네트워크의 정적 IP에 리스너를 따로 바인딩해 기동 | 통과 | 두 프록시 running |
| C2 | 모듈 A에서 `b`가 자기 프록시 svc IP로 해석 | 통과 | `b → 10.231.0.130` |
| C3 | A → `b:8080` → proxy-a(egress) → proxy-b(ingress) → B | 통과 | `target=B hop=proxy-b-ingress` |
| C4 | 받는 프록시가 소스 IP로 호출자 식별 | 통과 | `listener=10.231.0.71:8080 from=10.231.0.70` |
| C5 | A → B 직접 접속 차단 | 통과 | Network unreachable |
| C6 | A → 다른 프록시 sim IP 차단 | 통과 | Network unreachable |
| C7 | A → 인터넷 차단 | 통과 | Network unreachable |
| C8 | A → 호스트(`host.docker.internal`) 차단 | 통과 | 이름 해석 불가 |
| C9 | A → ctl 네트워크 차단 | 통과 | Network unreachable |
| C10 | 호스트 `127.0.0.1:18080` → proxy-a ingress → A | 통과 | `target=A hop=proxy-a-ingress` |
| C11 | expose 트래픽이 ctl 리스너로 들어옴 | 통과 | `listener=10.231.0.10:8080 from=10.231.0.1` |
| C12 | 프록시 → 호스트 `127.0.0.1` 바인딩 서비스(`host.docker.internal`) 도달 | 통과 | `upstream=192.168.65.254:4310`, 200 |
| C13 | 모듈의 외부 이름 질의가 `--dns`로 자기 프록시에 전달 (DNS 스텁) | 통과 | `dns-query from=10.231.0.131 listener=10.231.0.130:53` |
| C14 | `--dns` 지정 후에도 Run 내부 이름은 내장 DNS가 응답 | 통과 | `b → 10.231.0.130` |
| C15 | 프록시 자신이 `b`를 해석하면? (정보) | 확인 | **자기 svc IP(10.231.0.130)를 돌려줌** |
| C16 | 반대 방향 B → `a:8080` → A | 통과 | `target=A hop=proxy-a-ingress` |

## PRD에 반영할 발견

1. **피어 연결에 DNS를 쓰면 안 된다(규칙 4) — 실제로 확인됨.** 프록시가 `b`를 해석하면 다른 프록시가 아니라 자기 자신(svc alias)을 가리킨다. 정적 Sim IP로 연결하는 설계가 필요하다.
2. **기본 경로는 항상 ctl로 잡힌다.** sim·svc가 internal(게이트웨이 없음)이라 `default via 10.231.0.1 dev eth2`(ctl)가 된다. 연결 순서와 무관하므로 `gw-priority`(Docker 28+)는 필수가 아니다.
3. **인터페이스 이름 순서는 생성 순서와 다르다.** 이번 실행에서는 eth0=sim, eth1=svc, eth2=ctl이었다. 프록시는 이름이 아니라 서브넷으로 인터페이스를 찾아야 한다(규칙 7 확인).
4. **호스트에서 온 expose 요청의 소스 IP는 ctl 게이트웨이(.1)다.** `peer.from: host` 판별 규칙은 "소스 IP = ctl 게이트웨이"로 정하면 된다.
5. **macOS에서 Ingest를 `127.0.0.1`에 바인딩해도 프록시가 도달한다**(`host.docker.internal` = 192.168.65.254). §7 바인딩 기본값 확인.
6. **DNS 스텁이 동작한다.** internal 네트워크에서도 `--dns`로 지정한 프록시 IP로 외부 이름 질의가 전달된다. 단 스텁이 정상 응답을 주지 않으면 클라이언트가 여러 번 재시도한다(이번에 12회). 실제 구현은 NXDOMAIN을 바로 돌려줘야 한다.
7. 프록시 egress 요청의 `Host` 헤더는 호출한 이름(`b`)이다. 같은 포트에 목적지가 여럿일 때 Host로 구분하는 규칙(규칙 6)을 쓸 수 있다.

## 남은 검증

- **Linux Docker Engine(팀 서버)**: 같은 스크립트를 팀 서버에서 다시 실행한다. 다음 항목은 이번에 확인하지 못했다.
  - Ingest `0.0.0.0` + 소스 IP 허용 목록
  - `host-gateway`
  - ufw/firewalld 영향
  - `EXPOSE_HOST`를 팀 네트워크 IP로 지정
- 규모: 서비스 30개(네트워크 32개, 서브넷 /26 × 32)에서 생성 시간. 이번에는 2개 서비스만 확인했다.
