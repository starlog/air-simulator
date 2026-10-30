#!/usr/bin/env node
// airsim CLI entry point: parses arguments and dispatches to src/commands/<command>.js.
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { parseArgs } from '../src/args.js';
import { createApi, ApiError } from '../src/api.js';
import { loadConfigFile } from '../src/load-config.js';

export const COMMANDS = ['validate', 'plan', 'up', 'down', 'status', 'logs', 'prune', 'restart', 'conform', 'export', 'login', 'image', 'baseline', 'extend', 'swap', 'assert', 'scenario', 'archive', 'replay', 'mcp'];

export const USAGE = `사용법: airsim <명령> [옵션]

명령:
  validate <config>     시뮬레이션 설정 검증
  plan <config>         계획 컴파일 및 미리보기
  up <config>           Run 시작 (--detach 로 백그라운드 실행)
  down [runId]          Run 중지
  status [runId]        Run 상태 조회
  logs [runId]          트래픽 로그 조회 (--follow, --service, --filter k=v)
  prune                 중지된 Run 및 고아 리소스 정리
  restart <runId> <svc> Run의 서비스 재시작
  conform <runId> --service <svc>  적합성 테스트 실행 (--select, --include-unsafe, --all)
  export [runId]        이벤트/리포트 내보내기 (-o <파일>)
  login                 서버 로그인 (--token <pat>, --server <url>)
  image <하위명령>      이미지 관리: image push|ls|rm|adopt|owners
  baseline <하위명령>   베이스라인 관리: baseline ls|get|push
  extend <runId>        Run 수명 연장 (--ttl 2h)
  swap <runId> <svc> --image <ref>|--virtual   실행 중인 서비스를 실제 이미지/가상으로 교체
  assert <runId> [--service] [--max-simulate-ratio n] [--max-violations n] [--conformance pass]  Run 결과 단언
  scenario run <runId> <file> [--service] [--load --concurrency N --duration 60s]  시나리오 파일 실행 (부하 모드)
  scenario stop <runId> <reportId>             실행 중인 부하 시나리오 중지
  archive ls|get <runId> [-o file]|import <runId>  Run 아카이브 관리
  replay <runId> <eventId>   기록된 이벤트 재전송
  mcp                   stdio MCP 서버 실행

공통 옵션:
  --set k=v             설정 변수 (반복 가능)
  --image svc=ref       서비스 이미지 덮어쓰기 (반복 가능)
  --virtual svc         서비스를 가상(simulate)으로 실행 (반복 가능)
  --only a,b            지정한 서비스만 실행
  --declare svc:+sel    호환성 선언 추가/제거 (svc:-sel)
  --baseline <name[@rev]>  up: 베이스라인으로 Run 시작 (--set K=V, --pin 과 함께 사용)
  --pin                 베이스라인 기록 이미지 ID 고정
  --ttl <기간>          extend: 연장할 기간 (예: 2h)
  --note <문구>         baseline push: 리비전 메모
  --force               확인 없이 강제 실행
  --token <pat>         개인 API 토큰
  --owners <a,b>        image owners: 소유자 이메일 목록
  --q <text>            image ls: 검색어
  --server <url>        Protocol Server URL (기본 http://localhost:4300)
  --json                JSON 출력
  -h, --help            도움말

종료 코드: 0 성공, 2 설정 오류, 3 준비 실패, 4 시작 실패, 5 서버 연결 불가, 6 인증/권한 오류, 7 쿼터/용량 초과, 8 단언 실패(assert)
`;

/** Maps an ApiError code to a CLI exit code. */
export function exitCodeFor(err) {
  const code = err?.code || '';
  if (err?.status === 401 || err?.status === 403 || code === 'unauthenticated' || code === 'forbidden' || code === 'csrf') return 6;
  if (code === 'quota-exceeded' || code === 'capacity-exceeded') return 7;
  if (code === 'server-unreachable') return 5;
  if (code === 'config-invalid') return 2;
  if (code === 'images-missing' || code.startsWith('metadata-') || code.startsWith('supported-version-')) return 3;
  if (code.startsWith('start-') || code.includes('start-failed') || code === 'health-timeout' || code === 'port-conflict') return 4;
  return 1;
}

export async function main(argv, io = {}) {
  const out = io.out || process.stdout;
  const err = io.err || process.stderr;
  const args = parseArgs(argv);
  if (args.errors.length) {
    err.write(`오류: ${args.errors.join('; ')}\n\n${USAGE}`);
    return 2;
  }
  if (args.options.help || !args.command) {
    (args.options.help ? out : err).write(USAGE);
    return args.options.help ? 0 : 2;
  }
  if (!COMMANDS.includes(args.command)) {
    err.write(`알 수 없는 명령: ${args.command}\n\n${USAGE}`);
    return 2;
  }
  const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'commands', `${args.command}.js`);
  if (!existsSync(file)) {
    err.write(`명령이 구현되지 않았습니다: ${args.command}\n`);
    return 1;
  }
  const api = io.api || createApi({ server: args.options.server });
  const ctx = { api, out, err, stdout: out, stderr: err, cwd: process.cwd(), env: process.env, loadConfigFile };
  try {
    const mod = await import(pathToFileURL(file).href);
    const code = await mod.run(args, ctx);
    return typeof code === 'number' ? code : 0;
  } catch (e) {
    if (e instanceof ApiError) {
      err.write(`오류 [${e.code}]: ${e.message}\n`);
      return exitCodeFor(e);
    }
    err.write(`오류: ${e?.message || e}\n`);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}
