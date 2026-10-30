// One program for all ten demo platforms; SERVICE selects the role. Each role implements only the protocol version
// its image label declares (see build.sh), and calls the other platforms by name, through its AIR Simulator proxy.
import http from 'node:http';
import { WebSocketServer } from 'ws';

const SERVICE = process.env.SERVICE;
const PORT = Number(process.env.PORT);
const URLS = {
  gateway: 'http://gateway:8080/api',
  catalog: 'http://catalog:8081/api',
  orders: 'http://orders:8082/api',
  dispatch: 'http://dispatch:8083/api',
  payment: 'http://payment:7001/rpc',
  ledger: 'http://ledger:7002/rpc',
  inventory: 'http://inventory:7003/rpc',
  courier: 'ws://courier-gw:9001/ws',
  notify: 'ws://notify-gw:9002/ws',
};

const log = (...a) => console.log(new Date().toISOString(), ...a);
const traceOf = (req) => req?.headers?.['x-air-trace-id'];

/** REST call; forwards the trace id so that one user action is one trace. */
async function call(method, url, body, trace) {
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(trace ? { 'x-air-trace-id': trace } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* raw */ }
  return { status: res.status, decision: res.headers.get('x-air-decision') || '-', data };
}

let rpcId = 0;
async function rpc(url, method, params, trace) {
  const out = await call('POST', url, { jsonrpc: '2.0', id: ++rpcId, method, params }, trace);
  if (out.data?.error) throw new Error(`${method}: ${out.data.error.message}`);
  return out.data?.result;
}

/** JSON-RPC batch: the proxy decides per element. */
async function rpcBatch(url, calls, trace) {
  const body = calls.map(([method, params]) => ({ jsonrpc: '2.0', id: ++rpcId, method, params }));
  const out = await call('POST', url, body, trace);
  return (Array.isArray(out.data) ? out.data : []).map((r) => r.result);
}

/** Keeps one WebSocket open; `request` resolves with the first frame of the reply type. */
function wsClient(url, onOpen, onMessage) {
  let ws;
  const waiting = [];
  const client = {
    state: 'connecting',
    send: (type, data) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type, data })),
    request(type, data, replyType, ms = 5000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${replyType} reply`)), ms);
        waiting.push({ replyType, resolve: (d) => { clearTimeout(timer); resolve(d); } });
        if (ws?.readyState !== WebSocket.OPEN) reject(new Error('websocket not open'));
        else client.send(type, data);
      });
    },
  };
  const connect = () => {
    ws = new WebSocket(url);
    ws.onopen = () => { client.state = 'open'; onOpen?.(client); };
    ws.onmessage = (ev) => {
      let m = {};
      try { m = JSON.parse(ev.data); } catch { return; }
      const i = waiting.findIndex((w) => w.replyType === m.type);
      if (i >= 0) waiting.splice(i, 1)[0].resolve(m.data);
      onMessage?.(m);
    };
    ws.onclose = () => { client.state = 'closed'; setTimeout(connect, 2000); };
    ws.onerror = () => {};
  };
  connect();
  return client;
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  let raw = '';
  for await (const c of req) raw += c;
  return raw ? JSON.parse(raw) : {};
}
const notFound = (res, msg = 'not found') => send(res, 404, { code: 'not_found', message: msg });

/** REST role: routes = [[method, /regex/, handler(req, res, match)]]. */
function restServer(routes) {
  return http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/health') return send(res, 200, { ok: true });
    log(req.method, pathname);
    try {
      for (const [method, re, handler] of routes) {
        const m = req.method === method && re.exec(pathname);
        if (m) return await handler(req, res, m);
      }
      return notFound(res, `${req.method} ${pathname} is not implemented by ${SERVICE}`);
    } catch (err) {
      log('error', err.message);
      return send(res, 502, { code: 'upstream_failed', message: err.message });
    }
  });
}

/** JSON-RPC role: methods = { name(params, trace) }. */
function rpcServer(methods) {
  return http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/health') return send(res, 200, { ok: true });
    if (req.method !== 'POST' || pathname !== '/rpc') return notFound(res);
    const body = await readJson(req);
    const one = async ({ id, method, params = {} }) => {
      log(method);
      if (!methods[method]) return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
      try {
        return { jsonrpc: '2.0', id, result: await methods[method](params, traceOf(req)) };
      } catch (err) {
        return { jsonrpc: '2.0', id, error: { code: -32000, message: err.message } };
      }
    };
    return send(res, 200, Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body));
  });
}

/** WebSocket role: path pattern and onConnection(ws, reply, param). */
function wsServer(re, onConnection) {
  const server = http.createServer((req, res) => {
    if (new URL(req.url, 'http://x').pathname === '/health') return send(res, 200, { ok: true });
    return notFound(res);
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const m = re.exec(new URL(req.url, 'http://x').pathname);
    if (!m) { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, (type, data) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type, data })), m[1]));
  });
  return server;
}

const ROLES = {
  // ── REST ──────────────────────────────────────────────────────────────────
  gateway() {
    return restServer([
      ['GET', /^\/api\/products$/, async (req, res) => { const r = await call('GET', `${URLS.catalog}/products`, null, traceOf(req)); send(res, r.status, r.data); }],
      ['POST', /^\/api\/checkout$/, async (req, res) => {
        const trace = traceOf(req);
        const b = await readJson(req);
        const p = await call('GET', `${URLS.catalog}/products/${b.productId}`, null, trace);
        if (p.status !== 200) return send(res, 502, { code: 'catalog_failed', message: `catalog answered ${p.status}` });
        const o = await call('POST', `${URLS.orders}/orders`, { productId: b.productId, quantity: b.quantity, amount: p.data.price * b.quantity, customerId: b.customerId }, trace);
        if (o.status !== 201) return send(res, 502, { code: 'order_failed', message: `orders answered ${o.status}` });
        return send(res, 201, { orderId: o.data.id, status: 'confirmed', amount: o.data.amount, paymentId: o.data.paymentId, dispatchId: o.data.dispatchId });
      }],
      ['POST', /^\/api\/cancellations$/, async (req, res) => {
        const b = await readJson(req);
        const r = await call('POST', `${URLS.orders}/orders/${b.orderId}/cancel`, { orderId: b.orderId, reason: b.reason }, traceOf(req));
        send(res, r.status, r.data);
      }],
      ['POST', /^\/api\/refunds$/, async (req, res) => {
        const b = await readJson(req);
        const r = await rpc(URLS.payment, 'payment.refund', { paymentId: b.paymentId, amount: b.amount }, traceOf(req));
        send(res, 200, r);
      }],
      ['GET', /^\/api\/deliveries\/([^/]+)\/eta$/, async (req, res, m) => { const r = await call('GET', `${URLS.dispatch}/dispatches/${m[1]}/eta`, null, traceOf(req)); send(res, r.status, r.data); }],
      ['GET', /^\/api\/products\/([^/]+)\/forecast$/, async (req, res, m) => { const r = await call('GET', `${URLS.catalog}/products/${m[1]}/forecast`, null, traceOf(req)); send(res, r.status, r.data); }],
    ]);
  },
  catalog() {
    const PRODUCTS = [{ id: 'p-100', name: 'Bibimbap', price: 12000 }, { id: 'p-200', name: 'Tteokbokki', price: 9000 }, { id: 'p-300', name: 'Kimbap', price: 5000 }];
    const withStock = async (p, trace) => ({ ...p, stock: (await rpc(URLS.inventory, 'inventory.stock', { productId: p.id }, trace)).available });
    return restServer([
      ['GET', /^\/api\/products$/, async (req, res) => send(res, 200, await Promise.all(PRODUCTS.map((p) => withStock(p, traceOf(req)))))],
      ['GET', /^\/api\/products\/([^/]+)$/, async (req, res, m) => {
        const p = PRODUCTS.find((x) => x.id === m[1]);
        return p ? send(res, 200, await withStock(p, traceOf(req))) : notFound(res);
      }],
      // Catalog implements 1.1.0 completely: these two are real.
      ['GET', /^\/api\/products\/([^/]+)\/reviews$/, async (req, res, m) => send(res, 200, [{ productId: m[1], stars: 5, comment: 'delicious' }])],
      ['GET', /^\/api\/products\/([^/]+)\/forecast$/, async (req, res, m) => {
        const f = await rpc(URLS.inventory, 'inventory.forecast', { productId: m[1] }, traceOf(req));
        send(res, 200, { productId: m[1], nextWeekDemand: f.nextWeekDemand });
      }],
    ]);
  },
  orders() {
    const orders = [];
    let seq = 1000;
    const hub = wsClient(`${URLS.notify}/topics/orders`, (c) => c.send('subscribe', { clientId: 'orders' }));
    return restServer([
      ['GET', /^\/api\/orders$/, async (req, res) => send(res, 200, orders)],
      ['GET', /^\/api\/orders\/([^/]+)$/, async (req, res, m) => { const o = orders.find((x) => x.id === m[1]); return o ? send(res, 200, o) : notFound(res); }],
      ['POST', /^\/api\/orders$/, async (req, res) => {
        const trace = traceOf(req);
        const b = await readJson(req);
        const id = `ord-${++seq}`;
        // Batch: the stock check and the reservation travel together.
        await rpcBatch(URLS.inventory, [['inventory.stock', { productId: b.productId }], ['inventory.reserve', { productId: b.productId, quantity: b.quantity }]], trace);
        const pay = await rpc(URLS.payment, 'payment.charge', { orderId: id, amount: b.amount }, trace);
        const d = await call('POST', `${URLS.dispatch}/dispatches`, { orderId: id }, trace);
        if (d.status !== 201) return send(res, 502, { code: 'dispatch_failed', message: `dispatch answered ${d.status}` });
        const order = { id, productId: b.productId, quantity: b.quantity, amount: b.amount, status: 'confirmed', paymentId: pay.paymentId, dispatchId: d.data.id };
        orders.unshift(order);
        orders.length = Math.min(orders.length, 50);
        hub.send('publish', { title: 'order confirmed', orderId: id });
        return send(res, 201, order);
      }],
    ]);
  },
  dispatch() {
    const dispatches = new Map();
    let seq = 3000;
    const fleet = wsClient(`${URLS.courier}/fleets/seoul`);
    return restServer([
      ['GET', /^\/api\/dispatches\/([^/]+)$/, async (req, res, m) => { const d = dispatches.get(m[1]); return d ? send(res, 200, d) : notFound(res); }],
      ['POST', /^\/api\/dispatches$/, async (req, res) => {
        const b = await readJson(req);
        const a = await fleet.request('assign', { orderId: b.orderId }, 'assigned');
        const d = { id: `dsp-${++seq}`, orderId: b.orderId, courierId: a.courierId, status: 'assigned' };
        dispatches.set(d.id, d);
        send(res, 201, d);
      }],
    ]);
  },
  // ── JSON-RPC ──────────────────────────────────────────────────────────────
  payment() {
    const payments = new Map();
    let seq = 5000;
    return rpcServer({
      'payment.charge': async ({ orderId, amount }, trace) => {
        await rpc(URLS.ledger, 'ledger.post', { account: 'merchant', amount }, trace);
        const paymentId = `pay-${++seq}`;
        payments.set(paymentId, { paymentId, orderId, status: 'captured' });
        return { paymentId, status: 'captured' };
      },
      'payment.status': async ({ paymentId }) => ({ paymentId, status: payments.get(paymentId)?.status || 'captured' }),
    });
  },
  ledger() {
    const balances = new Map();
    let seq = 9000;
    return rpcServer({
      'ledger.post': async ({ account, amount }) => { balances.set(account, (balances.get(account) || 0) + amount); return { entryId: `led-${++seq}`, account, amount }; },
      'ledger.balance': async ({ account }) => ({ account, balance: balances.get(account) || 0 }), // 1.1.0, implemented
    });
  },
  inventory() {
    const stock = new Map([['p-100', 40], ['p-200', 25], ['p-300', 60]]);
    let seq = 0;
    return rpcServer({
      'inventory.stock': async ({ productId }) => ({ productId, available: stock.get(productId) ?? 0 }),
      'inventory.reserve': async ({ productId, quantity }) => { stock.set(productId, Math.max(0, (stock.get(productId) ?? 0) - quantity + (stock.get(productId) < 5 ? 50 : 0))); return { reservationId: `rsv-${++seq}`, productId, quantity }; },
    });
  },
  // ── WebSocket ─────────────────────────────────────────────────────────────
  'courier-gw'() {
    let seq = 0;
    return wsServer(/^\/ws\/fleets\/([^/]+)$/, (ws, reply) => {
      log('fleet connected');
      const timer = setInterval(() => reply('locationChanged', { courierId: 'courier-9', lat: 37, lng: 127 }), 7000);
      ws.on('message', (raw) => {
        const m = JSON.parse(String(raw));
        log(m.type);
        if (m.type === 'assign') reply('assigned', { orderId: m.data.orderId, courierId: `courier-${(++seq % 9) + 1}` });
      });
      ws.on('close', () => clearInterval(timer));
    });
  },
  'notify-gw'() {
    const topics = new Map();
    return wsServer(/^\/ws\/topics\/([^/]+)$/, (ws, reply, topic) => {
      if (!topics.has(topic)) topics.set(topic, new Set());
      const members = topics.get(topic);
      members.add(reply);
      ws.on('message', (raw) => {
        const m = JSON.parse(String(raw));
        log(m.type);
        if (m.type === 'subscribe') reply('subscribed', { clientId: m.data.clientId, topic });
        if (m.type === 'publish') for (const r of members) r('notification', { title: m.data.title, orderId: m.data.orderId });
      });
      ws.on('close', () => members.delete(reply));
    });
  },
  // ── Web console ───────────────────────────────────────────────────────────
  portal() {
    const activity = [];
    const messages = [];
    const note = (e) => { activity.unshift({ at: new Date().toISOString().slice(11, 19), ...e }); activity.length = Math.min(activity.length, 25); };
    const hub = wsClient(`${URLS.notify}/topics/orders`, (c) => c.send('subscribe', { clientId: 'portal' }), (m) => {
      messages.unshift({ at: new Date().toISOString().slice(11, 19), type: m.type, data: m.data });
      messages.length = Math.min(messages.length, 15);
    });
    let last = null;
    const gw = async (label, method, path, body) => {
      const r = await call(method, `${URLS.gateway}${path}`, body);
      note({ label, status: r.status, decision: r.decision, data: r.data });
      return r;
    };
    const ACTIONS = {
      products: () => gw('상품 목록', 'GET', '/products'),
      checkout: async () => { const r = await gw('주문', 'POST', '/checkout', { productId: ['p-100', 'p-200', 'p-300'][Math.floor(Math.random() * 3)], quantity: 1, customerId: 'cus-7' }); if (r.status === 201) last = r.data; return r; },
      recommend: () => gw('추천 (1.1.0)', 'GET', '/recommendations'),
      cancel: () => gw('주문 취소 (orders 1.1.0)', 'POST', '/cancellations', { orderId: last?.orderId || 'ord-0', reason: 'customer request' }),
      refund: () => gw('환불 (payment 1.1.0)', 'POST', '/refunds', { paymentId: last?.paymentId || 'pay-0', amount: last?.amount || 1000 }),
      eta: () => gw('도착 예정 (dispatch 1.1.0)', 'GET', `/deliveries/${last?.dispatchId || 'dsp-0'}/eta`),
      forecast: () => gw('수요 예측 (inventory 1.1.0)', 'GET', '/products/p-100/forecast'),
    };
    const PAGE = `<!doctype html><meta charset="utf-8"><title>portal</title><style>
body{font-family:system-ui;margin:1.5em;color:#222}h1{margin:0 0 .2em}h2{font-size:1.05em;margin:1.2em 0 .4em}
.grid{display:grid;grid-template-columns:3fr 2fr;gap:1.5em}button{padding:.35em .7em;margin:0 .3em .3em 0;cursor:pointer}
table{border-collapse:collapse;width:100%;font-size:.85em}td,th{text-align:left;padding:.25em .5em;border-bottom:1px solid #e3e3e3;vertical-align:top}
pre{margin:0;white-space:pre-wrap;font-size:.85em}.bypass{color:#1a7f37}.simulate{color:#8250df}.reject{color:#cf222e}.tag{font-weight:600}
</style><h1>마켓 포털 (portal)</h1>
<p>주문 하나가 10개 플랫폼을 지납니다. 판정 칸은 portal → gateway 호출의 결과이고, 안쪽 호출의 판정은 AIR Simulator 트래픽 로그와 트레이스에서 봅니다.</p>
<div class="grid"><div><h2>실행</h2>
<button onclick="act('checkout')">주문 (전 구간)</button><button onclick="act('products')">상품 목록</button>
<button onclick="act('recommend')">추천</button><button onclick="act('cancel')">주문 취소</button><button onclick="act('refund')">환불</button>
<button onclick="act('eta')">도착 예정</button><button onclick="act('forecast')">수요 예측</button>
<h2>활동 기록</h2><table id="log"></table></div>
<div><h2>실시간 알림 (WebSocket · Notification Hub) <small id="ws"></small></h2><table id="msgs"></table>
<p><small><b>notification</b>은 실제 notify-gw가, <b>promoPublished</b>는 (1.1.0 추가, 서버 미구현) 프록시가 합성해서 보냅니다.</small></p></div></div>
<script>const esc=s=>String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
async function act(a){await fetch('/act/'+a,{method:'POST'});refresh()}
async function refresh(){const s=await (await fetch('/state')).json();document.getElementById('ws').textContent='('+s.ws+')';
document.getElementById('log').innerHTML='<tr><th>시각</th><th>호출</th><th>HTTP</th><th>판정</th><th>응답</th></tr>'+s.activity.map(e=>'<tr><td>'+e.at+'</td><td>'+esc(e.label)+'</td><td>'+e.status+'</td><td class="tag '+esc(e.decision)+'">'+esc(e.decision)+'</td><td><pre>'+esc(JSON.stringify(e.data))+'</pre></td></tr>').join('');
document.getElementById('msgs').innerHTML='<tr><th>시각</th><th>메시지</th><th>내용</th></tr>'+s.messages.map(m=>'<tr><td>'+m.at+'</td><td class="tag">'+esc(m.type)+'</td><td><pre>'+esc(JSON.stringify(m.data))+'</pre></td></tr>').join('');}
refresh();setInterval(refresh,2000);</script>`;
    const auto = Number(process.env.AUTO_TRAFFIC_MS || 0);
    if (auto > 0) {
      const seq = ['checkout', 'products', 'recommend', 'checkout', 'eta', 'refund', 'checkout', 'forecast', 'cancel'];
      let n = 0;
      setInterval(() => { ACTIONS[seq[n++ % seq.length]]().catch((e) => note({ label: 'error', status: 0, decision: '-', data: e.message })); }, auto);
    }
    return http.createServer(async (req, res) => {
      const { pathname } = new URL(req.url, 'http://x');
      if (pathname === '/health') return send(res, 200, { ok: true });
      if (pathname === '/state') return send(res, 200, { activity, messages, ws: hub.state });
      const m = /^\/act\/(\w+)$/.exec(pathname);
      if (req.method === 'POST' && m && ACTIONS[m[1]]) {
        try { const r = await ACTIONS[m[1]](); return send(res, 200, r); } catch (e) { note({ label: m[1], status: 0, decision: '-', data: e.message }); return send(res, 502, { message: e.message }); }
      }
      if (pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
      return notFound(res);
    });
  },
};

ROLES[SERVICE]().listen(PORT, () => log(`${SERVICE} listening on :${PORT}`));
