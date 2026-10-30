// Help dialog of the New Run editor: what the config is, how to write it, and the URLs to give an AI assistant.
// The full reference is server/docs/run-config.md, served at DOC_PATH.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getLanguage, useLang } from '../i18n.js';
import { CopyButton } from './ui.jsx';
import './run-config-help.css';

const DOC_PATH = '/api/sim/docs/run-config.md';
const SCHEMA_PATH = '/api/sim/docs/run-config.schema.json';

/** Smallest config that shows the parts: a server with a protocol, a client that calls it. */
export const MINIMAL_EXAMPLE = `apiVersion: airsim/v1
name: my-platform
protocols:
  - ref: Inventory API      # exact name in Protocol Designer
    version: 1.1.0          # the version to behave as (T)
services:
  - id: inventory-api       # also its network name
    image: demo/inventory-api:1.0.0
    serves:
      - protocol: Inventory API
        port: 8080
        systemPaths: [/health]
    healthcheck:
      http: { port: 8080, path: /health }
  - id: order-web
    image: demo/order-web:1.0.0
    serves:
      - protocol: http
        port: 3000
    env:
      INVENTORY_URL: http://inventory-api:8080
    expose:
      - port: 3000
    consumes: [inventory-api]
    dependsOn:
      - { service: inventory-api, condition: healthy }
`;

const L = {
  ko: {
    title: 'Run 설정 작성 방법', close: '닫기',
    whatTitle: '무엇을 입력하나요',
    what: '이 편집기에는 Dockerfile이 아니라 Run 설정 YAML을 넣습니다. 이미 빌드된 이미지를 어떤 프로토콜 버전으로, 어떻게 연결해 띄울지 적는 파일로, Docker Compose 파일과 비슷합니다.',
    stepsTitle: '작성 순서',
    steps: [
      ['이미지 빌드', 'docker build로 이미지를 만듭니다. 설정은 이미지를 빌드하지 않습니다. 라벨로 구현한 프로토콜 버전(S)을 선언합니다.'],
      ['프로토콜 릴리스', 'Protocol Designer에서 프로토콜을 릴리스합니다. 설정에는 그 이름을 정확히 씁니다.'],
      ['설정 작성', '아래 예제처럼 프로토콜 목표 버전(T)과 서비스를 적습니다. 이미지가 아직 없는 서비스는 image 대신 virtual: true를 씁니다.'],
      ['확인 후 시작', '검증 → 계획 미리보기 → 시작 순서로 진행합니다. 계획 미리보기에서 호출별 판정을 볼 수 있습니다.'],
    ],
    exampleTitle: '최소 예제', useExample: '편집기에 넣기', example: '현재 편집기 내용을 이 예제로 바꿉니다.',
    fieldsTitle: '자주 쓰는 필드', field: '필드', meaning: '의미',
    fields: [
      ['protocols', '프로토콜 이름(ref)과 목표 버전(version, T)'],
      ['services[].id', '서비스 이름. 다른 서비스는 이 이름과 포트로 호출합니다'],
      ['services[].image', '이미 빌드된 이미지. virtual: true이면 필요 없습니다'],
      ['services[].serves', '프로토콜 이름과 컨테이너 포트. 프로토콜이 없으면 http 또는 tcp'],
      ['services[].healthcheck', '준비 확인. http 또는 tcp'],
      ['services[].consumes', '호출하는 서비스. 토폴로지의 예상 연결이 됩니다'],
      ['services[].dependsOn', '시작 순서. condition은 started 또는 healthy'],
      ['services[].expose', '호스트에서 접속할 URL을 만듭니다'],
      ['services[].simulation', '시뮬레이션 정책, 고정 응답(stubs), WebSocket 푸시(triggers)'],
    ],
    aiTitle: 'AI에게 맡기기',
    ai: '아래 문서에는 모든 필드와 규칙, 예제가 있습니다. URL이나 문서 내용을 AI에게 주고 시스템 구성을 설명하면 설정을 작성해 줍니다.',
    docUrl: '설정 문서', schemaUrl: 'JSON Schema', open: '열기', copyUrl: 'URL 복사', copyDoc: '문서 전체 복사', copyPrompt: '요청문 복사',
    note: 'AI가 이 서버 주소에 접속할 수 없으면(localhost 등) URL 대신 "문서 전체 복사"를 쓰세요.',
    prompt: (url) => `다음 문서를 읽고 AIR Simulator Run 설정 YAML을 작성해 줘.\n문서: ${url}\n\n내 시스템:\n- 서비스와 이미지, 포트:\n- 서비스 간 호출 관계:\n- 프로토콜 이름과 목표 버전:\n- 이미지가 구현한 버전:\n`,
  },
  en: {
    title: 'How to write a Run config', close: 'Close',
    whatTitle: 'What goes here',
    what: 'This editor takes a Run config in YAML, not a Dockerfile. Much like a Docker Compose file, it says which already built images to start, how they connect, and which protocol version they should behave as.',
    stepsTitle: 'Steps',
    steps: [
      ['Build the images', 'Use docker build; a config does not build anything. Declare the protocol version the image implements (S) with labels.'],
      ['Release the protocols', 'Release them in Protocol Designer, and use their exact names in the config.'],
      ['Write the config', 'List the target protocol versions (T) and the services, as in the example. For a service with no image yet, use virtual: true instead of image.'],
      ['Check and start', 'Validate, then Preview plan, then Start. The plan preview shows the decision for each operation.'],
    ],
    exampleTitle: 'Minimal example', useExample: 'Put in editor', example: 'Replaces what is in the editor with this example.',
    fieldsTitle: 'Common fields', field: 'Field', meaning: 'Meaning',
    fields: [
      ['protocols', 'Protocol name (ref) and target version (version, T)'],
      ['services[].id', 'Service name. Other services call it by this name and port'],
      ['services[].image', 'An already built image. Not needed with virtual: true'],
      ['services[].serves', 'Protocol name and container port. Without a protocol: http or tcp'],
      ['services[].healthcheck', 'Readiness check: http or tcp'],
      ['services[].consumes', 'Services it calls. They become the expected links in the topology'],
      ['services[].dependsOn', 'Start order. condition is started or healthy'],
      ['services[].expose', 'Gives a URL on the host'],
      ['services[].simulation', 'Simulation policies, fixed answers (stubs), WebSocket pushes (triggers)'],
    ],
    aiTitle: 'Let an AI write it',
    ai: 'The document below has every field, the rules and examples. Give an AI the URL or the text, describe your system, and it can write the config.',
    docUrl: 'Config document', schemaUrl: 'JSON Schema', open: 'Open', copyUrl: 'Copy URL', copyDoc: 'Copy whole document', copyPrompt: 'Copy prompt',
    note: 'If the AI cannot reach this server (localhost, for example), use "Copy whole document" instead of the URL.',
    prompt: (url) => `Read this document and write an AIR Simulator Run config in YAML.\nDocument: ${url}\n\nMy system:\n- Services, images and ports:\n- Which service calls which:\n- Protocol names and target versions:\n- Versions the images implement:\n`,
  },
};

function LinkRow({ label, url, l, children }) {
  return (
    <div className="rch-link">
      <span className="rch-link-label">{label}</span>
      <a className="mono" href={url} target="_blank" rel="noopener noreferrer" data-testid="rch-url">{url}</a>
      <span className="rch-link-actions">
        <CopyButton text={url} label={l.copyUrl} />
        {children}
      </span>
    </div>
  );
}

export function RunConfigHelp({ onClose, onUseExample }) {
  useLang();
  const l = L[getLanguage()] || L.ko;
  const dialog = useRef(null);
  // Loaded up front: the clipboard needs the text in the click itself.
  const [docText, setDocText] = useState('');
  const origin = globalThis.location?.origin ?? '';
  const docUrl = `${origin}${DOC_PATH}`;
  const schemaUrl = `${origin}${SCHEMA_PATH}`;

  useEffect(() => {
    let alive = true;
    fetch(DOC_PATH)
      .then((res) => (res.ok ? res.text() : ''))
      .then((text) => alive && setDocText(text))
      .catch(() => {}); // the URL still works, only this button stays away
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const before = document.activeElement;
    dialog.current?.focus();
    const onKey = (ev) => {
      if (ev.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      before?.focus?.();
    };
  }, [onClose]);

  return createPortal(
    <div className="rch-backdrop" onClick={(ev) => { if (ev.target === ev.currentTarget) onClose(); }}>
      <div className="rch-dialog" role="dialog" aria-modal="true" aria-labelledby="rch-title" tabIndex={-1} ref={dialog} data-testid="run-config-help">
        <header className="rch-head">
          <h2 id="rch-title">{l.title}</h2>
          <button type="button" className="rch-x" aria-label={l.close} title={l.close} onClick={onClose}>✕</button>
        </header>
        <div className="rch-body">
          <section>
            <h3>{l.whatTitle}</h3>
            <p>{l.what}</p>
          </section>
          <section>
            <h3>{l.stepsTitle}</h3>
            <ol className="rch-steps">
              {l.steps.map(([name, text]) => <li key={name}><b>{name}</b>: {text}</li>)}
            </ol>
          </section>
          <section data-testid="rch-ai">
            <h3>{l.aiTitle}</h3>
            <p>{l.ai}</p>
            <LinkRow label={l.docUrl} url={docUrl} l={l}>
              {docText ? <CopyButton text={docText} label={l.copyDoc} /> : null}
              <CopyButton text={l.prompt(docUrl)} label={l.copyPrompt} />
            </LinkRow>
            <LinkRow label={l.schemaUrl} url={schemaUrl} l={l} />
            <p className="muted rch-note">{l.note}</p>
          </section>
          <section>
            <div className="rch-example-head">
              <h3>{l.exampleTitle}</h3>
              <span className="rch-link-actions">
                <CopyButton text={MINIMAL_EXAMPLE} />
                <button type="button" className="btn btn-sm" title={l.example} onClick={() => onUseExample(MINIMAL_EXAMPLE)}>{l.useExample}</button>
              </span>
            </div>
            <pre className="rch-example mono" data-testid="rch-example">{MINIMAL_EXAMPLE}</pre>
          </section>
          <section>
            <h3>{l.fieldsTitle}</h3>
            <table className="rch-fields">
              <thead><tr><th>{l.field}</th><th>{l.meaning}</th></tr></thead>
              <tbody>
                {l.fields.map(([name, text]) => <tr key={name}><td className="mono">{name}</td><td>{text}</td></tr>)}
              </tbody>
            </table>
          </section>
        </div>
        <footer className="rch-foot">
          <button type="button" className="btn" onClick={onClose}>{l.close}</button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
