#!/usr/bin/env node
// Records real Redis and PostgreSQL wire sessions for the decoder tests (docs/m4-contracts.md §X1).
//
//   node packages/proxy/test/record-redis-pg.mjs
//
// Starts redis:7 and postgres:16 (POSTGRES_HOST_AUTH_METHOD=trust) in Docker on random loopback ports, runs a
// minimal raw client (written below, no driver) through a local TCP relay that tees every chunk, and writes
//   packages/proxy/test/fixtures/tcp/redis.json
//   packages/proxy/test/fixtures/tcp/postgres.json
// Fixture shape: { protocol, image, serverVersion, recordedAt, description, chunks: [{ dir: 'in'|'out', data }] }
// where chunks keep the observed order and chunk boundaries, dir 'in' = client→server, data = base64.
// Containers are named airsim-rec-redispg-<random>-* and removed at the end.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(HERE, 'fixtures', 'tcp');
const PREFIX = `airsim-rec-redispg-${randomBytes(4).toString('hex')}`;
const containers = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function docker(...args) {
  const { stdout } = await exec('docker', args, { maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

async function startContainer(suffix, image, port, env = []) {
  const name = `${PREFIX}-${suffix}`;
  const envArgs = env.flatMap((e) => ['-e', e]);
  await docker('run', '-d', '--name', name, '-p', `127.0.0.1::${port}`, ...envArgs, image);
  containers.push(name);
  const mapped = await docker('port', name, `${port}/tcp`);
  const hostPort = Number(mapped.split('\n')[0].split(':').pop());
  return { name, port: hostPort };
}

async function removeContainers() {
  for (const name of containers) {
    try {
      await docker('rm', '-f', name);
    } catch {
      // already gone
    }
  }
}

/** Local relay on 127.0.0.1 that tees one session into `chunks`. */
async function startRelay(upstreamPort) {
  const chunks = [];
  const server = net.createServer((client) => {
    const upstream = net.connect({ host: '127.0.0.1', port: upstreamPort });
    client.on('data', (d) => {
      chunks.push({ dir: 'in', data: Buffer.from(d).toString('base64') });
      upstream.write(d);
    });
    upstream.on('data', (d) => {
      chunks.push({ dir: 'out', data: Buffer.from(d).toString('base64') });
      client.write(d);
    });
    client.on('end', () => upstream.end());
    upstream.on('end', () => client.end());
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, chunks, close: () => new Promise((r) => server.close(r)) };
}

/** Socket wrapper: write bytes, wait until a predicate over the received buffer is satisfied. */
function rawSocket(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let buf = Buffer.alloc(0);
    let waiter = null;
    const check = () => {
      if (!waiter) return;
      const used = waiter.pred(buf);
      if (used !== null && used !== undefined && used !== false) {
        const w = waiter;
        waiter = null;
        clearTimeout(w.timer);
        const taken = buf.subarray(0, used);
        buf = buf.subarray(used);
        w.resolve(taken);
      }
    };
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      check();
    });
    sock.on('error', (e) => {
      if (waiter) waiter.reject(e);
      else reject(e);
    });
    sock.once('connect', () => resolve({
      write: (b) => new Promise((r) => sock.write(b, r)),
      waitFor: (pred, ms = 10000) => new Promise((res, rej) => {
        waiter = { pred, resolve: res, reject: rej, timer: setTimeout(() => rej(new Error('timeout waiting for reply')), ms) };
        check();
      }),
      end: () => new Promise((r) => {
        sock.once('close', r);
        sock.end();
      }),
    }));
  });
}

// ---------------------------------------------------------------- Redis

/** Length of the first complete RESP value in buf starting at pos, or -1 if incomplete. */
function respEnd(buf, pos = 0) {
  if (pos >= buf.length) return -1;
  const nl = buf.indexOf('\r\n', pos);
  if (nl < 0) return -1;
  const t = String.fromCharCode(buf[pos]);
  const line = buf.toString('latin1', pos + 1, nl);
  const after = nl + 2;
  if ('+-:_,#('.includes(t)) return after;
  if ('$!='.includes(t)) {
    const n = Number(line);
    if (n < 0) return after;
    return buf.length >= after + n + 2 ? after + n + 2 : -1;
  }
  if ('*~>%|'.includes(t)) {
    let n = Number(line);
    if (n < 0) return after;
    if (t === '%' || t === '|') n *= 2;
    let p = after;
    for (let i = 0; i < n; i++) {
      p = respEnd(buf, p);
      if (p < 0) return -1;
    }
    // An attribute is followed by the real reply.
    return t === '|' ? respEnd(buf, p) : p;
  }
  throw new Error(`unexpected RESP byte ${t}`);
}

function respCount(n) {
  return (buf) => {
    let p = 0;
    for (let i = 0; i < n; i++) {
      p = respEnd(buf, p);
      if (p < 0) return null;
    }
    return p;
  };
}

const cmd = (...args) => {
  const parts = [`*${args.length}\r\n`];
  for (const a of args) parts.push(`$${Buffer.byteLength(String(a))}\r\n${a}\r\n`);
  return Buffer.from(parts.join(''));
};

async function waitRedis(port) {
  for (let i = 0; i < 100; i++) {
    try {
      const s = await rawSocket(port);
      await s.write(cmd('PING'));
      const r = await s.waitFor(respCount(1), 2000);
      await s.end();
      if (r.toString().startsWith('+PONG')) return;
    } catch {
      // not ready
    }
    await sleep(200);
  }
  throw new Error('redis did not become ready');
}

async function recordRedis() {
  const c = await startContainer('redis', 'redis:7', 6379);
  await waitRedis(c.port);
  const version = (await docker('exec', c.name, 'redis-server', '--version')).match(/v=(\S+)/)?.[1] || 'unknown';
  const relay = await startRelay(c.port);
  const s = await rawSocket(relay.port);
  const send = async (buf, replies) => {
    await s.write(buf);
    return s.waitFor(respCount(replies));
  };
  const split = async (buf, at, replies) => {
    // Write one command in two TCP writes to keep a split frame in the recording.
    await s.write(buf.subarray(0, at));
    await sleep(30);
    await s.write(buf.subarray(at));
    return s.waitFor(respCount(replies));
  };

  // RESP2
  await send(Buffer.from('PING\r\n'), 1); // inline command
  await send(cmd('SET', 'user:1', 'alice'), 1);
  await send(cmd('GET', 'user:1'), 1);
  await send(cmd('GET', 'missing'), 1);
  await split(cmd('SET', 'greeting', 'hello world'), 11, 1);
  // pipelining: five commands in one write
  await send(Buffer.concat([
    cmd('INCR', 'counter'),
    cmd('INCR', 'counter'),
    cmd('RPUSH', 'list', 'a', 'b', 'c'),
    cmd('LRANGE', 'list', '0', '-1'),
    cmd('DEL', 'list'),
  ]), 5);
  await send(cmd('HSET', 'h', 'f1', 'v1', 'f2', 'v2'), 1);
  await send(cmd('HGETALL', 'h'), 1);
  await send(cmd('INCR', 'user:1'), 1); // -ERR value is not an integer
  await send(cmd('NOSUCHCOMMAND', 'x'), 1); // -ERR unknown command
  await send(cmd('AUTH', 'secret-password'), 1); // -ERR ... no password configured (args must stay hidden)
  await send(Buffer.concat([cmd('MULTI'), cmd('SET', 'tx', '1'), cmd('INCR', 'tx'), cmd('EXEC')]), 4);
  await send(Buffer.from('EXISTS user:1 missing\r\n'), 1); // inline with arguments
  // RESP3
  await send(cmd('HELLO', '3'), 1);
  await send(cmd('HGETALL', 'h'), 1); // map
  await send(cmd('SADD', 's', 'x', 'y'), 1);
  await send(cmd('SMEMBERS', 's'), 1); // set
  await send(cmd('GET', 'missing'), 1); // _ null
  await send(cmd('ZADD', 'z', '1.5', 'a'), 1);
  await send(cmd('ZSCORE', 'z', 'a'), 1); // double
  await send(cmd('EVAL', 'return true', '0'), 1); // boolean
  await send(cmd('CLIENT', 'INFO'), 1); // verbatim string
  // pub/sub in RESP3 on the same connection: confirmation push, then PUBLISH reply + message push
  await send(cmd('SUBSCRIBE', 'news'), 1);
  await send(cmd('PUBLISH', 'news', 'hello'), 2);
  await send(cmd('UNSUBSCRIBE', 'news'), 1);
  await send(cmd('QUIT'), 1);
  await s.end();
  await relay.close();
  return { version, chunks: relay.chunks };
}

// ---------------------------------------------------------------- PostgreSQL

const int32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const int16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(n);
  return b;
};
const cstr = (s) => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
const msg = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type, 'latin1'), int32(body.length + 4), body]);
};
const untyped = (...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([int32(body.length + 4), body]);
};

const pg = {
  ssl: () => untyped(int32(80877103)),
  startup: (params) => untyped(int32(196608), ...Object.entries(params).flatMap(([k, v]) => [cstr(k), cstr(v)]), Buffer.from([0])),
  query: (sql) => msg('Q', cstr(sql)),
  parse: (name, sql, oids = []) => msg('P', cstr(name), cstr(sql), int16(oids.length), ...oids.map(int32)),
  bind: (portal, stmt, params = []) => msg('B', cstr(portal), cstr(stmt), int16(0), int16(params.length),
    ...params.flatMap((p) => (p === null ? [int32(-1)] : [int32(Buffer.byteLength(p)), Buffer.from(p)])), int16(0)),
  describe: (what, name) => msg('D', Buffer.from(what), cstr(name)),
  execute: (portal, max = 0) => msg('E', cstr(portal), int32(max)),
  close: (what, name) => msg('C', Buffer.from(what), cstr(name)),
  sync: () => msg('S'),
  terminate: () => msg('X'),
};

/** Predicate: buffer contains `n` ReadyForQuery ('Z') messages; returns bytes used. */
function readyCount(n) {
  return (buf) => {
    let p = 0;
    let seen = 0;
    while (p + 5 <= buf.length) {
      const len = buf.readInt32BE(p + 1);
      if (p + 1 + len > buf.length) return null;
      if (buf[p] === 0x5a) {
        seen++;
        if (seen === n) return p + 1 + len;
      }
      p += 1 + len;
    }
    return null;
  };
}

async function waitPostgres(name) {
  for (let i = 0; i < 150; i++) {
    try {
      await docker('exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
      return;
    } catch {
      await sleep(300);
    }
  }
  throw new Error('postgres did not become ready');
}

async function recordPostgres() {
  const c = await startContainer('pg', 'postgres:16', 5432, ['POSTGRES_HOST_AUTH_METHOD=trust']);
  await waitPostgres(c.name);
  await sleep(500);
  const version = await docker('exec', c.name, 'postgres', '--version');
  const relay = await startRelay(c.port);
  const s = await rawSocket(relay.port);
  const send = async (buf, readies) => {
    await s.write(buf);
    return s.waitFor(readyCount(readies));
  };

  await s.write(pg.ssl());
  const answer = await s.waitFor((b) => (b.length >= 1 ? 1 : null));
  if (answer.toString() !== 'N') throw new Error(`unexpected SSL answer ${answer}`);
  await send(pg.startup({ user: 'postgres', database: 'postgres', application_name: 'airsim-rec' }), 1);
  // simple query protocol
  await send(pg.query('CREATE TABLE users (id int PRIMARY KEY, name text)'), 1);
  await send(pg.query("INSERT INTO users VALUES (1, 'alice'), (2, 'bob'), (3, 'carol')"), 1);
  await send(pg.query('SELECT id, name FROM users ORDER BY id'), 1);
  await send(pg.query("UPDATE users SET name = 'bobby' WHERE id = 2; DELETE FROM users WHERE id = 3"), 1);
  await send(pg.query('SELECT * FROM nope'), 1); // ErrorResponse 42P01
  await send(pg.query(''), 1); // EmptyQueryResponse
  await send(pg.query("DO $$ BEGIN RAISE NOTICE 'hello notice'; END $$"), 1); // NoticeResponse
  // extended query protocol
  await send(Buffer.concat([
    pg.parse('s1', 'SELECT name FROM users WHERE id = $1', [23]),
    pg.bind('', 's1', ['1']),
    pg.describe('P', ''),
    pg.execute(''),
    pg.sync(),
  ]), 1);
  await send(Buffer.concat([
    pg.parse('', 'INSERT INTO users VALUES ($1, $2)'),
    pg.bind('', '', ['4', 'dave']),
    pg.execute(''),
    pg.sync(),
  ]), 1);
  await send(Buffer.concat([
    pg.parse('', 'SELEC broken'),
    pg.bind('', '', []),
    pg.execute(''),
    pg.sync(),
  ]), 1); // parse error: Bind/Execute are skipped until Sync
  await send(Buffer.concat([
    pg.parse('', 'SELECT generate_series(1, 5) AS n'),
    pg.bind('p1', '', []),
    pg.execute('p1', 2),
    pg.execute('p1', 0),
    pg.sync(),
  ]), 1); // PortalSuspended after 2 rows, then the rest
  await send(Buffer.concat([
    pg.parse('s2', 'SELECT $1::int + 1 AS next'),
    pg.describe('S', 's2'),
    pg.sync(),
  ]), 1);
  await send(Buffer.concat([pg.bind('', 's2', ['41']), pg.execute(''), pg.sync()]), 1);
  await send(Buffer.concat([pg.bind('', 's1', ['999999999999']), pg.execute(''), pg.sync()]), 1); // bind error 22003
  await send(Buffer.concat([pg.close('S', 's1'), pg.close('S', 's2'), pg.sync()]), 1);
  await send(pg.query('DROP TABLE users'), 1);
  await s.write(pg.terminate());
  await s.end();
  await relay.close();
  return { version, chunks: relay.chunks };
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  try {
    const redis = await recordRedis();
    await writeFile(path.join(OUT_DIR, 'redis.json'), `${JSON.stringify({
      protocol: 'redis',
      image: 'redis:7',
      serverVersion: redis.version,
      recordedAt: new Date().toISOString(),
      description: 'One connection: inline PING, SET/GET, nil, split frame, 5-command pipeline, HSET/HGETALL, '
        + 'errors (WRONGTYPE-like, unknown command, AUTH), MULTI/EXEC, HELLO 3 then RESP3 map/set/null/double/'
        + 'boolean/verbatim replies, SUBSCRIBE/PUBLISH/UNSUBSCRIBE pushes, QUIT.',
      chunks: redis.chunks,
    }, null, 2)}\n`);
    console.log(`redis.json: ${redis.chunks.length} chunks (${redis.version})`);
    const postgres = await recordPostgres();
    await writeFile(path.join(OUT_DIR, 'postgres.json'), `${JSON.stringify({
      protocol: 'postgres',
      image: 'postgres:16',
      serverVersion: postgres.version,
      recordedAt: new Date().toISOString(),
      description: "One connection: SSLRequest answered 'N', startup (trust), simple queries (DDL, INSERT, SELECT, "
        + 'multi-statement, error, empty, notice), extended Parse/Bind/Describe/Execute/Sync (named and unnamed, '
        + 'parse error, PortalSuspended, describe statement, bind error), Close, Terminate.',
      chunks: postgres.chunks,
    }, null, 2)}\n`);
    console.log(`postgres.json: ${postgres.chunks.length} chunks (${postgres.version})`);
  } finally {
    await removeContainers();
  }
}

main().catch(async (err) => {
  console.error(err);
  await removeContainers();
  process.exit(1);
});
