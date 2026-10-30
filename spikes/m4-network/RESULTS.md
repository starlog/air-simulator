# M4 네트워크 스파이크 결과 (docs/m4-contracts.md §K)

- 일시: 2026-10-30
- 환경: Docker Desktop (macOS), Engine 29.8.2, linux/arm64. 프록시 이미지 `aircode/air-proxy:0.1.0`(Node v22.23.4, OpenSSL 3.5.9, uid 10001), 클라이언트/Target `node:22-alpine`, 호스트 Node v24.22.1
- 방법: `./run.sh`가 `h2c.mjs`, `tls.mjs`, `egress.mjs`를 차례로 실행한다. 각 스크립트는 일회용 네트워크·컨테이너·볼륨을 만들고(라벨 `io.aircode.sim.spike=m4`, 이름 `airsim-spike4-*`, 서브넷 `10.247.4.0/24`), 항목마다 `PASS|FAIL <id> <설명> :: <근거>` 한 줄을 출력한 뒤 자기 리소스만 지운다(prune 없음).
- 프록시 역할 컨테이너는 컨트롤러와 같은 보안 옵션(`--read-only`, `/tmp` tmpfs, `--cap-drop ALL`, `no-new-privileges`)으로 실행했다.
- 결과: **43/43 통과** (h2c 14, tls 14, egress 15). 재현: `./run.sh`(실행 후 정리), `./run.sh keep`(리소스 유지), `./run.sh clean`
- 판정 기준: 일부 항목(H10, H13, T2, T8~T10, T12, T14)은 "이렇게 하면 실패한다"를 확인하는 함정 확인 항목이다. 이런 항목은 실패가 재현되면 PASS다. 계약에 적힌 방식 그대로는 동작하지 않은 경우를 아래 **"실패한 접근과 계약 변경"**에 모았다. 후속 태스크는 그 절을 따라야 한다.

## 1. h2c 스니핑 (`h2c.mjs`, §X6)

구성: internal 네트워크 `10.247.4.0/26`. proxy `.10`(스니핑 리스너 :8080 = 권장 방식, :8079 = 흔히 쓰는 방식), h2c 전용 upstream `.11:9090`, 클라이언트 `.12`

| ID | 확인 내용 | 결과 | 근거 |
| --- | --- | --- | --- |
| H0 | 프록시 이미지 안에서 `net.Server` 스니핑 리스너 기동 (하드닝 옵션 적용) | 통과 | `uid=10001 node=v22.23.4` |
| H1 | 같은 포트에 HTTP/1.1 GET → 공용 핸들러 | 통과 | `httpVersion=1.1 remoteAddress=10.247.4.12` |
| H2 | HTTP/1.1 keep-alive 3회(256 KiB POST 포함)가 한 소켓으로 처리됨 | 통과 | 세 요청의 remotePort가 같음 |
| H3 | `P`,`O`를 1바이트씩 보내도 h2 preface로 오인하지 않음 (`POST`와 `PRI`는 첫 바이트가 같음) | 통과 | `HTTP/1.1 200`, bodyLen 5 |
| H4 | 같은 포트에 h2c prior knowledge(`http2.connect`) → 같은 핸들러(compat API) | 통과 | `httpVersion=2.0 authority=10.247.4.10:8080 remoteAddress=10.247.4.12` |
| H5 | 세션 하나에서 동시 스트림 10개, 각 256 KiB 본문 | 통과 | 10/10 sha 일치 |
| H6 | preface가 TCP 세그먼트 3개(5/9/10바이트)로 나뉘어 도착해도 판별 | 통과 | status 200, h2 |
| H7 | 스니퍼를 거친 HTTP/1.1 소켓에서 WebSocket upgrade(`upgrade` 이벤트) 동작 | 통과 | `101 Switching Protocols` |
| H8 | HTTP/1.1 클라이언트 → 프록시 → h2c upstream (hop-by-hop 헤더 제거) | 통과 | upstream `httpVersion=2.0`, 256 KiB 일치 |
| H9 | h2c 클라이언트 → 프록시 → h2c upstream | 통과 | upstream `httpVersion=2.0` |
| H10 | (함정) HTTP/1.1 헤더를 그대로 http2 요청에 복사하면 실패 | 통과(실패 재현) | `ERR_HTTP2_INVALID_CONNECTION_HEADERS` |
| H11 | 평문 포트에 TLS 바이트 → `clientError` 400, 리스너는 계속 동작 | 통과 | 다음 요청 200 |
| H12 | 판별 카운터가 트래픽과 일치 | 통과 | h1=8 h2=4 garbage=1 |
| H13 | (함정) `unshift` + `emit('connection')`만 하고 `resume()`을 하지 않으면 HTTP/1.1이 멈춤 | 통과(실패 재현) | 클라이언트 timeout |

발견:

1. **HTTP/1.1 쪽은 `emit('connection')` 직후 `sock.resume()`이 꼭 필요하다(H13).** `node:http`는 `parser.consume(socket._handle)`로 핸들에서 직접 읽는다. 그래서 스니핑하며 JS 스트림에 읽어 둔 바이트(`unshift`한 버퍼)는 스트림이 다시 흐를 때만 파서에 전달된다. resume을 빼면 첫 요청이 그대로 멈춘다. http2 쪽은 세션 생성 시 버퍼를 읽으므로 resume 없이 동작했다(H4~H6).
2. 판별 규칙은 "24바이트 preface의 앞부분과 일치하는 동안 계속 버퍼링하고, 어긋나거나 24바이트가 모이면 결정"으로 충분하다(H3, H6). 연결 후 10초 안에 아무것도 오지 않으면 끊는다.
3. 두 프로토콜 모두 `req.socket.remoteAddress`가 실제 피어 IP다. 피어 식별(peer.from)은 그대로 쓸 수 있다. h2 요청에는 `host` 헤더가 없고 `:authority`가 있다.
4. upstream h2c로 보낼 때는 `connection, keep-alive, proxy-connection, transfer-encoding, upgrade, te, host, http2-settings`와 `:`로 시작하는 헤더를 빼고 `:method`, `:path`, `:authority`(`:authority` → 없으면 `host`)를 채워야 한다(H10). 응답을 HTTP/1.1 클라이언트에 돌려줄 때는 `:status` 같은 pseudo 헤더를 빼고 `writeHead(h[':status'], rest)`로 쓴다(H8).
5. Node의 `req.httpVersion`은 `'2.0'`이다. 이벤트의 `http.version: '2'`는 이 값에서 만든다.

## 2. Run CA 신뢰 (`tls.mjs`, §S6 / §X7)

구성: internal 네트워크 `10.247.4.64/26`. proxy `.74`(alias `store-api`, `billing`, `other-name`; `/run/airsim/tls`에 named volume), Target `.80`(`NODE_EXTRA_CA_CERTS`), `.81`(`SSL_CERT_FILE`만), `.82`(ca.pem을 기동 후에 넣음). 피어 alias로 TLS 종단 프록시에 접속하는 구조는 실제 토폴로지의 "svc 네트워크 alias = 피어 이름"과 같다.

| ID | 확인 내용 | 결과 | 근거 |
| --- | --- | --- | --- |
| T1 | node-forge CA(RSA 2048, 2일) + leaf(SAN DNS) 생성, Node `X509Certificate`로 체인 검증 | 통과 | CA+leaf 2개 107~156 ms, `ca.ca=true`, `DNS:store-api`, key PEM은 PKCS#1 `RSA PRIVATE KEY` |
| T2 | (함정) 읽기 전용 rootfs 프록시의 `/run/airsim/tls`에 putFiles | 통과(실패 재현) | `container rootfs is marked read-only` |
| T3 | named volume을 `/run/airsim/tls`에 마운트하면, archive 경로를 마운트 지점으로 줄 때만 성공 | 통과 | 경로 `/` → read-only 오류, 경로 `/run/airsim/tls`(항목 `ca.pem`…) → 성공(생성만 하고 시작 전) |
| T4 | 키 파일: tar uid/gid 10001·0600은 프록시가 읽음, uid 0·0600은 못 읽음 | 통과 | `readable` / `EACCES` |
| T5 | 생성만 한 Target에 `etc/airsim/ca.pem`을 putFiles하면 없는 `/etc/airsim` 디렉터리도 만들어짐 | 통과 | 추출 성공 |
| T6 | Target(`NODE_EXTRA_CA_CERTS`) → `https://store-api:8443` (피어 alias) 검증 성공 | 통과 | `authorized=true sni=store-api TLSv1.3` |
| T7 | 같은 리스너가 SNI로 billing 인증서를 고름 | 통과 | `sni=billing`, 검증 성공 |
| T8 | (함정) SAN에 없는 alias(`other-name`)는 클라이언트가 거부 | 통과(실패 재현) | `ERR_TLS_CERT_ALTNAME_INVALID` |
| T9 | (함정) IP로 접속(SNI 없음) → 기본 인증서 → 호스트 검증 실패 | 통과(실패 재현) | `ERR_TLS_CERT_ALTNAME_INVALID` |
| T10 | (함정) `NODE_EXTRA_CA_CERTS` 없이 `SSL_CERT_FILE`만 주면 Node는 무시 | 통과(실패 재현) | `UNABLE_TO_VERIFY_LEAF_SIGNATURE` |
| T11 | `node --use-openssl-ca`는 `SSL_CERT_FILE`을 따름 (공개 신뢰 저장소를 대체) | 통과 | 검증 성공 |
| T12 | 인증서를 거부한 클라이언트를 프록시 쪽에서 보면 `tlsClientError` `ECONNRESET`("socket hang up")만 보임 | 통과 | `TLSERR code=ECONNRESET ... from=10.247.4.81` |
| T13 | TLS 포트에 평문 HTTP → 프록시에 `tlsClientError` | 통과 | `ERR_SSL_HTTP_REQUEST` |
| T14 | (함정) Target 프로세스가 뜬 뒤 ca.pem을 넣으면 `NODE_EXTRA_CA_CERTS`를 다시 읽지 않음 | 통과(실패 재현) | `UNABLE_TO_VERIFY_LEAF_SIGNATURE` |

발견:

1. **§S6의 "프록시에 putFiles로 `/run/airsim/tls/...`를 넣는다"는 그대로는 안 된다(T2).** 프록시는 `readonlyRootfs: true`라서 엔진이 archive 업로드를 거부한다. tmpfs 경로도 같은 오류가 난다(스파이크 준비 중 수동 확인: `/tmp` tmpfs, 별도 tmpfs 모두 거부). named volume을 마운트하고 archive 경로를 **마운트 지점 자체**로 주면 된다(T3). 경로를 `/`로 주면 볼륨 안 경로라도 거부된다. 대체안과 계약 변경은 아래 A절에 정리했다.
2. 키 파일 소유권(T4): `buildTar`의 기본값(uid 0, 0644)으로 키를 0600으로 넣으면 uid 10001 프록시가 읽지 못한다. 키는 uid/gid 10001·0600, 인증서와 ca.pem은 0644로 넣는다.
3. Target 쪽 `/etc/airsim/ca.pem`은 현재 putFiles(경로 `/`)로 바로 된다(T5). 단 **create → putFiles → start 순서가 필수다**(T14). Node는 `NODE_EXTRA_CA_CERTS`를 프로세스 시작 때 한 번만 읽는다. restart·swap·replica 등 Target을 새로 만드는 모든 경로에서 시작 전에 넣어야 한다.
4. `SSL_CERT_FILE`은 Node 기본 동작에 영향이 없다(T10). OpenSSL을 쓰는 클라이언트(curl, python, `--use-openssl-ca`)에서는 신뢰 저장소를 **대체**한다(T11). 계약대로 `egress.allow`가 없는 서비스에만 주는 규칙이 맞다.
5. SAN은 Target이 실제로 쓰는 이름(serviceId)을 포함해야 한다(T8). IP 접속은 SNI가 없어 기본 인증서를 받고 검증에 실패한다(T9). "SNI → 목적지 serviceId 인증서, 없으면 첫 번째"라는 계약 규칙은 그대로 동작한다(T6, T7).
6. 핸드셰이크 실패 감지(T12, T13): 평문·잘못된 바이트는 `tlsClientError`(`ERR_SSL_HTTP_REQUEST` 등)로 잡힌다. 그런데 **클라이언트가 인증서를 신뢰하지 않아 끊은 경우에는 TLS alert 사유 없이 `ECONNRESET`("socket hang up")만 온다.** 클라이언트가 `ERR_TLS_CERT_ALTNAME_INVALID`로 끊은 경우(T8/T9)도 같다.
7. node-forge는 Node 네이티브 `generateKeyPairSync`를 쓴다. CA와 leaf 2개 생성에 약 0.1~0.15초가 걸려 동기 호출로 충분하다. forge 키 PEM(PKCS#1)은 Node `tls`에서 그대로 쓸 수 있다. 협상 버전은 TLSv1.3이다(`tls.version`은 `socket.getProtocol()` 값).

## 3. 외부 egress와 DNS 스텁 (`egress.mjs`, §X8 / §S7)

구성: ctl `10.247.4.128/26`(internal 아님, proxy `.138`), svc `10.247.4.192/26`(internal, proxy `.194`, Target `.195` + `--dns 10.247.4.194`). 프록시는 컨트롤러 순서대로 ctl로 create → svc connect → start. 호스트 프로세스가 `127.0.0.1`에 HTTP와 HTTPS(스파이크 CA, SAN `host.docker.internal, api.example.test, *.wild.example.test`) 서버를 띄웠다. 인터넷 호출을 피하려고 프록시에 `--add-host api.example.test|a.wild.example.test|blocked.example.test:host-gateway`를 주어 "외부 이름"을 흉내 냈다. allow: `host.docker.internal:{http,https}`, `api.example.test:{https,443}`, `*.wild.example.test:https`, `blocked.example.test:http`. 스파이크 프록시는 allowPrivate를 이름별로 흉내 냈다: `blocked.example.test`만 private 허용 대상에서 뺐다.

| ID | 확인 내용 | 결과 | 근거 |
| --- | --- | --- | --- |
| E0 | uid 10001·cap-drop ALL 프록시가 svc IP에 DNS 53/udp와 egress 포트(443 포함)를 바인딩 | 통과 | `ip_unprivileged_port_start=0`, 프록시 자신의 `host.docker.internal` 조회 = 192.168.65.254 |
| E1 | Target `/etc/hosts`에 `host.docker.internal` 항목 없음 | 통과 | `hostsHasHdi=false`, `nameserver 127.0.0.11` |
| E2 | Target이 `host.docker.internal`을 스텁을 통해 프록시 svc IP로 해석 (Docker Desktop 우회 없음) | 통과 | lookup·resolve4 모두 `10.247.4.194`, 스텁 로그 `DNS q=host.docker.internal type=1 from=10.247.4.195` |
| E3 | 허용 이름과 `*.` 와일드카드 → svc IP, 나머지는 즉시 NXDOMAIN | 통과 | `ENOTFOUND` 1 ms 이내 |
| E4 | HTTP: Target → `http://host.docker.internal:<port>` → 프록시(Host 확인) → ctl → 호스트 | 통과 | 호스트 서버가 `host: host.docker.internal:<port>`로 받음 |
| E5 | HTTPS: SNI 확인 후 L4 릴레이, Target이 원 서버 인증서를 끝까지 검증 | 통과 | `sni=host.docker.internal`, 200 |
| E6 | 허용된 외부 이름(`api.example.test`) HTTPS | 통과 | `sni=api.example.test` |
| E7 | 와일드카드 허용 이름(`a.wild.example.test`) HTTPS | 통과 | `sni=a.wild.example.test` |
| E8 | 허용 포트에 허용되지 않은 SNI → 프록시가 끊음 | 통과 | 클라이언트 `ECONNRESET`, `BLOCK tls egress-blocked sni=evil.example.org` |
| E9 | 허용 포트에 허용되지 않은 Host → 프록시가 끊음 | 통과 | 클라이언트 `ECONNRESET`, `BLOCK http egress-blocked host=evil.example.org` |
| E10 | private 주소로 해석되는 허용 이름, allowPrivate 없음 → 거부 | 통과 | HTTP 502 `{"error":"egress-private-blocked"}`, `address=192.168.65.254` |
| E11 | 허용 이름이라도 허용하지 않은 포트 → 즉시 연결 거부 | 통과 | `ECONNREFUSED`, 0~1 ms |
| E12 | 격리 유지: Target → 호스트 IP 직접 접속 불가 | 통과 | `ENETUNREACH` |
| E13 | HTTP keep-alive 3회가 모두 릴레이됨 | 통과 | 200,200,200 |
| E14 | 프록시가 릴레이 연결의 SNI·Host를 기록 | 통과 | `RELAY tls sni=host.docker.internal -> 192.168.65.254:<port> helloBytes=1597` |

발견:

1. **Docker Desktop의 `host.docker.internal`은 스텁을 우회하지 않는다(E1, E2).** 사용자 정의 네트워크의 Target `/etc/hosts`에는 이 항목이 없다. 질의는 내장 DNS(127.0.0.11)를 거쳐 `--dns`(프록시 svc IP)로 넘어오고, 스텁 응답이 그대로 쓰인다. 컨트롤러는 Target에 `extra_hosts`/`host-gateway`를 넣지 않아야 한다(지금도 넣지 않음).
2. 프록시는 ctl 네트워크의 내장 DNS로 실제 주소를 찾는다. `host.docker.internal` = `192.168.65.254`는 private 대역이다. 그래서 `host.docker.internal` egress는 `allowPrivate`(서버 `SIM_EGRESS_ALLOW_PRIVATE=true`)가 있어야 한다(E0, E10). §S7과 같다.
3. **ClientHello가 한 TCP 세그먼트보다 클 수 있다.** Node 22(OpenSSL 3.5)의 ClientHello는 1593~1597바이트였다(post-quantum key share). SNI를 파싱하기 전에 첫 TLS 레코드 전체(5 + 레코드 길이)를 버퍼링해야 한다.
4. 평문 쪽은 h2c와 같은 함정이 있다. `http.Server`에 `emit('connection')`한 뒤 `resume()`을 해야 한다(egress.mjs도 이 방식으로 E4, E13 통과).
5. 컨테이너 안의 비루트 프록시도 53·443을 바인딩할 수 있다. Docker가 `net.ipv4.ip_unprivileged_port_start=0`을 설정하기 때문이다(E0).
6. 호스트 서비스는 연결 출발지를 `127.0.0.1`로 본다(Docker Desktop 포트 포워딩). 참고용 정보다.
7. AAAA 질의는 이번에 확인하지 않았다(`family: 4` 조회). 스텁 구현은 허용 이름의 AAAA에 NOERROR·답 없음(NODATA)을 돌려준다. 그래야 듀얼 스택 클라이언트가 A로 넘어간다.

## 실패한 접근과 계약 변경 (후속 태스크가 따를 것)

이번 실행에서 FAIL 줄은 없었다. 다만 계약 문구를 그대로 구현하면 실패하는 경우가 2건 확인됐다(A, B). 해당 절은 아래처럼 바꿔 적용한다. C~F는 문구에 빠진 구현 세부를 정하는 보완이다.

### A. §S6 / §X7 — 프록시에 TLS 파일을 넣는 방법 (T2 실패 → T3·T4 대체)

- 실패: `docker.putFiles(proxyId, [{ path: '/run/airsim/tls/...' }])`는 프록시가 `readonlyRootfs`라서 `502 docker-error`("container rootfs is marked read-only")로 끝난다. tmpfs 경로도 같다.
- 대체(계약 변경):
  1. TLS 파일이 필요한 프록시(자기 ingress가 terminate이거나 egress로 terminate 서비스를 호출하는 프록시)는 named volume `airsim_<runId>_<serviceId>_tls`를 `/run/airsim/tls`에 마운트한다. spool 볼륨처럼 run·service 라벨을 달고, run 정리 때 함께 지운다.
  2. 파일은 프록시를 **create한 뒤 start하기 전에** 넣는다. archive 경로는 `/run/airsim/tls`로 준다(항목 이름 `ca.pem`, `<svc>.pem`, `<svc>-key.pem`). 경로 `/`는 볼륨 안이라도 거부된다.
  3. docker adapter `putFiles(containerId, files, { path = '/' } = {})`에 세 번째 인자를 추가한다(하위 호환). `putArchive(tar, { path })`로 전달하고, `files[].path`는 그 경로 기준의 상대 이름이다. 테스트용 fake도 같은 시그니처와 오류 형태를 따른다.
  4. tar 항목: 키(`*-key.pem`)는 `uid: 10001, gid: 10001, mode: 0o600`, 인증서와 `ca.pem`은 `mode: 0o644`.
  5. CA 개인키는 프록시에도 들어가지 않는다(leaf 키만). 볼륨은 run이 끝나면 지우므로 "Mongo·로그·export·archive에 저장하지 않는다"는 규칙은 그대로 지켜진다.
  6. 서버 재시작 후에도 실행 중인 TLS run은 볼륨 파일로 계속 동작한다. 새 TLS swap이 409 `tls-ca-unavailable`이 되는 규칙은 그대로다.
- Target 쪽(`/etc/airsim/ca.pem`, archive 경로 `/`)은 바꿀 필요가 없다(T5). 단 아래 규칙을 명시한다. **Target을 만드는 모든 경로(createTarget, createReplicas, restart, swap)에서 `files`와 같은 create → putFiles → start 단계에 ca.pem을 넣는다**(T14). start 뒤에 넣으면 Node가 무시한다.

### B. §X6 — 스니핑 후 HTTP/1.1 서버로 소켓을 넘기는 방법 (H13 실패 → H1~H3·H7 대체)

- 실패: 계약 문구대로 "preface를 보고 `emit('connection')`으로 넘긴다"만 구현하면, `unshift`한 바이트가 `node:http`의 `parser.consume(handle)` 때문에 파서에 전달되지 않는다. 첫 요청이 응답 없이 멈춘다.
- 대체(계약 문구 추가):
  - 리스너는 `net.createServer`다.
  - preface 앞부분과 일치하는 동안 버퍼링하고, 24바이트가 모이거나 어긋나면 결정한다.
  - 결정하면 `sock.removeListener('data', …)`, `sock.pause()`, `sock.unshift(buf)`를 한다.
  - h2 → `h2server.emit('connection', sock)` (`http2.createServer()`, compat API).
  - h1 → `httpServer.emit('connection', sock); sock.resume();`
  - 기존 `upgrade`/`clientError` 핸들러는 http 서버에 그대로 둔다(H7, H11).
  - 같은 방식을 §X8 외부 egress의 평문 HTTP 경로에도 쓴다.

### C. §X6 — h2c upstream 헤더 규칙 (H10)

- upstream `http2.connect`는 Target 호스트마다 세션 하나를 재사용한다.
- 요청 헤더에서 `connection, keep-alive, proxy-connection, transfer-encoding, upgrade, te, host, http2-settings`와 `:*`를 빼고, `:method`, `:path`, `:authority`(`req.headers[':authority'] ?? req.headers.host`)를 넣는다.
- 응답 헤더에서는 `:*`를 빼고 `res.writeHead(h[':status'], rest)`로 쓴다.
- h2 클라이언트 요청 이벤트의 `request.headers`에는 `host` 대신 `:authority`가 있다. 캡처는 `:`로 시작하는 헤더를 기록하지 않고, 이벤트 host 표시에는 `:authority`를 쓴다.

### D. §V / §X7 — `tls-handshake-failed` 판정 (T12, T13)

- 프록시의 TLS 서버에서 `tlsClientError`가 나면 모두 `kind:'tcp'`, `error.code 'tls-handshake-failed'` 이벤트를 만든다.
- `error.message`는 `err.code`를 쓴다(예: `ERR_SSL_HTTP_REQUEST`).
- `ECONNRESET`이면 `'client aborted handshake (certificate not trusted or name mismatch?)'`로 쓴다. 클라이언트 쪽 신뢰 실패는 사유 없이 ECONNRESET으로만 보이기 때문이다.
- 피어 주소는 `tlsClientError` 시점에 `socket.remoteAddress`가 비어 있을 수 있다. 원본 소켓의 `connection` 이벤트에서 미리 기록해 둔다.

### E. §X8 — 외부 egress 구현 세부 (E3, E8~E10, 발견 3)

- SNI 파싱은 첫 TLS 레코드 전체(5 + length)를 받은 뒤에 한다. 1.6 KB ClientHello를 확인했다.
- 거부 응답:
  - allow에 없는 Host/SNI → 소켓을 즉시 닫고 `egress-blocked` 이벤트를 만든다.
  - private 주소(평문 HTTP) → **502** JSON `{ "error": "egress-private-blocked" }`로 응답하고 이벤트를 만든다.
  - private 주소(TLS) → 소켓을 닫고 이벤트를 만든다.
- DNS 스텁:
  - 허용 이름의 A 질의 → svc IP, TTL 5
  - 허용 이름의 AAAA 질의 → NODATA
  - 그 밖의 질의 → NXDOMAIN(기존 동작)

### F. 미검증 / 후속 확인

- 실제 인터넷 목적지로의 릴레이(규칙상 외부 호출을 하지 않았다). 경로는 ctl 기본 경로로 같고, 이 경로가 동작하는 것은 `host.docker.internal`로 확인했다.
- 허용 포트가 기존 피어 egress 리스너 포트(같은 svc IP·포트, 예: 80/443/8080)와 겹칠 때. 계약은 "아직 쓰지 않은 포트만 새로 listen"이라고 한다. 따라서 기존 egress 리스너가 피어가 아닌 Host(평문)나 allow에 있는 SNI(TLS, terminate 대상이 아닌 이름)를 외부 egress 경로로 넘겨야 한다. 이번 스파이크에서는 겹치지 않는 포트만 확인했다.
- expose(ctl) 리스너의 TLS terminate: 호스트에서 `127.0.0.1:<port>`로 접속하면 SNI가 없거나 `localhost`다. 그 serve의 leaf SAN에 `localhost`와 IP `127.0.0.1`(필요하면 `EXPOSE_HOST`)을 더해야 할 것으로 보이며, 검증하지 않았다.
- Linux Docker Engine(팀 서버)에서 같은 스크립트 재실행: `host.docker.internal` 대신 `host-gateway`를 쓰고, `ip_unprivileged_port_start` 기본값을 확인한다.
