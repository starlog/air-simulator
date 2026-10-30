# 팀 서버 설치 가이드

localhost 단독 사용에서 팀 공용 서버(Google 로그인, 개인 API 토큰, TLS 리버스 프록시)로 전환하는 방법을 설명합니다.

## 1. 환경 변수

서버를 띄우는 환경(예: `.env` 를 export 하거나 systemd `EnvironmentFile`)에 다음 값을 설정합니다.

| 변수 | 로컬 기본값 | 팀 서버 값 |
| --- | --- | --- |
| `PUBLIC_URL` | `http://localhost:4300` | `https://sim.example.com` (사용자가 접속하는 주소) |
| `AUTH_MODE` | `none` | `google` |
| `AUTH_ALLOWED_DOMAINS` | (없음) | `example.com` (쉼표로 여러 개 가능) |
| `AUTH_ADMINS` | (없음) | `alice@example.com,bob@example.com` (최초 로그인 시 admin 역할) |
| `AUTH_CLIENT_ID` / `AUTH_CLIENT_SECRET` | (없음) | Google OAuth 클라이언트 값 |
| `SIM_SESSION_SECRET` | 실행마다 무작위 | 고정된 긴 무작위 값 (`openssl rand -hex 32`) |
| `HOST` | `127.0.0.1` | `127.0.0.1` 유지 (프록시 뒤에 배치) |
| `TRUST_PROXY` | (없음) | `loopback` |
| `EXPOSE_HOST` | `127.0.0.1` | 팀 네트워크 인터페이스 주소 (`0.0.0.0` 은 가급적 피함) |
| `INGEST_HOST` | 기본값 | docker 브리지에서만 접근 가능하도록 유지 |

`SIM_SESSION_SECRET` 을 고정하지 않으면 서버를 재시작할 때마다 모든 세션이 무효화됩니다.
`AUTH_MODE=google` 에서는 `AUTH_ALLOWED_DOMAINS` 와 `AUTH_CLIENT_ID` 가 반드시 필요하며 없으면 서버가 시작되지 않습니다.

설정 후 다음 명령으로 점검합니다. docker/mongo 점검 없이 설정만 보려면 `--env-only` 를 사용합니다.

```bash
./run.sh doctor --env-only
./run.sh doctor
```

점검 항목: google 모드의 필수 값(없으면 FAIL), `PUBLIC_URL` 이 https 인지(localhost 제외, WARN), `HOST` 가 loopback 인지(FAIL),
macOS 에서 `INGEST_HOST=0.0.0.0`(WARN), `EXPOSE_HOST=0.0.0.0`(WARN, 방화벽 안내).

## 2. Google OAuth 클라이언트 설정

1. Google Cloud Console > API 및 서비스 > 사용자 인증 정보 > "OAuth 클라이언트 ID 만들기"
2. 애플리케이션 유형: "웹 애플리케이션"
3. 승인된 리디렉션 URI: `${PUBLIC_URL}/api/sim/auth/callback` (예: `https://sim.example.com/api/sim/auth/callback`)
4. 발급된 클라이언트 ID/보안 비밀을 `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET` 에 설정합니다.
5. OAuth 동의 화면은 가능하면 "내부(Internal)" 로 두어 조직 계정만 로그인하게 합니다. 서버도 `AUTH_ALLOWED_DOMAINS` 로 이메일 도메인을 한 번 더 검사합니다.

## 3. TLS 리버스 프록시

서버는 `127.0.0.1:4300` 에서만 수신하고, TLS 는 프록시가 종료합니다. 프록시가 같은 호스트의 loopback 에서 접속하므로 `TRUST_PROXY=loopback` 을 설정해 `X-Forwarded-*` 를 신뢰합니다.
이미지 업로드는 용량이 크므로 요청 본문 제한과 타임아웃을 풀어 두어야 합니다 (`SIM_MAX_IMAGE_UPLOAD`, 기본 10GiB).

### Caddy

```caddyfile
sim.example.com {
    request_body {
        max_size 10GB
    }
    reverse_proxy 127.0.0.1:4300 {
        flush_interval -1
    }
}
```

Caddy 는 인증서를 자동으로 발급하며 WebSocket 도 별도 설정 없이 전달합니다.

### nginx

```nginx
server {
    listen 443 ssl http2;
    server_name sim.example.com;

    ssl_certificate     /etc/letsencrypt/live/sim.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/sim.example.com/privkey.pem;

    client_max_body_size 10G;
    proxy_request_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;

    location / {
        proxy_pass http://127.0.0.1:4300;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }
}

# http 블록에 추가
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
```

## 4. 방화벽

| 포트 | 정책 |
| --- | --- |
| 4300 | 서버 관리/API 포트. loopback 에만 바인딩하고 외부에 열지 않습니다 (프록시를 통해 443 만 공개). |
| 4310 | 인제스트 포트. 외부에서 차단합니다. docker 브리지(예: `172.16.0.0/12`)에서 호스트로의 접근만 허용합니다. |
| `SIM_EXPOSE_PORT_RANGE` | Run 서비스가 노출되는 포트 범위. 팀 네트워크/VPN 대역에서만 허용합니다. |

ufw 예시 (팀 VPN 대역이 `10.8.0.0/24`, 포트 범위가 `20000:20999` 라고 가정):

```bash
ufw allow 443/tcp
ufw allow from 10.8.0.0/24 to any port 20000:20999 proto tcp
ufw allow from 172.16.0.0/12 to any port 4310 proto tcp
ufw deny 4310/tcp
ufw deny 4300/tcp
```

`EXPOSE_HOST=0.0.0.0` 으로 두면 모든 인터페이스에 포트가 열리므로, 반드시 위와 같은 방화벽 규칙으로 범위를 제한하거나 `EXPOSE_HOST` 를 팀 네트워크 인터페이스 주소로 지정합니다.
macOS 에서는 `INGEST_HOST=0.0.0.0` 이 필요한 경우 pf 로 4310 을 외부에서 차단합니다.

## 5. 팀원 온보딩

1. 브라우저에서 `PUBLIC_URL` 에 접속해 회사 Google 계정으로 로그인합니다. (허용 도메인이 아니면 `domain-not-allowed` 오류가 표시됩니다.)
2. `#/me` 페이지에서 개인 API 토큰을 발급합니다. 토큰(`airsim_pat_…`)은 발급 직후 한 번만 표시되므로 안전하게 보관합니다.
3. CLI 로그인:
   ```bash
   airsim login --server https://sim.example.com --token airsim_pat_xxxxxxxx
   ```
   `~/.airsim/config.json` 이 권한 0600 으로 저장됩니다.
4. 이미지 푸시 (서버 플랫폼과 같은 아키텍처로 빌드해야 합니다. `#/me` 에서 서버 플랫폼을 확인):
   ```bash
   airsim image push aircode/store-api:1.2.3
   ```
5. 베이스라인 등록 (`compatFile`·`files.from` 같은 로컬 참조는 CLI가 인라인하고, `${VAR}` 는 그대로 남깁니다):
   ```bash
   airsim baseline push store-stack airsim.yaml --note "초기 등록"
   ```
6. Run 시작 (변수는 `--set`, 이미지 교체는 `--image`, 저장 시점 이미지로 고정하려면 `--pin`):
   ```bash
   airsim up --baseline store-stack --set STORE_TAG=3.6.0 --image store-api=aircode/store-api:3.6.0-dev.2 --detach
   ```
   Run 수명은 설정의 `run.ttl`(기본 8h, 최대 24h)과 `run.idleTimeout`(기본 2h)으로 정합니다.
   Run 은 TTL 만료 또는 유휴 타임아웃 시 자동 정지되며, `airsim extend <runId> --ttl 2h` 로 연장할 수 있습니다. 사용자당 동시 Run 수 제한(`SIM_USER_MAX_RUNS`, 기본 2)을 넘으면 종료 코드 7 로 거절됩니다.

## 6. Expose 게이트웨이 (인증된 와일드카드 접근)

Run 의 expose 포트를 팀원에게 직접 열지 않고, 플랫폼 로그인 세션을 확인한 뒤 프록시하는 게이트웨이입니다.
`Host: <serviceId>--<runId>.<도메인>` 요청을 해당 Run 의 expose URL 로 전달하며, 세션이 없으면 401, 알 수 없는 Run/서비스면 404 를 반환합니다.
HTTP 와 WebSocket 업그레이드를 모두 지원합니다.

| 변수 | 설명 |
| --- | --- |
| `SIM_EXPOSE_GATEWAY_PORT` | 게이트웨이 리슨 포트 (미설정 시 비활성) |
| `SIM_EXPOSE_DOMAIN` | 와일드카드 도메인 (예: `expose.sim.example.com`) |

세션 쿠키가 와일드카드 호스트에 전달되려면 DNS 에 `*.expose.sim.example.com` 을 등록하고 와일드카드 인증서를 준비해야 합니다.
이 경우 세션 쿠키 도메인이 하위 도메인과 공유되는 구성(같은 상위 도메인)이거나, Bearer 토큰 헤더로 접근해야 합니다.

Caddy (와일드카드 인증서는 DNS 챌린지 플러그인 필요):

```caddyfile
*.expose.sim.example.com {
    tls { dns cloudflare {env.CF_API_TOKEN} }
    reverse_proxy 127.0.0.1:4320
}
```

nginx:

```nginx
server {
    listen 443 ssl;
    server_name *.expose.sim.example.com;
    ssl_certificate     /etc/ssl/wildcard.crt;
    ssl_certificate_key /etc/ssl/wildcard.key;
    location / {
        proxy_pass http://127.0.0.1:4320;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }
}
```

## 7. M3 운영 설정

모두 서버 환경 변수입니다. 값 형식이 잘못되면 서버가 시작되지 않으며, 비밀 값은 오류 메시지에 노출되지 않습니다.

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `SIM_SECRET_KEY` | 프로세스마다 무작위 | Run 의 비밀 값(`secretEnv` 등)을 암호화하는 32바이트 키(64자리 hex, `openssl rand -hex 32`). 미설정이면 경고가 남고 재시작 후 암호화된 값을 복호화할 수 없습니다. 팀 서버에서는 반드시 고정합니다. |
| `SIM_ARCHIVE_DIR` | `<cwd>/.airsim/archives` | Run 아카이브 저장 위치 |
| `SIM_ARCHIVE_DAYS` | `90` | 아카이브 보관 일수 |
| `SIM_ARCHIVE_QUOTA` | 500 GiB | 아카이브 용량 한도 (바이트) |
| `SIM_IMAGE_GC_DAYS` | `14` | 푸시된 이미지가 이 일수 동안 쓰이지 않고 활성/보관 Run 이나 베이스라인에서 참조되지 않으면 삭제 (`0` 이면 나이 조건 없이 미사용·미참조 이미지를 모두 정리, 음수이면 기본값 14 사용) |
| `SIM_IMAGE_STORAGE_QUOTA` | 200 GiB | 푸시 이미지 저장 한도 (바이트). 초과 시 오래된 미사용 이미지를 지우고, 그래도 넘으면 `413 storage-quota-exceeded` |
| `SIM_MEMORY_HEADROOM` | `0.8` | 호스트 메모리 중 Run 예약에 쓸 수 있는 비율. 초과 시 `429 capacity-exceeded`, 현황은 `GET /api/sim/admin/capacity` |
| `SIM_SERVICE_MAX_RUNS` | `4` | 서비스 토큰당 동시 Run 수 |
| `SIM_DNS_STUB` | `false` | `true` 이면 프록시가 DNS 를 응답: 서비스 이름만 해석하고 외부 이름은 차단 후 기록 |
| `SIM_DESIGNER_POLL_MS` | `10000` | 실행 중인 Run 이 쓰는 프로토콜의 새 릴리스 확인 주기 (`target-update` 알림) |
| `SIM_ALLOWED_REGISTRIES` | (없음) | 쉼표로 구분한 이미지 접두사. 서비스에 `pullPolicy: ifNotPresent` 가 있고 이미지가 없을 때 이 접두사 아래의 이미지만 pull |
| `SIM_REGISTRY_AUTH` | `{}` | pull 용 자격 증명 JSON. 예: `{"registry.example.com":{"username":"u","password":"p"}}` |
| `SIM_PROXY_SPOOL` | `true` | ingest 에 닿지 못할 때 프록시가 이벤트를 디스크에 보관했다가 재전송 (`false` 로 끔) |
| `SIM_PROXY_SPOOL_MAX_BYTES` | 프록시 기본값 | 프록시 스풀 최대 크기 |
| `SIM_EXPOSE_GATEWAY_PORT` / `SIM_EXPOSE_DOMAIN` | (비활성) | 6장의 expose 게이트웨이 |

이미지 GC 와 저장 한도는 `AUTH_MODE=google` 에서만 동작하고 로컬 모드에서는 꺼져 있습니다. 레지스트리 pull 자격 증명은 서버 환경에만 두고 설정 파일에 넣지 않습니다.
아카이브는 Run 이 정지/실패할 때 만들어지고(`run.archive: false` 이면 생략), `airsim archive ls|get|import` 또는 아카이브 페이지로 내려받거나 복원합니다. 복원된 Run 은 읽기 전용입니다.

## 8. M4 운영 설정

M4 에서 추가된 서버 환경 변수입니다. 형식이 잘못되면(예: 동시성 상한이 1 미만) 서버가 시작되지 않습니다.

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `SIM_LOAD_MAX_CONCURRENCY` | `50` | 부하 모드(`airsim scenario run --load`)의 동시성 상한. 초과하면 `400` |
| `SIM_LOAD_MAX_DURATION` | `30m` | 부하 모드 실행 시간 상한 (`500ms`, `30s`, `15m`, `24h` 또는 정수 ms) |
| `SIM_EGRESS_ALLOW_PRIVATE` | `false` | `true` 이면 `egress.allow` 에 사설 이름(`host.docker.internal`, `localhost`, `.local`/`.internal` 등)을 허용하고, 사설 주소로의 중계도 허용 |
| `SIM_NOTIFY_ALLOW_HTTP` | `false` | `true` 이면 `http://` Slack 웹훅 URL 허용 (기본은 https 만) |
| `SIM_MCP_ENABLED` | `true` | `false` 이면 `/api/sim/mcp` 가 404 |

### TLS 종단

설정에 `run.tls.enabled: true` 를 주면 Run 마다 자체 CA 를 발급합니다. Target 에는 `/etc/airsim/ca.pem` 이 주입되고 `NODE_EXTRA_CA_CERTS`, `AIRSIM_CA_FILE`
(외부 egress 허용이 없는 서비스에는 `SSL_CERT_FILE` 도) 이 설정됩니다. `serves[].tls: terminate` 인 서비스는 프록시가 피어 이름(serviceId, localhost, 127.0.0.1, expose 호스트)용
인증서를 제시하고, `passthrough` 는 SNI 를 기록하며 L4 로 중계합니다. 프록시는 읽기 전용 rootfs 이므로 인증서와 leaf 키는 named volume
`airsim_<run>_<svc>_tls`(`/run/airsim/tls`)에 두며 Run 이 끝나면 삭제됩니다. CA 개인키는 DB, 로그, export, 아카이브에 저장하지 않습니다.
이 때문에 서버 재시작 뒤 TLS Run 의 서비스를 restart/swap 하면 `409 tls-ca-unavailable` 입니다. 사용자가 지정한 `NODE_EXTRA_CA_CERTS` 는 컨트롤러 값으로 덮어써집니다.
CA 를 신뢰하지 않는 클라이언트의 연결은 `tls-handshake-failed` 이벤트로 남습니다. 서버 앞에 TLS 리버스 프록시를 두는 3장과는 별개입니다.

### 외부 egress 허용

서비스의 `egress.allow`(`host` 또는 `host:port`, 와일드카드 `*.example.com`, 포트를 생략하면 80과 443)에 적은 외부 이름만 Target 이 프록시를 통해 부를 수 있습니다.
DNS 스텁이 허용 이름을 프록시 Service IP 로 해석하고, HTTP 는 Host 로, HTTPS 는 SNI 로 판별해 Control 네트워크로 L4 중계합니다(복호화하지 않음).
목록에 없는 이름은 NXDOMAIN 이고, 허용 포트에서 목록에 없는 Host/SNI 는 연결을 끊고 `egress-blocked` 로 기록됩니다.
검증은 `*` 단독, IP 리터럴, 사설 이름을 `400 config-invalid` 로 거부하며 사설 이름은 `SIM_EGRESS_ALLOW_PRIVATE=true` 일 때만 통과합니다. 이 값이 없으면 허용 이름이 사설 주소로
해석될 때 HTTP 는 `502 egress-private-blocked`, TLS 는 연결 종료입니다. 허용 목록이 있는 Run 은 Run 상세에 "외부 egress 사용" 과 대상 목록이 표시되고,
감사 로그에 `run.external-egress`(서비스 목록과 `allowPrivate`)가 남습니다. 인터넷에 열려 있지 않은 서버에서는 외부 이름이 해석되지 않으므로 팀 서버의 네트워크 정책과 맞춰 허용 목록을 관리합니다.

### Slack 알림

baseline 마다 웹훅을 설정합니다: baselines 페이지 또는 `PUT /api/sim/baselines/:name/notify` (`{ "slack": { "webhook": "https://hooks.slack.com/..." } }`, `null` 이나 빈 문자열이면 해제).
웹훅 URL 은 암호화되어 저장되고 maintainer/admin 이 아니면 마스킹되어 보입니다. 그 baseline 으로 만든 Run 의 실패, 적합성 실패, baseline 변경, Designer 새 버전 감지가 각각
메시지 1건으로 갑니다. 같은 사건은 중복 전송하지 않으며 전송이 실패하면 3회 재시도한 뒤 감사 로그(`notify.failed`)에 남고 Run 동작에는 영향이 없습니다.
http URL 은 `SIM_NOTIFY_ALLOW_HTTP=true` 일 때만 받습니다.

### MCP 엔드포인트

`POST /api/sim/mcp` 는 상태를 갖지 않는 Streamable HTTP MCP 서버입니다(GET/DELETE 는 405, `SIM_MCP_ENABLED=false` 이면 404). 개인/서비스 토큰(Bearer)이 필요하고
`AUTH_MODE=none`(로컬)에서는 loopback 클라이언트만 허용합니다(그 밖은 403). 권한은 토큰 주인과 같습니다. 도구는 `sim_list_runs`, `sim_get_run`, `sim_start_run`, `sim_stop_run`,
`sim_query_events`, `sim_get_coverage`, `sim_preview_plan` 7개이며 오류는 `isError` 로 REST 오류 본문 JSON 을 돌려줍니다. 로컬 에이전트는 `airsim mcp`(stdio)가 이 엔드포인트로 중계합니다.

### 부하 모드 제한

`airsim scenario run <run> <file> --load --concurrency N --duration 60s` 는 `SIM_LOAD_MAX_CONCURRENCY` 와 `SIM_LOAD_MAX_DURATION` 을 넘으면 400 입니다.
Run 하나에 부하 리포트는 동시에 하나만 돌 수 있고(`409 load-running`), `airsim scenario stop <run> <reportId>` 나 Run 종료로 즉시 멈춥니다.
부하 중 이벤트는 `capture.loadSampleRate`(기본 1%)만 저장하고 오류/reject 는 전부 저장하며 지표는 전체를 셉니다.

자세한 내용과 알려진 한계: [m4-acceptance.md](m4-acceptance.md).
