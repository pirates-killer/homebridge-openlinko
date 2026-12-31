import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenLinkoClient, errText, parseSseData } from '../src/client.js';
import type { Summary } from '../src/state.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

/** A tiny stand-in for OpenLinko's server: optional password gate, summary, stream, control. */
function fakeOpenLinko(opts: { password?: string; replies?: string[]; relogin?: 'ok' | 'fail' | 'missing' } = {}) {
  const sent: string[] = [];
  const relogins: number[] = [];
  const unlocks: string[] = [];
  const streams: ServerResponse[] = [];
  const authed = (req: IncomingMessage) => !opts.password || (req.headers.cookie ?? '').includes('sid=good');
  const server = createServer((req, res) => {
    const json = (code: number, body: unknown, extra: Record<string, string> = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...extra });
      res.end(JSON.stringify(body));
    };
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/api/unlock') {
        unlocks.push(JSON.parse(body).password);
        const ok = JSON.parse(body).password === opts.password;
        return json(200, ok ? { ok: true } : { ok: false, error: 'Wrong password.' },
          ok ? { 'Set-Cookie': 'sid=good; HttpOnly; Path=/' } : {});
      }
      if (!authed(req)) {
        return json(401, { error: 'auth' });
      }
      if (req.url === '/api/summary') {
        return json(200, { battery: 55, unlocked: false });
      }
      if (req.url === '/api/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('retry: 3000\n\n');
        res.write(`data: ${JSON.stringify({ battery: 56, unlocked: true })}\n\n`);
        streams.push(res);
        return;
      }
      if (req.url === '/api/control') {
        sent.push(JSON.parse(body).data);
        const r = opts.replies?.shift() ?? '00';
        return json(200, r === '00'
          ? { ok: true, confirmed: true, code: '0000', result: '00' }
          : { ok: false, confirmed: false, code: '0000', result: r, reason: `refused 0x${r}` });
      }
      if (req.url === '/api/relogin' && opts.relogin !== 'missing') {
        relogins.push(Date.now());
        assert.equal(req.headers['content-type'], 'application/json');
        return json(200, opts.relogin === 'fail' ? { ok: false, error: 'login failed: code 1001' } : { ok: true });
      }
      json(404, {});
    });
  });
  return new Promise<{ url: string; sent: string[]; relogins: number[]; unlocks: string[]; streams: ServerResponse[]; close: () => void }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/`, sent, relogins, unlocks, streams,
        close: () => {
          streams.forEach((s) => s.destroy());
          server.closeAllConnections();
          server.close();
        },
      });
    });
  });
}

test('parseSseData', () => {
  assert.equal(parseSseData('retry: 3000'), null);
  assert.equal(parseSseData(': ping'), null);
  assert.equal(parseSseData('data: {"a":1}'), '{"a":1}');
  assert.equal(parseSseData('data: a\ndata: b'), 'a\nb');
});

test('summary + control on an open dashboard', async () => {
  const f = await fakeOpenLinko();
  try {
    const c = new OpenLinkoClient(f.url, undefined, quiet);
    assert.equal((await c.summary()).battery, 55);
    const r = await c.control('740100');
    assert.equal(r.confirmed, true);
    assert.deepEqual(f.sent, ['740100']);
    await assert.rejects(c.control('740700'), /not allowed/);   // engine start never goes out
    assert.deepEqual(f.sent, ['740100']);
  } finally {
    f.close();
  }
});

test('password-gated dashboard: 401 -> unlock -> retry', async () => {
  const f = await fakeOpenLinko({ password: 'pw' });
  try {
    assert.equal((await new OpenLinkoClient(f.url, 'pw', quiet).summary()).battery, 55);
    await assert.rejects(new OpenLinkoClient(f.url, 'nope', quiet).summary(), /refused the dashboard password/);
    await assert.rejects(new OpenLinkoClient(f.url, undefined, quiet).summary(), /password-protected/);
  } finally {
    f.close();
  }
});

test('a refused dashboard password is sent once, not at every request', async () => {
  const f = await fakeOpenLinko({ password: 'pw' });
  try {
    const c = new OpenLinkoClient(f.url, 'nope', quiet);
    await Promise.allSettled([c.summary(), c.summary()]);       // both find the dashboard locked
    await assert.rejects(c.summary(), /not tried again/);
    assert.deepEqual(f.unlocks, ['nope']);
  } finally {
    f.close();
  }
});

test('errText: never the address or a piece of the answer', async () => {
  const bad = await fetch('http://me:secret@127.0.0.1:1/').catch((e: unknown) => e);
  assert.ok(!errText(bad).includes('secret'), errText(bad));
  const json = await new Response('{"token":"secret').json().catch((e: unknown) => e);
  assert.ok(!errText(json).includes('secret'), errText(json));
  const refused = await fetch('http://127.0.0.1:1/').catch((e: unknown) => e);
  assert.match(errText(refused), /ECONNREFUSED|TypeError/);
});

test('stream delivers summaries, and pushes after the first', async () => {
  const f = await fakeOpenLinko();
  const c = new OpenLinkoClient(f.url, undefined, quiet);
  try {
    const got: Summary[] = [];
    const two = new Promise<void>((resolve) => c.on('summary', (s: Summary) => {
      got.push(s);
      if (got.length === 1) {
        f.streams[0].write(': ping\n\n');
        // split one event across two chunks, like a real TCP stream may
        f.streams[0].write('data: {"battery":');
        setTimeout(() => f.streams[0].write('57}\n\n'), 20);
      }
      if (got.length === 2) {
        resolve();
      }
    }));
    c.start();
    await two;
    assert.equal(c.connected, true);
    assert.deepEqual(got.map((s) => s.battery), [56, 57]);
  } finally {
    c.stop();
    f.close();
  }
});

test('commands are serialised and spaced', async () => {
  const f = await fakeOpenLinko();
  try {
    const c = new OpenLinkoClient(f.url, undefined, quiet);
    const t0 = Date.now();
    await Promise.all([c.control('740100'), c.control('740200')]);
    assert.deepEqual(f.sent, ['740100', '740200']);
    assert.ok(Date.now() - t0 >= 2900, 'second command waited the 3 s gap');
  } finally {
    f.close();
  }
});

test('per-tile slots: duplicates are not re-sent; a queued command is replaced by a newer one', async () => {
  const f = await fakeOpenLinko();
  try {
    const c = new OpenLinkoClient(f.url, undefined, quiet);
    // the liftgate test run: open, open again (Home re-send), then close before open went out
    const first = c.control('740100', 'lock');          // occupies the queue (another tile)
    const open1 = c.control('740300', 'liftgate');
    const open2 = c.control('740300', 'liftgate');      // duplicate -> same promise
    assert.equal(open1, open2);
    const close = c.control('740A00', 'liftgate');      // open hasn't gone out yet -> replaced
    assert.equal(close, open1);
    await Promise.all([first, close]);
    assert.deepEqual(f.sent, ['740100', '740A00']);
    // once a command is on its way, a different one for the same tile queues behind it
    const a = c.control('740500', 'windows');
    await new Promise((r) => setTimeout(r, 3100));      // let it start (3 s gap after the last send)
    const b = c.control('740600', 'windows');
    assert.notEqual(a, b);
    await Promise.all([a, b]);
    assert.deepEqual(f.sent, ['740100', '740A00', '740500', '740600']);
    // temperature and A/C power use separate slots, so neither replaces the other
    const on = c.control('741001', 'climate');
    const temp = c.control('7411AC', 'climate-temp');
    await Promise.all([on, temp]);
    assert.deepEqual(f.sent.slice(-2), ['741001', '7411AC']);
  } finally {
    f.close();
  }
});

test('isQueued: true only for the same command in the same slot, until it has finished', async () => {
  const f = await fakeOpenLinko();
  try {
    const c = new OpenLinkoClient(f.url, undefined, quiet);
    assert.equal(c.isQueued('740500', 'windows'), false);
    const p = c.control('740500', 'windows');
    assert.equal(c.isQueued('740500', 'windows'), true);       // a second Home request would share it
    assert.equal(c.isQueued('740600', 'windows'), false);      // another command for the tile
    assert.equal(c.isQueued('740500', 'sunroof'), false);      // another tile
    assert.equal(c.isQueued('740500'), false);                 // no slot, no sharing
    await p;
    await new Promise((r) => setImmediate(r));                  // the slot is released after the result
    assert.equal(c.isQueued('740500', 'windows'), false);
  } finally {
    f.close();
  }
});

test('0x44 on a stale token: one fresh login through OpenLinko, then the command is resent once', async () => {
  const f = await fakeOpenLinko({ replies: ['44', '00'] });
  try {
    const c = new OpenLinkoClient(f.url, undefined, quiet);
    const r = await c.control('740200', 'lock');
    assert.equal(r.ok, true);
    assert.deepEqual(f.sent, ['740200', '740200']);
    assert.equal(f.relogins.length, 1);
  } finally {
    f.close();
  }
});

test('0x44 again after the fresh login: says to use the account in the CarLinko app once, and no relogin loop', async () => {
  const f = await fakeOpenLinko({ replies: ['44', '44', '44'] });
  try {
    const c = new OpenLinkoClient(f.url, undefined, quiet);
    const r = await c.control('740200');
    assert.equal(r.ok, false);
    assert.match(r.reason ?? '', /also right after a fresh login/);
    assert.match(r.reason ?? '', /sign in to the app with it and send one command/);
    assert.doesNotMatch(r.reason ?? '', /T-Box/);
    assert.deepEqual(f.sent, ['740200', '740200']);
    const r2 = await c.control('740200');                 // within the cooldown: no new login
    assert.match(r2.reason ?? '', /also right after a fresh login/);
    assert.deepEqual(f.sent, ['740200', '740200', '740200']);
    assert.equal(f.relogins.length, 1);
  } finally {
    f.close();
  }
});

test('0x44 and the fresh login fails (or OpenLinko is too old): not resent, reason says why', async () => {
  for (const [mode, re] of [['fail', /code 1001/], ['missing', /no \/api\/relogin/]] as const) {
    const f = await fakeOpenLinko({ replies: ['44', '44'], relogin: mode });
    try {
      const c = new OpenLinkoClient(f.url, undefined, quiet);
      const r = await c.control('740200');
      assert.equal(r.ok, false);
      assert.match(r.reason ?? '', re);
      assert.deepEqual(f.sent, ['740200']);
      const r2 = await c.control('740200');              // within the cooldown: no new login
      assert.match(r2.reason ?? '', /last fresh login failed/);
      assert.equal(f.relogins.length, mode === 'fail' ? 1 : 0);
    } finally {
      f.close();
    }
  }
});

test('other refusals are never retried and never trigger a login', async () => {
  const f = await fakeOpenLinko({ replies: ['21'] });
  try {
    const c = new OpenLinkoClient(f.url, undefined, quiet);
    const r = await c.control('740100');
    assert.equal(r.result, '21');
    assert.deepEqual(f.sent, ['740100']);
    assert.equal(f.relogins.length, 0);
  } finally {
    f.close();
  }
});
