import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { renderFullMetrics, createDbHealthCheck, createRedisHealthCheck } from '../src/app.js';

test('renderFullMetrics prepends registry output and appends signer metrics (#959)', () => {
  const result = renderFullMetrics({ render: () => 'base\n' });
  assert.equal(typeof result, 'string');
  assert.equal(result.startsWith('base\n'), true);
  assert.ok(result.length > 'base\n'.length);
});

test('createDbHealthCheck returns { ok: false, error } for an unreachable postgres URL (#960)', async () => {
  const result = await createDbHealthCheck('postgres://127.0.0.1:1/none')();
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, 'string');
  assert.ok(result.error.length > 0);
});

test('createRedisHealthCheck returns { ok: false, error } for an unreachable redis URL (#961)', async () => {
  const result = await createRedisHealthCheck('redis://127.0.0.1:1')();
  assert.equal(result.ok, false);
  assert.match(result.error, /ECONNREFUSED/);
  assert.equal(typeof result.error, 'string');
  assert.ok(result.error.length > 0);
});

test('createRedisHealthCheck returns { ok: true } and closes its connection when redis answers', async t => {
  // Minimal RESP fake: enough for ioredis to reach "ready" and get a PONG.
  let closed;
  const socketClosed = new Promise(resolve => {
    closed = resolve;
  });
  const server = net.createServer(socket => {
    socket.on('close', closed);
    socket.on('error', () => {});
    socket.on('data', chunk => {
      for (const command of chunk.toString().split(/(?=\*\d+\r\n)/)) {
        const lower = command.toLowerCase();
        if (lower.includes('hello')) socket.write("-ERR unknown command 'hello'\r\n");
        else if (lower.includes('\r\ninfo\r\n')) socket.write('$9\r\nloading:0\r\n');
        else if (lower.includes('\r\nping\r\n')) socket.write('+PONG\r\n');
        else socket.write('+OK\r\n');
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const result = await createRedisHealthCheck(`redis://127.0.0.1:${server.address().port}`)();
  assert.deepEqual(result, { ok: true });
  await socketClosed;
});
