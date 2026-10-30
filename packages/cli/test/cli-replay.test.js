import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { main } from '../bin/airsim.js';
import { createApi } from '../src/api.js';
import { createReplayRouter } from '../../protocol-server/server/routes/replay.js';
import { HttpError, errorMiddleware } from '../../protocol-server/server/errors.js';

const calls = [];
const failures = new Map(); // eventId -> HttpError
let server; let base;

before(async () => {
  const ctx = {
    replay: {
      async replay(runId, eventId, opts) {
        calls.push({ runId, eventId, user: opts.user });
        if (failures.has(eventId)) throw failures.get(eventId);
        return { eventId: 'evt-new', replayOf: eventId, skippedHeaders: ['host', 'content-length'] };
      },
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/sim/runs', createReplayRouter(ctx));
  app.use(errorMiddleware);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

async function cli(argv) {
  let out = ''; let err = '';
  const api = createApi({ server: base, env: {}, token: 't' });
  const code = await main(argv, { out: { write: (s) => { out += s; } }, err: { write: (s) => { err += s; } }, api });
  return { code, out, err };
}

test('human output lists new event id, replayOf and skipped headers', async () => {
  const r = await cli(['replay', 'run1', 'evt1']);
  assert.equal(r.code, 0);
  assert.match(r.out, /새 이벤트 id: evt-new/);
  assert.match(r.out, /replayOf: evt1/);
  assert.match(r.out, /제외한 헤더: host, content-length/);
  assert.deepEqual(calls.at(-1), { runId: 'run1', eventId: 'evt1', user: calls.at(-1).user });
});

test('--json prints the answer', async () => {
  const r = await cli(['replay', 'run1', 'evt2', '--json']);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out), { eventId: 'evt-new', replayOf: 'evt2', skippedHeaders: ['host', 'content-length'] });
});

test('missing arguments -> exit 2 without calling the server', async () => {
  const before = calls.length;
  assert.equal((await cli(['replay'])).code, 2);
  const r = await cli(['replay', 'run1']);
  assert.equal(r.code, 2);
  assert.match(r.err, /replay <runId> <eventId>/);
  assert.equal(calls.length, before);
});

test('API errors print the server code and exit 1', async () => {
  const cases = [
    [404, 'event-not-found'], [404, 'proxy-not-connected'], [409, 'run-not-running'], [409, 'not-replayable'],
    [409, 'body-truncated'], [409, 'connection-not-found'], [502, 'replay-failed'], [504, 'replay-timeout'],
  ];
  for (const [status, code] of cases) {
    failures.set('bad', new HttpError(status, code, `msg ${code}`));
    const r = await cli(['replay', 'run1', 'bad']);
    assert.equal(r.code, 1, code);
    assert.match(r.err, new RegExp(`\\[${code}\\]`));
  }
  failures.set('bad', new HttpError(403, 'forbidden', 'no'));
  const r = await cli(['replay', 'run1', 'bad']);
  assert.equal(r.code, 6);
  assert.match(r.err, /\[forbidden\]/);
});
