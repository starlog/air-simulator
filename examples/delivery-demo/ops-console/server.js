// ops-console: operator web console written against the 1.1.0 protocols. Talks REST to order-api, JSON-RPC to
// payment-rpc and keeps a WebSocket open to tracker-gw. Every result shows the x-air-decision of the call.
import http from 'node:http';

const PORT = Number(process.env.PORT || 3000);
const ORDER_URL = (process.env.ORDER_URL || 'http://order-api:8080').replace(/\/+$/, '');
const PAYMENT_URL = process.env.PAYMENT_URL || 'http://payment-rpc:7000/rpc';
const TRACKER_URL = (process.env.TRACKER_URL || 'ws://tracker-gw:9000').replace(/\/+$/, '');
const AUTO_TRAFFIC_MS = Number(process.env.AUTO_TRAFFIC_MS || 0);

const activity = []; // newest first
const wsMessages = [];
let wsState = 'connecting';

function log(entry) {
  activity.unshift({ at: new Date().toISOString().slice(11, 19), ...entry });
  activity.length = Math.min(activity.length, 30);
}

async function call(label, url, method, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* raw */ }
  const entry = { label, status: res.status, decision: res.headers.get('x-air-decision') || '-', data };
  log(entry);
  return entry;
}

const orderApi = (label, path, method, body) => call(label, `${ORDER_URL}/api${path}`, method, body);
const rpc = (label, payload) => call(label, PAYMENT_URL, 'POST', payload);

function connectTracker() {
  const ws = new WebSocket(`${TRACKER_URL}/ws/deliveries/d-100`);
  ws.onopen = () => { wsState = 'open'; ws.send(JSON.stringify({ type: 'watch', data: { deliveryId: 'd-100' } })); };
  ws.onmessage = (ev) => {
    let msg = {};
    try { msg = JSON.parse(ev.data); } catch { /* ignore */ }
    wsMessages.unshift({ at: new Date().toISOString().slice(11, 19), type: msg.type, data: msg.data });
    wsMessages.length = Math.min(wsMessages.length, 15);
  };
  ws.onclose = () => { wsState = 'closed'; setTimeout(connectTracker, 2000); };
  ws.onerror = () => {};
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>ops-console</title>
<style>
body{font-family:system-ui;margin:1.5em;color:#222}h1{margin:0 0 .2em}h2{font-size:1.05em;margin:1.2em 0 .4em}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:1.5em}button{padding:.35em .8em;margin-right:.4em;cursor:pointer}
table{border-collapse:collapse;width:100%;font-size:.88em}td,th{text-align:left;padding:.25em .5em;border-bottom:1px solid #e3e3e3}
pre{margin:0;white-space:pre-wrap;font-size:.8em}.bypass{color:#1a7f37}.simulate{color:#8250df}.reject{color:#cf222e}.tag{font-weight:600}
.proto{font-size:.75em;background:#eef;border-radius:4px;padding:.05em .4em;margin-left:.3em}
</style>
<h1>배달 운영 콘솔 (ops-console)</h1>
<p>버튼을 누르면 REST, JSON-RPC 호출이 AIR Simulator 프록시를 거칩니다. <b>bypass</b> = 실제 서버 응답, <b>simulate</b> = 프록시가 1.1.0 스키마로 대신 응답.</p>
<div class="grid"><div>
<h2>주문 <span class="proto">REST · Order API</span></h2>
<button onclick="act('order')">새 주문 (order-api → payment-rpc)</button>
<button onclick="act('list')">주문 목록</button>
<button onclick="act('cancel')">최근 주문 취소 (1.1.0)</button>
<h2>결제 <span class="proto">JSON-RPC · Payment RPC</span></h2>
<button onclick="act('status')">최근 결제 상태</button>
<button onclick="act('refund')">환불 (1.1.0)</button>
<button onclick="act('batch')">배치: 상태 + 환불</button>
<h2>활동 기록</h2><table id="log"></table>
</div><div>
<h2>배달 d-100 실시간 <span class="proto">WebSocket · Delivery Tracker</span> <small id="ws"></small></h2>
<table id="msgs"></table>
<p><small><b>statusChanged</b>는 실제 tracker-gw가, <b>etaUpdated</b>는 (1.1.0 추가, 서버 미구현) 프록시가 5초마다 합성해서 보냅니다.</small></p>
</div></div>
<script>
const esc=s=>String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
async function act(a){await fetch('/act/'+a,{method:'POST'});refresh()}
async function refresh(){const s=await (await fetch('/state')).json();
document.getElementById('ws').textContent='('+s.wsState+')';
document.getElementById('log').innerHTML='<tr><th>시각</th><th>호출</th><th>HTTP</th><th>판정</th><th>응답</th></tr>'+s.activity.map(e=>'<tr><td>'+e.at+'</td><td>'+esc(e.label)+'</td><td>'+e.status+'</td><td class="tag '+esc(e.decision.split(',')[0])+'">'+esc(e.decision)+'</td><td><pre>'+esc(JSON.stringify(e.data))+'</pre></td></tr>').join('');
document.getElementById('msgs').innerHTML='<tr><th>시각</th><th>메시지</th><th>내용</th></tr>'+s.wsMessages.map(m=>'<tr><td>'+m.at+'</td><td class="tag">'+esc(m.type)+'</td><td><pre>'+esc(JSON.stringify(m.data))+'</pre></td></tr>').join('');}
refresh();setInterval(refresh,2000);
</script>`;

const lastOrder = () => activity.find((e) => e.label === '새 주문' && e.data?.id)?.data;

async function perform(action) {
  const o = lastOrder();
  if (action === 'order') return orderApi('새 주문', '/orders', 'POST', { item: 'Coffee beans', quantity: 2, amount: 12000 });
  if (action === 'list') return orderApi('주문 목록', '/orders', 'GET');
  if (action === 'cancel') return orderApi('주문 취소', `/orders/${o?.id || 'ord-0'}/cancel`, 'POST', { reason: 'customer request' });
  if (action === 'status') return rpc('payment.status', { jsonrpc: '2.0', id: 1, method: 'payment.status', params: { paymentId: o?.paymentId || 'pay-0' } });
  if (action === 'refund') return rpc('payment.refund', { jsonrpc: '2.0', id: 2, method: 'payment.refund', params: { paymentId: o?.paymentId || 'pay-0', amount: 12000 } });
  if (action === 'batch') {
    return rpc('배치(status+refund)', [
      { jsonrpc: '2.0', id: 3, method: 'payment.status', params: { paymentId: o?.paymentId || 'pay-0' } },
      { jsonrpc: '2.0', id: 4, method: 'payment.refund', params: { paymentId: o?.paymentId || 'pay-0', amount: 1000 } },
    ]);
  }
  return null;
}

http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://local');
  try {
    if (pathname === '/health') { res.writeHead(200).end('ok'); return; }
    if (pathname === '/state') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ activity, wsMessages, wsState }));
      return;
    }
    const m = /^\/act\/(\w+)$/.exec(pathname);
    if (req.method === 'POST' && m) {
      const out = await perform(m[1]);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      return;
    }
    if (pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE); return; }
    res.writeHead(404).end();
  } catch (err) {
    log({ label: `오류: ${pathname}`, status: 0, decision: '-', data: err.message });
    res.writeHead(502).end(err.message);
  }
}).listen(PORT, () => console.log(`ops-console listening on :${PORT}`));

connectTracker();
if (AUTO_TRAFFIC_MS > 0) {
  let n = 0;
  setInterval(() => {
    n += 1;
    const action = n % 6 === 0 ? 'cancel' : n % 3 === 0 ? 'batch' : n % 2 === 0 ? 'order' : 'list';
    perform(action).catch(() => {});
  }, AUTO_TRAFFIC_MS);
}
