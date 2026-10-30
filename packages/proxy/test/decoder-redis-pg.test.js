// Redis and PostgreSQL decoders (docs/m4-contracts.md §X1/§V) on bytes recorded from real servers by
// test/record-redis-pg.mjs (redis:7, postgres:16), whole chunks and re-chunked to 1-byte pieces, plus garbage.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRedisDecoder } from '../src/decoders/redis.js';
import { createPostgresDecoder } from '../src/decoders/postgres.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/tcp/${name}.json`, import.meta.url), 'utf8'));
const chunksOf = (fx) => fx.chunks.map((c) => ({ dir: c.dir, buf: Buffer.from(c.data, 'base64') }));

/** Feed chunks (optionally re-chunked to `size`-byte pieces, keeping the direction order) and collect messages. */
function run(decoder, chunks, size = 0) {
  const out = [];
  for (const { dir, buf } of chunks) {
    if (!size) out.push(...decoder.push(dir, buf));
    else for (let i = 0; i < buf.length; i += size) out.push(...decoder.push(dir, buf.subarray(i, i + size)));
  }
  out.push(...decoder.end());
  return out;
}

const resp = (...args) => Buffer.from(`*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`);

describe('redis decoder (recorded redis:7 session)', () => {
  const fx = fixture('redis');
  const chunks = chunksOf(fx);

  test('fixture is a real recording with both directions', () => {
    assert.equal(fx.protocol, 'redis');
    assert.equal(fx.image, 'redis:7');
    assert.ok(chunks.some((c) => c.dir === 'in') && chunks.some((c) => c.dir === 'out'));
  });

  const whole = run(createRedisDecoder(), chunks);

  test('decodes every command/reply pair in order', () => {
    const d = createRedisDecoder();
    const msgs = run(d, chunks);
    assert.equal(d.status, 'ok');
    assert.equal(d.error, null);
    assert.deepEqual(msgs.map((m) => m.summary), [
      'PING (PONG)',
      'SET user:1 (OK)',
      'GET user:1 (5 bytes)',
      'GET missing (nil)',
      'SET greeting (OK)',
      'INCR counter (integer 1)',
      'INCR counter (integer 2)',
      'RPUSH list (integer 3)',
      'LRANGE list (3 items)',
      'DEL list (integer 1)',
      'HSET h (integer 2)',
      'HGETALL h (4 items)',
      'INCR user:1 (ERR value is not an integer or out of range)',
      "NOSUCHCOMMAND x (ERR unknown command 'NOSUCHCOMMAND', with args beginning with: 'x' )",
      msgs[14].summary, // AUTH (checked below)
      'MULTI (OK)',
      'SET tx (QUEUED)',
      'INCR tx (QUEUED)',
      'EXEC (2 items)',
      'EXISTS user:1 (integer 1)',
      'HELLO 3 (7 fields)',
      'HGETALL h (2 fields)',
      'SADD s (integer 2)',
      'SMEMBERS s (2 members)',
      'GET missing (nil)',
      'ZADD z (integer 1)',
      'ZSCORE z (1.5)',
      'EVAL return true (integer 1)',
      msgs[28].summary, // CLIENT INFO (byte count depends on the connection)
      'SUBSCRIBE news (3 items)',
      'PUBLISH news (integer 1)',
      'MESSAGE news (5 bytes)',
      'UNSUBSCRIBE news (3 items)',
      'QUIT (OK)',
    ]);
    assert.match(msgs[28].summary, /^CLIENT INFO \(\d+ bytes\)$/);
    for (const m of msgs) {
      assert.ok(m.summary.length <= 200);
      assert.ok(m.dir === 'in' || m.dir === 'out');
    }
  });

  test('1-byte chunks give exactly the same messages', () => {
    const d = createRedisDecoder();
    assert.deepEqual(run(d, chunks, 1), whole);
    assert.equal(d.status, 'ok');
  });

  test('7-byte chunks give exactly the same messages', () => {
    assert.deepEqual(run(createRedisDecoder(), chunks, 7), whole);
  });

  test('upper-case command, reply document, inline commands', () => {
    assert.deepEqual(whole[0], { dir: 'in', command: 'PING', summary: 'PING (PONG)', document: 'PONG' });
    assert.deepEqual(whole[1], { dir: 'in', command: 'SET', summary: 'SET user:1 (OK)', document: 'OK' });
    assert.deepEqual(whole[2], { dir: 'in', command: 'GET', summary: 'GET user:1 (5 bytes)', document: 'alice' });
    assert.equal(whole[3].document, null);
    assert.equal(whole[19].command, 'EXISTS'); // inline "EXISTS user:1 missing"
    assert.equal(whole[19].document, 1);
  });

  test('pipelined commands are paired FIFO', () => {
    const pipelined = whole.slice(5, 10);
    assert.deepEqual(pipelined.map((m) => [m.command, m.document]), [
      ['INCR', 1], ['INCR', 2], ['RPUSH', 3], ['LRANGE', ['a', 'b', 'c']], ['DEL', 1],
    ]);
    // the recording really has these five commands in one client chunk
    const multi = chunks.filter((c) => c.dir === 'in' && (c.buf.toString('latin1').match(/\*\d+\r\n/g) || []).length >= 5);
    assert.ok(multi.length >= 1);
  });

  test('error replies carry error { code, message }', () => {
    assert.deepEqual(whole[12].error, { code: 'ERR', message: 'ERR value is not an integer or out of range' });
    assert.equal(whole[13].command, 'NOSUCHCOMMAND');
    assert.equal(whole[13].error.code, 'ERR');
  });

  test('AUTH arguments never appear in the message', () => {
    const auth = whole[14];
    assert.equal(auth.command, 'AUTH');
    assert.match(auth.summary, /^AUTH \(ERR /);
    assert.ok(!JSON.stringify(auth).includes('secret-password'));
  });

  test('MULTI/EXEC replies', () => {
    assert.deepEqual(whole[18].document, ['OK', 2]);
  });

  test('RESP3 map, set, null, double and verbatim replies', () => {
    assert.equal(whole[20].document.proto, 3);
    assert.equal(whole[20].document.server, 'redis');
    assert.deepEqual(whole[21].document, { f1: 'v1', f2: 'v2' });
    assert.deepEqual([...whole[23].document].sort(), ['x', 'y']);
    assert.equal(whole[24].document, null);
    assert.equal(whole[26].document, 1.5);
    assert.match(whole[28].document, /^id=\d+ addr=/); // verbatim "txt:" prefix stripped
  });

  test('pub/sub pushes: confirmation pairs with SUBSCRIBE, message is an unsolicited out message', () => {
    assert.deepEqual(whole[29].document, ['subscribe', 'news', 1]);
    assert.equal(whole[30].command, 'PUBLISH');
    assert.deepEqual(whole[31], {
      dir: 'out', command: 'MESSAGE', summary: 'MESSAGE news (5 bytes)', document: ['message', 'news', 'hello'],
    });
    assert.deepEqual(whole[32].document, ['unsubscribe', 'news', 0]);
  });

  test('RESP2 subscribe mode: message arrays are not paired with commands', () => {
    const d = createRedisDecoder();
    const out = [];
    out.push(...d.push('in', resp('SUBSCRIBE', 'a', 'b')));
    out.push(...d.push('out', Buffer.from('*3\r\n$9\r\nsubscribe\r\n$1\r\na\r\n:1\r\n*3\r\n$9\r\nsubscribe\r\n$1\r\nb\r\n:2\r\n')));
    out.push(...d.push('in', resp('PING')));
    out.push(...d.push('out', Buffer.from('*3\r\n$7\r\nmessage\r\n$1\r\na\r\n$2\r\nhi\r\n')));
    out.push(...d.push('out', Buffer.from('*2\r\n$4\r\npong\r\n$0\r\n\r\n')));
    assert.deepEqual(out.map((m) => [m.dir, m.command, m.summary]), [
      ['in', 'SUBSCRIBE', 'SUBSCRIBE a (2 replies)'],
      ['out', 'MESSAGE', 'MESSAGE a (2 bytes)'],
      ['in', 'PING', 'PING (2 items)'],
    ]);
  });

  test('end() reports requests that never got a reply', () => {
    const d = createRedisDecoder();
    assert.deepEqual(d.push('in', resp('GET', 'k')), []);
    assert.deepEqual(d.end(), [{ dir: 'in', command: 'GET', summary: 'GET k (no reply)' }]);
  });

  test('summary is capped at 200 chars and document at 16 KiB', () => {
    const d = createRedisDecoder();
    d.push('in', resp('GET', 'k'.repeat(500)));
    const big = 'v'.repeat(40000);
    const [m] = d.push('out', Buffer.from(`$${big.length}\r\n${big}\r\n`));
    assert.ok(m.summary.length <= 200);
    assert.ok(JSON.stringify(m.document).length <= 16 * 1024);
    assert.equal(m.document.truncated, true);
  });

  test('garbage → fallback, stays silent, never throws', () => {
    const tls = createRedisDecoder();
    assert.deepEqual(tls.push('in', Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc, 0x03, 0x03])), []);
    assert.equal(tls.status, 'fallback');
    assert.equal(typeof tls.error, 'string');
    assert.deepEqual(tls.push('in', resp('PING')), []);
    assert.deepEqual(tls.push('out', Buffer.from('+PONG\r\n')), []);
    assert.deepEqual(tls.end(), []);

    const bin = createRedisDecoder();
    bin.push('in', Buffer.from([0x00, 0xff, 0x13, 0x37, 0x0a]));
    assert.equal(bin.status, 'fallback');

    const badReply = createRedisDecoder();
    const first = badReply.push('in', Buffer.concat([resp('PING'), resp('PING')]));
    assert.deepEqual(first, []);
    const out = badReply.push('out', Buffer.from('+PONG\r\n\x00\x01garbage'));
    assert.deepEqual(out.map((m) => m.summary), ['PING (PONG)']); // completed before the bad bytes
    assert.equal(badReply.status, 'fallback');

    const badLen = createRedisDecoder();
    badLen.push('in', Buffer.from('*x\r\n'));
    assert.equal(badLen.status, 'fallback');

    const odd = createRedisDecoder();
    assert.doesNotThrow(() => {
      odd.push('sideways', Buffer.from('x'));
      odd.push('in', null);
      odd.push('in', 'PING\r\n');
      odd.end();
    });
  });
});

describe('postgres decoder (recorded postgres:16 session)', () => {
  const fx = fixture('postgres');
  const chunks = chunksOf(fx);

  test('fixture is a real recording starting with SSLRequest answered N', () => {
    assert.equal(fx.protocol, 'postgres');
    assert.equal(fx.image, 'postgres:16');
    assert.equal(chunks[0].dir, 'in');
    assert.equal(chunks[0].buf.readInt32BE(4), 80877103);
    assert.equal(chunks[1].dir, 'out');
    assert.equal(chunks[1].buf.toString('latin1', 0, 1), 'N');
  });

  const whole = run(createPostgresDecoder(), chunks);

  test('decodes simple and extended queries in order', () => {
    const d = createPostgresDecoder();
    const msgs = run(d, chunks);
    assert.equal(d.status, 'ok');
    assert.equal(d.error, null);
    assert.deepEqual(msgs.map((m) => [m.command, m.summary, m.rows]), [
      ['query', 'CREATE TABLE', undefined],
      ['query', 'INSERT 0 3', 3],
      ['query', 'SELECT 3', 3],
      ['query', 'UPDATE 1; DELETE 1', 2],
      ['query', 'ERROR 42P01: relation "nope" does not exist', undefined],
      ['query', 'EMPTY QUERY', undefined],
      ['query', 'DO', undefined],
      ['parse', 'PARSE s1: SELECT name FROM users WHERE id = $1', undefined],
      ['execute', 'SELECT 1', 1],
      ['parse', 'PARSE (unnamed): INSERT INTO users VALUES ($1, $2)', undefined],
      ['execute', 'INSERT 0 1', 1],
      ['parse', 'PARSE (unnamed): ERROR 42601: syntax error at or near "SELEC"', undefined],
      ['parse', 'PARSE (unnamed): SELECT generate_series(1, 5) AS n', undefined],
      ['execute', 'SUSPENDED (2 rows)', 2],
      ['execute', 'SELECT 3', 3],
      ['parse', 'PARSE s2: SELECT $1::int + 1 AS next', undefined],
      ['execute', 'SELECT 1', 1],
      ['execute', 'ERROR 22003: value "999999999999" is out of range for type integer', undefined],
      ['query', 'DROP TABLE', undefined],
    ]);
    for (const m of msgs) {
      assert.equal(m.dir, 'in');
      assert.ok(m.summary.length <= 200);
    }
  });

  test('1-byte chunks give exactly the same messages', () => {
    const d = createPostgresDecoder();
    assert.deepEqual(run(d, chunks, 1), whole);
    assert.equal(d.status, 'ok');
  });

  test('5-byte chunks give exactly the same messages', () => {
    assert.deepEqual(run(createPostgresDecoder(), chunks, 5), whole);
  });

  test('document is the query text; execute resolves it through Bind', () => {
    assert.equal(whole[2].document, 'SELECT id, name FROM users ORDER BY id');
    assert.equal(whole[8].document, 'SELECT name FROM users WHERE id = $1');
    assert.equal(whole[14].document, 'SELECT generate_series(1, 5) AS n');
    assert.equal(whole[16].document, 'SELECT $1::int + 1 AS next');
  });

  test('errors carry { severity, code, message }; skipped Bind/Execute after a parse error are not reported', () => {
    assert.deepEqual(whole[4].error, { severity: 'ERROR', code: '42P01', message: 'relation "nope" does not exist' });
    assert.equal(whole[11].error.code, '42601');
    assert.equal(whole[12].command, 'parse'); // the next batch, nothing from the skipped Bind/Execute
    assert.equal(whole[17].command, 'execute'); // a Bind error is reported on the batch's Execute
    assert.equal(whole[17].error.code, '22003');
  });

  test("SSLRequest answered 'S' → fallback (TLS follows)", () => {
    const d = createPostgresDecoder();
    assert.deepEqual(d.push('in', chunks[0].buf), []);
    assert.deepEqual(d.push('out', Buffer.from('S')), []);
    assert.equal(d.status, 'fallback');
    assert.match(d.error, /TLS/);
    assert.deepEqual(d.push('in', Buffer.from([0x16, 0x03, 0x01, 0x00, 0x50])), []);
    assert.deepEqual(d.end(), []);
  });

  test('direct TLS and garbage → fallback, never throws', () => {
    const tls = createPostgresDecoder();
    tls.push('in', Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc]));
    assert.equal(tls.status, 'fallback');

    const junk = createPostgresDecoder();
    junk.push('in', Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n'));
    assert.equal(junk.status, 'fallback');

    // valid session prefix then an unknown backend message type: messages completed before stay valid
    const d = createPostgresDecoder();
    const out = [];
    const startupEnd = chunks.findIndex((c) => c.dir === 'in' && c.buf[0] === 0x51); // first 'Q'
    for (const c of chunks.slice(0, startupEnd + 2)) out.push(...d.push(c.dir, c.buf));
    assert.deepEqual(out.map((m) => m.summary), ['CREATE TABLE']);
    assert.deepEqual(d.push('out', Buffer.from([0x7e, 0, 0, 0, 4])), []);
    assert.equal(d.status, 'fallback');
    assert.deepEqual(d.push('in', chunks[startupEnd + 2].buf), []);

    const odd = createPostgresDecoder();
    assert.doesNotThrow(() => {
      odd.push('in', Buffer.from([0, 0, 0, 8, 0, 3, 0, 0]));
      odd.push('in', Buffer.from([0x51, 0xff, 0xff, 0xff, 0xff])); // negative length
      odd.push('out', null);
      odd.push('nowhere', Buffer.from('x'));
      odd.end();
    });
    assert.equal(odd.status, 'fallback');
  });

  test('end() reports requests without a response; password messages are never reported', () => {
    const d = createPostgresDecoder();
    const startup = chunks.find((c, i) => i > 0 && c.dir === 'in');
    d.push('in', chunks[0].buf);
    d.push('out', Buffer.from('N'));
    d.push('in', startup.buf);
    const pw = Buffer.concat([Buffer.from('p'), Buffer.from([0, 0, 0, 12]), Buffer.from('hunter2\0')]);
    assert.deepEqual(d.push('in', pw), []);
    const q = Buffer.concat([Buffer.from('Q'), Buffer.from([0, 0, 0, 13]), Buffer.from('SELECT 1\0')]);
    assert.deepEqual(d.push('in', q), []);
    const msgs = d.end();
    assert.deepEqual(msgs, [{ dir: 'in', command: 'query', summary: '(no response)', document: 'SELECT 1' }]);
    assert.ok(!JSON.stringify(msgs).includes('hunter2'));
    assert.equal(d.status, 'ok');
  });
});
