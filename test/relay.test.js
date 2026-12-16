// relay.js without a server: SHA-256, room id and the proof of work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roomId, sha256, checkProof, solveProof, VERSION } from '../connect.js';

test('SHA-256, room id and proof of work', async () => {
  assert.equal(Buffer.from(sha256(new TextEncoder().encode('abc'))).toString('hex'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.match(roomId('Game', 'x'), /^[0-9a-f]{32}$/);
  assert.notEqual(roomId('Game', 'x'), roomId('Game', 'y'));
  const n = await new Promise(res => solveProof('00112233445566778899aabbccddeeff', 10, res));
  assert.ok(checkProof('00112233445566778899aabbccddeeff', 10, n));
  assert.ok(!checkProof('00112233445566778899aabbccddeeff', 30, n));
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});
