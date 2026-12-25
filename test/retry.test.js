// Option retry: enters again by itself. Fake relay that can be switched off; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from '../connect.js';
import { makeRelay, makeRTC, sleep } from './fakes.js';

const until = async (f, ms = 3000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (f()) return true; return false; };

// A relay to switch off: `down` refuses new connections with this code, cut(code) ends the open ones like the relay does.
function makeSwitch() {
  const relay = makeRelay(2), open = new Set();
  const s = {
    down: '', attempts: 0, relay,
    connect: o => {
      s.attempts++;
      if (s.down === 'hang') return { peer: 0, host: 0, num: 0, members: [], sent: 0, received: 0, send() {}, sendBin() {}, close() {} };
      if (s.down) {
        const code = s.down, c = { peer: 0, host: 0, num: 0, members: [], sent: 0, received: 0, send() {}, sendBin() {}, close() { c.gone = true; } };
        setTimeout(() => { if (!c.gone) o.closed({ code, message: code }); }, 1);
        return c;
      }
      const c = relay.connect(o), x = { o, c };
      open.add(x);
      const close = c.close;
      c.close = () => { open.delete(x); close(); };
      return c;
    },
    cut: (code = 'lost') => { for (const { o, c } of [...open]) { c.close(); o.closed({ code, message: code }); } },
    open: () => open.size,
  };
  return s;
}
function player(s, more = {}) {
  const p = { log: [], got: [], members: [] };
  p.c = connect({
    connect: s.connect, room: 'r', direct: false, retry: { first: 2000, again: 2000, waits: [10, 20] },
    joined: (c, back) => { p.arg = c; p.log.push(back ? 'back' : 'joined'); },
    lost: why => p.log.push('lost ' + why.code), closed: why => p.log.push('closed ' + why.code),
    members: list => { p.members = list; }, msg: (from, d) => p.got.push(d), ...more,
  });
  return p;
}

test('without retry nothing changes: closed at the first failure', async () => {
  const s = makeSwitch(); s.down = 'connect';
  const p = player(s, { retry: undefined });
  await sleep(100);
  assert.deepEqual(p.log, ['closed connect']);
  assert.equal(s.attempts, 1);
});

test('a relay that is still waking up: tries until it answers', async () => {
  const s = makeSwitch(); s.down = 'connect';
  const p = player(s);
  await sleep(100);
  assert.ok(s.attempts > 1);
  assert.equal(p.c.retrying, false, 'not in the room yet, so not coming back');
  s.down = '';
  assert.ok(await until(() => p.c.peer));
  assert.deepEqual(p.log, ['joined']);
  p.c.close();
});

for (const code of ['lost', 'restart', 'idle', 'expired']) test(`in the room, then ${code}: comes back as the same object`, async () => {
  const s = makeSwitch(), a = player(s), b = player(s);
  assert.ok(await until(() => a.c.members.length === 2 && b.c.members.length === 2));
  const peer = a.c.peer;
  s.down = 'connect'; s.cut(code);
  assert.equal(a.c.peer, 0); assert.deepEqual(a.c.members, []); assert.equal(a.c.retrying, true);
  assert.deepEqual(a.c.paths(), { direct: 0, relay: 0, lan: 0 });
  a.c.send('dropped');
  await sleep(60);
  s.down = '';
  assert.ok(await until(() => a.c.members.length === 2 && b.c.members.length === 2));
  assert.deepEqual(a.log, ['joined', 'lost ' + code, 'back']);
  assert.equal(a.arg, a.c, 'joined() gets the object connect() returned');
  assert.notEqual(a.c.peer, peer); assert.equal(a.c.retrying, false);
  a.c.send('hello');
  assert.ok(await until(() => b.got.length));
  assert.deepEqual(b.got, ['hello']);
  a.c.close(); b.c.close();
});

test('idle: false leaves an unused room closed', async () => {
  const s = makeSwitch(), p = player(s, { retry: { waits: [10], idle: false } });
  await until(() => p.c.peer);
  s.cut('idle'); await sleep(60);
  assert.deepEqual(p.log, ['joined', 'closed idle']);
  assert.equal(s.attempts, 1);
});

test('gives up after `first`, or after `again` once in the room, also when an attempt hangs', async () => {
  const s = makeSwitch(); s.down = 'connect';
  const p = player(s, { retry: { first: 80, waits: [10] } });
  assert.ok(await until(() => p.log.length)); assert.deepEqual(p.log, ['closed connect']);
  for (const down of ['connect', 'hang']) {
    s.down = '';
    const q = player(s, { retry: { again: 80, waits: [10] } });
    await until(() => q.c.peer);
    s.down = down; s.cut();
    assert.ok(await until(() => q.log.length === 3));
    const n = s.attempts; await sleep(60);
    assert.deepEqual(q.log.slice(0, 2), ['joined', 'lost lost']); assert.match(q.log[2], /^closed /);
    assert.equal(s.attempts, n, 'no attempts after it'); assert.equal(q.c.retrying, false);
  }
});

test('again: Infinity does not give up at once', async () => {
  const s = makeSwitch(), p = player(s, { retry: { again: Infinity, waits: [10] } });
  await until(() => p.c.peer);
  s.down = 'connect'; s.cut(); await sleep(100); s.down = '';
  assert.ok(await until(() => p.c.peer));
  assert.deepEqual(p.log, ['joined', 'lost lost', 'back']);
  p.c.close();
});

test('a full room or a ban at the first try is reported at once', async () => {
  for (const code of ['full', 'banned', 'protocol', 'crypto']) {
    const s = makeSwitch(); s.down = code;
    const p = player(s); await sleep(60);
    assert.deepEqual(p.log, ['closed ' + code]); assert.equal(s.attempts, 1);
  }
});

test('close() ends it: while waiting, during an attempt and inside lost()', async () => {
  const s = makeSwitch(), a = player(s);
  await until(() => a.c.peer);
  s.down = 'connect'; s.cut(); a.c.close();
  const b = player(s, { lost: () => b.c.close() });
  s.down = ''; await until(() => b.c.peer); s.cut();
  const n = s.attempts; await sleep(80);
  assert.equal(s.attempts, n); assert.equal(s.open(), 0);
  assert.deepEqual(a.log, ['joined', 'lost lost']); assert.equal(a.c.retrying, false);
});

test('online again: does not wait any longer', async () => {
  const had = globalThis.addEventListener, hadNot = globalThis.removeEventListener, on = new Set();
  globalThis.addEventListener = (t, f) => { if (t === 'online') on.add(f); };
  globalThis.removeEventListener = (t, f) => on.delete(f);
  try {
    const s = makeSwitch(), p = player(s, { retry: { waits: [60000] } });
    await until(() => p.c.peer);
    s.cut(); assert.equal(p.c.retrying, true);
    for (const f of on) f();
    assert.ok(await until(() => p.c.peer));
    p.c.close(); assert.equal(on.size, 0, 'the listener is gone');
  } finally { globalThis.addEventListener = had; globalThis.removeEventListener = hadNot; }
});

test('with password and direct links: names, safety code and messages are back', async () => {
  const s = makeSwitch(), RTC = makeRTC(), more = { password: 'pw', rounds: 1000, direct: true, RTC };
  const a = player(s, { ...more, name: 'Anna' }), b = player(s, { ...more, name: 'Ben' });
  const both = () => a.c.members.length === 2 && b.c.members.length === 2 && a.c.safetyCode && a.c.safetyCode === b.c.safetyCode && a.c.direct(b.c.peer);
  assert.ok(await until(both, 8000));
  const code = a.c.safetyCode;
  s.cut(); assert.equal(a.c.safetyCode, '');
  assert.ok(await until(both, 8000));
  assert.notEqual(a.c.safetyCode, code);
  assert.deepEqual(a.c.members.map(m => m.name).sort(), ['Anna', 'Ben']); assert.ok(a.c.ready(b.c.peer));
  a.c.send({ x: 1 }); assert.ok(await until(() => b.got.length)); assert.deepEqual(b.got, [{ x: 1 }]);
  a.c.close(); b.c.close();
});
