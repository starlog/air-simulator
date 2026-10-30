// tracker-gw: implements Delivery Tracker 1.0.0: watch -> snapshot, then statusChanged pushes.
// etaUpdated (1.1.0) is not implemented yet: the proxy synthesizes it (simulation.triggers in sim.yaml).
import http from 'node:http';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 9000);
const STATUSES = ['picked_up', 'in_transit', 'nearby', 'delivered'];

const server = http.createServer((req, res) => {
  if (new URL(req.url, 'http://local').pathname === '/health') { res.writeHead(200).end('ok'); return; }
  res.writeHead(404).end();
});
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const m = /^\/ws\/deliveries\/([^/]+)$/.exec(new URL(req.url, 'http://local').pathname);
  if (!m) { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, decodeURIComponent(m[1])));
});

function onConnection(ws, deliveryId) {
  console.log(`${new Date().toISOString()} connected ${deliveryId}`);
  const send = (type, data) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type, data }));
  let i = 0;
  const timer = setInterval(() => {
    send('statusChanged', { deliveryId, status: STATUSES[i % STATUSES.length] });
    i += 1;
  }, 8000);
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    console.log(`${new Date().toISOString()} ${msg.type}`);
    if (msg.type === 'watch') send('snapshot', { deliveryId, status: 'assigned', courier: 'kim' });
  });
  ws.on('close', () => clearInterval(timer));
}

server.listen(PORT, () => console.log(`tracker-gw 1.0.0 listening on :${PORT}`));
