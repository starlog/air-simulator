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
