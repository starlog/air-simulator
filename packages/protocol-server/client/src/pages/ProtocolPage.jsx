// One released version of a protocol, read only, from the catalog API: GET /api/sim/catalog/protocols/:ref/versions/:version
// and .../versions for the other versions. REST endpoints, JSON-RPC methods and WebSocket channels are drawn from the
// Designer's spec; what this page does not draw stays readable in the raw spec at the bottom.
import { useEffect, useState } from 'react';
import { getLanguage, useLang } from '../i18n.js';
import { getJSON } from '../api.js';
import { EmptyState, ErrorBanner } from '../components/ui.jsx';
import { protocolHref } from '../components/protocolStyle.js';
import './protocol.css';

const L = {
  ko: {
    loading: '불러오는 중…', notFound: '이 프로토콜 버전을 찾을 수 없습니다.', versions: '버전', current: '현재', notes: '릴리스 노트',
    servers: '서버', auth: '인증', authNone: '없음', endpoints: '엔드포인트', methods: '메서드', channels: '채널', models: '모델',
    paramStructure: '파라미터 구조', tags: '태그', parameters: '파라미터', requestBody: '요청 본문', responses: '응답', params: '파라미터',
    result: '결과', errors: '오류', reply: '응답 메시지', payload: '내용', notification: '알림(응답 없음)', required: '필수', noItems: '항목이 없습니다.',
    fromClient: '클라이언트 → 서버', fromServer: '서버 → 클라이언트', raw: '원본 스펙(JSON)', noFields: '필드 없음', code: '코드', message: '메시지',
    name: '이름', where: '위치', type: '타입', description: '설명',
  },
  en: {
    loading: 'Loading…', notFound: 'This protocol version was not found.', versions: 'Versions', current: 'current', notes: 'Release notes',
    servers: 'Servers', auth: 'Auth', authNone: 'None', endpoints: 'Endpoints', methods: 'Methods', channels: 'Channels', models: 'Models',
    paramStructure: 'Parameter structure', tags: 'Tags', parameters: 'Parameters', requestBody: 'Request body', responses: 'Responses', params: 'Parameters',
    result: 'Result', errors: 'Errors', reply: 'Reply', payload: 'Payload', notification: 'Notification (no response)', required: 'required', noItems: 'No items.',
    fromClient: 'Client → server', fromServer: 'Server → client', raw: 'Raw spec (JSON)', noFields: 'No fields', code: 'Code', message: 'Message',
    name: 'Name', where: 'In', type: 'Type', description: 'Description',
  },
};
const TYPE_LABEL = { rest: 'REST', jsonrpc: 'JSON-RPC', websocket: 'WebSocket', tcp: 'TCP' };

const enc = encodeURIComponent;
const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (v === null || v === undefined || typeof v === 'object' ? '' : String(v));

const scrollToModel = (name) => document.getElementById(`pr-model-${name}`)?.scrollIntoView?.({ block: 'center' });

/** Type of a schema as text; a model reference jumps to the model on this page. */
function TypeOf({ schema }) {
  const s = schema || {};
  if (s.type === 'ref') {
    return <button type="button" className="pr-ref" data-testid="pr-ref" onClick={() => scrollToModel(str(s.ref))}>{str(s.ref)}</button>;
  }
  if (s.type === 'array') return <><TypeOf schema={s.items} />[]</>;
  return <>{str(s.type) || '—'}{s.format ? ` (${str(s.format)})` : ''}</>;
}

/** The facts of a schema after its type: enum values and the example. */
function Facts({ schema }) {
  const s = schema || {};
  return (
    <>
      {arr(s.enum).length > 0 && <span className="pr-enum mono"> {arr(s.enum).map(str).join(' | ')}</span>}
      {s.example !== undefined && s.example !== null && typeof s.example !== 'object' && <span className="muted mono"> e.g. {str(s.example)}</span>}
    </>
  );
}

/** Fields of an object, nested objects (also inside arrays) below their field. */
function Fields({ schema, l }) {
  const props = arr(schema?.properties);
  if (!props.length) return <div className="muted">{l.noFields}</div>;
  return (
    <ul className="pr-fields">
      {props.map((f, i) => {
        const inner = f.schema?.type === 'array' ? f.schema.items : f.schema;
        return (
          <li key={str(f.id) || i}>
            <span className="mono pr-field-name">{str(f.name)}</span>
            {f.required ? <span className="pr-req" title={l.required}>*</span> : null}
            <span className="pr-field-type mono"> <TypeOf schema={f.schema} /></span>
            <Facts schema={inner} />
            {f.description ? <span className="muted"> {str(f.description)}</span> : null}
            {inner?.type === 'object' ? <Fields schema={inner} l={l} /> : null}
          </li>
        );
      })}
    </ul>
  );
}

/** A schema of its own: the fields of an object, else its type. */
function Schema({ schema, l }) {
  if (!schema) return <div className="muted">{l.noFields}</div>;
  if (schema.type === 'object') return <Fields schema={schema} l={l} />;
  const inner = schema.type === 'array' ? schema.items : null;
  return (
    <div className="mono">
      <TypeOf schema={schema} />
      <Facts schema={schema} />
      {inner?.type === 'object' ? <Fields schema={inner} l={l} /> : null}
    </div>
  );
}

function Part({ title, children }) {
  return (
    <div className="pr-part">
      <h4>{title}</h4>
      {children}
    </div>
  );
}

/** One operation: `head` always shows, the details open on click. */
function Item({ head, summary, testId, children }) {
  return (
    <details className="pr-item" data-testid={testId}>
      <summary>
        {head}
        {summary ? <span className="pr-item-summary muted"> {summary}</span> : null}
      </summary>
      <div className="pr-item-body">{children}</div>
    </details>
  );
}

function Endpoint({ ep, l }) {
  const params = arr(ep.parameters);
  return (
    <Item
      testId="pr-endpoint"
      head={<><span className={`pr-method pr-method-${str(ep.method).toLowerCase()}`}>{str(ep.method)}</span><span className="mono pr-item-name">{str(ep.path)}</span></>}
      summary={str(ep.summary)}
    >
      {ep.description ? <p>{str(ep.description)}</p> : null}
      {params.length > 0 && (
        <Part title={l.parameters}>
          <ul className="pr-fields">
            {params.map((p, i) => (
              <li key={str(p.id) || i}>
                <span className="mono pr-field-name">{str(p.name)}</span>
                {p.required ? <span className="pr-req" title={l.required}>*</span> : null}
                <span className="pr-field-type mono"> <TypeOf schema={p.schema} /></span>
                <span className="muted"> {str(p.in)}</span>
                {p.description ? <span className="muted"> {str(p.description)}</span> : null}
              </li>
            ))}
          </ul>
        </Part>
      )}
      {ep.requestBody ? (
        <Part title={`${l.requestBody} · ${str(ep.requestBody.contentType)}`}>
          <Schema schema={ep.requestBody.schema} l={l} />
        </Part>
      ) : null}
      {arr(ep.responses).length > 0 && (
        <Part title={l.responses}>
          {arr(ep.responses).map((res, i) => (
            <div className="pr-response" key={str(res.id) || i}>
              <span className="pr-status mono">{str(res.status)}</span>{str(res.description) !== str(res.status) ? <span className="muted"> {str(res.description)}</span> : null}
              <Schema schema={res.schema} l={l} />
            </div>
          ))}
        </Part>
      )}
    </Item>
  );
}

function Method({ m, l }) {
  const params = arr(m.params);
  return (
    <Item testId="pr-method" head={<span className="mono pr-item-name">{str(m.name)}</span>} summary={str(m.summary)}>
      {m.description ? <p>{str(m.description)}</p> : null}
      {m.notification ? <p className="muted">{l.notification}</p> : null}
      <Part title={l.params}>
        {params.length ? (
          <ul className="pr-fields">
            {params.map((p, i) => (
              <li key={str(p.id) || i}>
                <span className="mono pr-field-name">{str(p.name)}</span>
                {p.required ? <span className="pr-req" title={l.required}>*</span> : null}
                <span className="pr-field-type mono"> <TypeOf schema={p.schema} /></span>
                <Facts schema={p.schema} />
                {p.description ? <span className="muted"> {str(p.description)}</span> : null}
              </li>
            ))}
          </ul>
        ) : <div className="muted">{l.noFields}</div>}
      </Part>
      {m.result ? <Part title={l.result}><Schema schema={m.result.schema} l={l} /></Part> : null}
      {arr(m.errors).length > 0 && (
        <Part title={l.errors}>
          <ul className="pr-fields">
            {arr(m.errors).map((e, i) => (
              <li key={str(e.id) || i}><span className="pr-status mono">{str(e.code)}</span> {str(e.message)}</li>
            ))}
          </ul>
        </Part>
      )}
    </Item>
  );
}

function Channel({ ch, l }) {
  return (
    <div className="pr-channel" data-testid="pr-channel">
      <h3 className="mono">{str(ch.address)}</h3>
      {ch.description ? <p className="muted">{str(ch.description)}</p> : null}
      {arr(ch.messages).map((m, i) => (
        <Item
          key={str(m.id) || i}
          testId="pr-message"
          head={<><span className={`pr-dir pr-dir-${str(m.direction)}`}>{m.direction === 'client' ? l.fromClient : l.fromServer}</span><span className="mono pr-item-name">{str(m.name)}</span></>}
          summary={str(m.summary)}
        >
          {m.description ? <p>{str(m.description)}</p> : null}
          {m.reply ? <p><span className="muted">{l.reply}:</span> <span className="mono">{str(m.reply)}</span></p> : null}
          <Part title={l.payload}><Schema schema={m.payload} l={l} /></Part>
        </Item>
      ))}
    </div>
  );
}

export default function ProtocolPage({ protocolRef, version }) {
  useLang();
  const l = L[getLanguage()] || L.ko;
  const [doc, setDoc] = useState(null);
  const [versions, setVersions] = useState([]);
  const [error, setError] = useState(null);

  useEffect(() => {
    let alive = true;
    setDoc(null);
    setError(null);
    getJSON(`/catalog/protocols/${enc(protocolRef)}/versions/${enc(version)}`)
      .then((r) => alive && setDoc(r))
      .catch((e) => alive && setError(e));
    getJSON(`/catalog/protocols/${enc(protocolRef)}/versions`)
      .then((r) => alive && setVersions(arr(r)))
      .catch(() => {}); // the version list is optional on this page
    return () => {
      alive = false;
    };
  }, [protocolRef, version]);

  if (error) return error.status === 404 ? <EmptyState title={l.notFound} /> : <ErrorBanner error={error} />;
  if (!doc) return <p className="muted">{l.loading}</p>;

  const spec = doc.spec || {};
  const endpoints = arr(spec.endpoints);
  const methods = arr(spec.methods);
  const channels = arr(spec.channels);
  const models = arr(spec.models);
  const notes = str(versions.find((v) => str(v.version) === str(doc.version))?.notes);
  const empty = !endpoints.length && !methods.length && !channels.length;
  return (
    <div className="pr-page" data-testid="protocol-page">
      <header className="pr-head">
        <h1 className="page-title">{str(doc.name)}</h1>
        <span className="badge">{TYPE_LABEL[doc.type] || str(doc.type)}</span>
        <span className="pr-version mono" data-testid="pr-version">{str(doc.version)}</span>
      </header>
      {doc.description ? <p className="muted">{str(doc.description)}</p> : null}
      {versions.length > 0 && (
        <nav className="pr-versions" data-testid="pr-versions" aria-label={l.versions}>
          <span className="muted">{l.versions}</span>
          {versions.map((v) => (
            str(v.version) === str(doc.version)
              ? <b className="mono" key={str(v.version)} aria-current="page">{str(v.version)}</b>
              : <a className="mono" key={str(v.version)} href={protocolHref(protocolRef, str(v.version))}>{str(v.version)}</a>
          ))}
          {notes ? <span className="muted" data-testid="pr-notes">{l.notes}: {notes}</span> : null}
        </nav>
      )}
      <dl className="pr-facts">
        {arr(spec.servers).length > 0 && (
          <div><dt>{l.servers}</dt><dd>{arr(spec.servers).map((x, i) => <div className="mono" key={str(x.id) || i}>{str(x.url)}</div>)}</dd></div>
        )}
        {spec.auth ? <div><dt>{l.auth}</dt><dd>{spec.auth.type === 'none' ? l.authNone : str(spec.auth.type)}</dd></div> : null}
        {spec.paramStructure ? <div><dt>{l.paramStructure}</dt><dd className="mono">{str(spec.paramStructure)}</dd></div> : null}
      </dl>

      {endpoints.length > 0 && (
        <section><h2>{l.endpoints} <span className="muted">{endpoints.length}</span></h2>{endpoints.map((ep, i) => <Endpoint key={str(ep.id) || i} ep={ep} l={l} />)}</section>
      )}
      {methods.length > 0 && (
        <section><h2>{l.methods} <span className="muted">{methods.length}</span></h2>{methods.map((m, i) => <Method key={str(m.id) || i} m={m} l={l} />)}</section>
      )}
      {channels.length > 0 && (
        <section><h2>{l.channels} <span className="muted">{channels.length}</span></h2>{channels.map((ch, i) => <Channel key={str(ch.id) || i} ch={ch} l={l} />)}</section>
      )}
      {empty ? <p className="muted">{l.noItems}</p> : null}
      {models.length > 0 && (
        <section>
          <h2>{l.models} <span className="muted">{models.length}</span></h2>
          {models.map((m, i) => (
            <div className="pr-model" id={`pr-model-${str(m.name)}`} data-testid="pr-model" key={str(m.id) || i}>
              <h3 className="mono">{str(m.name)}</h3>
              {m.description ? <p className="muted">{str(m.description)}</p> : null}
              <Schema schema={m.schema} l={l} />
            </div>
          ))}
        </section>
      )}
      <details className="pr-raw">
        <summary>{l.raw}</summary>
        <pre className="mono" data-testid="pr-raw">{JSON.stringify(spec, null, 2)}</pre>
      </details>
    </div>
  );
}
