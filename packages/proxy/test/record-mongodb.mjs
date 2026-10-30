#!/usr/bin/env node
// Records a real MongoDB wire session for the decoder tests (docs/m4-contracts.md §X1).
//
//   node packages/proxy/test/record-mongodb.mjs
//
// Starts a throwaway mongo:7 container (unique name, random loopback port), puts a local TCP relay in front of it and
// runs a small client session with the `mongodb` driver (root node_modules): hello handshake, insert, find, update,
// delete, aggregate, a duplicate-key write error and a failing command. Every chunk the relay sees is written, per
// connection and direction, base64-encoded with its original chunk boundaries, to fixtures/tcp/mongodb.json.
// The container is removed afterwards. Needs Docker and the mongo:7 image; never touches the network otherwise.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, 'fixtures', 'tcp', 'mongodb.json');
const IMAGE = process.env.AIRSIM_REC_MONGO_IMAGE || 'mongo:7';
const NAME = `airsim-rec-mongo-${randomBytes(4).toString('hex')}`;

const require = createRequire(import.meta.url);
const { MongoClient } = require('mongodb');
const driverVersion = require('mongodb/package.json').version;

const docker = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startContainer() {
  docker(['run', '-d', '--rm', '--name', NAME, '--label', 'io.aircode.test=rec-mongo',
    '-p', '127.0.0.1::27017', '--tmpfs', '/data/db:rw,size=512m', IMAGE, '--quiet', '--wiredTigerCacheSizeGB', '0.25']);
  const mapping = docker(['port', NAME, '27017/tcp']).split('\n')[0];
  const port = Number(mapping.slice(mapping.lastIndexOf(':') + 1));
  if (!port) throw new Error(`cannot read the mapped port: ${mapping}`);
  return port;
}

async function waitReady(port) {
  for (let i = 0; i < 120; i += 1) {
    const c = new MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`, { serverSelectionTimeoutMS: 500 });
    try {
      await c.db('admin').command({ ping: 1 });
      return;
    } catch {
      await sleep(500);
    } finally {
      await c.close().catch(() => {});
    }
  }
  throw new Error('mongo did not become ready');
}

/** TCP relay that records every chunk per connection with its direction ('in' = client → server). */
function startRelay(upstreamPort) {
  const connections = [];
  const sockets = new Set();
  const server = net.createServer((client) => {
    const conn = { id: connections.length + 1, chunks: [] };
    connections.push(conn);
    const upstream = net.connect(upstreamPort, '127.0.0.1');
    sockets.add(client);
    sockets.add(upstream);
    client.on('data', (b) => { conn.chunks.push({ dir: 'in', data: b.toString('base64') }); upstream.write(b); });
    upstream.on('data', (b) => { conn.chunks.push({ dir: 'out', data: b.toString('base64') }); client.write(b); });
    const close = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
    client.on('close', close);
    upstream.on('close', close);
    client.on('error', close);
    upstream.on('error', close);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      connections,
      close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
    }));
  });
}

async function session(relayPort) {
  // No compression (OP_COMPRESSED is not decoded); one pooled connection keeps the commands on one stream.
  const client = new MongoClient(`mongodb://127.0.0.1:${relayPort}/?directConnection=true`, {
    maxPoolSize: 1, compressors: [], appName: 'airsim-recorder',
  });
  await client.connect();
  const db = client.db('airsim_rec');
  const products = db.collection('products');
  await db.command({ ping: 1 });
  await products.insertMany([
    { _id: 1, name: 'Keyboard', price: 49.5, tags: ['input'], createdAt: new Date('2026-01-02T03:04:05Z') },
    { _id: 2, name: 'Mouse', price: 19, tags: ['input', 'wireless'] },
  ]);
  await products.find({ name: 'Keyboard' }).toArray();
  await products.updateOne({ _id: 2 }, { $set: { price: 21 } });
  await products.insertOne({ _id: 3, name: 'Cable', price: 5 });
  await products.deleteOne({ _id: 3 });
  await products.aggregate([{ $match: { tags: 'input' } }, { $group: { _id: null, total: { $sum: '$price' } } }]).toArray();
  try {
    await products.insertOne({ _id: 1, name: 'Duplicate' }); // E11000 → writeErrors with ok: 1
  } catch { /* expected */ }
  try {
    await products.aggregate([{ $noSuchStage: {} }]).toArray(); // ok: 0
  } catch { /* expected */ }
  await products.find({}).toArray();
  await client.close();
}

async function main() {
  let relay;
  try {
    const port = startContainer();
    await waitReady(port);
    const serverVersion = await (async () => {
      const c = new MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`);
      try { return (await c.db('admin').command({ buildInfo: 1 })).version; } finally { await c.close(); }
    })();
    relay = await startRelay(port);
    await session(relay.port);
    await sleep(200);
    await relay.close();
    const connections = relay.connections.filter((c) => c.chunks.length);
    const fixture = {
      description: 'Real MongoDB wire session recorded through a TCP relay by packages/proxy/test/record-mongodb.mjs. '
        + 'chunks keep the relay chunk boundaries; dir "in" = client → server, "out" = server → client; data = base64.',
      image: IMAGE,
      serverVersion,
      driver: `mongodb@${driverVersion}`,
      recordedAt: new Date().toISOString(),
      connections,
    };
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, `${JSON.stringify(fixture, null, 2)}\n`);
    const total = connections.reduce((n, c) => n + c.chunks.length, 0);
    console.log(`record-mongodb: ${connections.length} connection(s), ${total} chunk(s) → ${OUT}`);
  } finally {
    if (relay) await relay.close().catch(() => {});
    try { docker(['rm', '-f', NAME]); } catch { /* already gone */ }
  }
}

main().catch((err) => {
  console.error(`record-mongodb: ${err?.stack || err}`);
  process.exit(1);
});
