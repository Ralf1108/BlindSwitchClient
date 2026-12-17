// The classic script (blindswitchClient.classic.js) works like the modules: load it the way a page would and connect.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { VERSION } from '../connect.js';

test('blindswitchClient.classic.js sets BlindSwitch with the same functions and version', () => {
  const g = { TextEncoder, setTimeout, clearTimeout, console };
  g.globalThis = g;
  vm.runInNewContext(fs.readFileSync(new URL('../blindswitchClient.classic.js', import.meta.url), 'utf8'), g);
  const B = g.BlindSwitch;
  assert.equal(B.VERSION, VERSION);
  for (const k of ['connect', 'relay', 'connectDirect', 'roomId', 'sha256', 'solveProof']) assert.equal(typeof B[k], 'function', k);
  assert.equal(B.roomId('a', 'b').length, 32);
  // without WebRTC the facade falls back to the given relay connection
  const c = B.connect({ connect: () => ({ peer: 1, members: [], send() {}, sendBin() {}, close() {} }) });
  assert.equal(c.direct(2), false);
  assert.deepEqual({ ...c.paths() }, { direct: 0, relay: 0, lan: 0 });
});
