import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createTlsServer } from 'node:https';
import { connect, createServer } from 'node:net';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { apply } from '../index.mjs';

let tlsDir;
let tlsFixture;

before(() => {
  tlsDir = mkdtempSync(join(tmpdir(), 'dsh-network-transport-tls-'));
  const keyPath = join(tlsDir, 'loopback.key.pem');
  const certPath = join(tlsDir, 'loopback.cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', devNull,
    '-subj', '/CN=example.test', '-addext', 'subjectAltName=DNS:example.test',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', keyPath, '-out', certPath,
  ], { env: { PATH: process.env.PATH }, stdio: 'pipe', timeout: 10_000 });
  tlsFixture = { cert: readFileSync(certPath, 'utf8'), key: readFileSync(keyPath, 'utf8') };
});

after(() => {
  if (tlsDir) rmSync(tlsDir, { recursive: true, force: true });
});

async function fixture(handle) {
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', data => handle(socket, data.toString()));
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  let dispose;
  apply({ effect: callback => { dispose = callback(); } }, {
    proxyUrl: `http://127.0.0.1:${server.address().port}`, hosts: ['example.test'], connectTimeoutMs: 1000,
  });
  return async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([dispose(), new Promise(resolve => server.close(resolve))]);
  };
}

test('proxy-connect-tls-deadline', { timeout: 15000 }, async t => {
  for (const tunnel of [false, true]) {
    await t.test(tunnel ? 'partial CONNECT budget then silent TLS' : 'silent CONNECT', async () => {
      const accepted = Promise.withResolvers();
      const closed = Promise.withResolvers();
      const cleanup = await fixture(async (socket, request) => {
        accepted.resolve(request);
        socket.once('close', closed.resolve);
        if (tunnel) {
          await delay(600);
          if (!socket.destroyed) socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        }
      });
      try {
        // This guard outlives the one full deadline but not independent stage deadlines.
        const expiration = assert.rejects(fetch('https://example.test/', { signal: AbortSignal.timeout(1500) }), {
          code: 'UND_ERR_CONNECT_TIMEOUT',
        });
        await expiration;
        assert.match(await accepted.promise, /^CONNECT example\.test:443 /);
        await closed.promise;
      } finally { await cleanup(); }
    });
  }
  await t.test('preserves caller cancellation during CONNECT', async () => {
    const accepted = Promise.withResolvers();
    const cleanup = await fixture((_socket, request) => accepted.resolve(request));
    const controller = new AbortController();
    const reason = new Error('cancelled by caller');
    try {
      const cancelled = assert.rejects(fetch('https://example.test/', { signal: controller.signal }), error => error === reason);
      assert.match(await accepted.promise, /^CONNECT example\.test:443 /);
      controller.abort(reason);
      await cancelled;
    } finally { await cleanup(); }
  });
  await t.test('does not time out an already started tunneled HTTPS response stream', async () => {
    const { cert, key } = tlsFixture;
    const trusted = getCACertificates('default');
    setDefaultCACertificates([...trusted, cert]);
    const started = Promise.withResolvers();
    const target = createTlsServer({ cert, key }, (_req, res) => {
      res.writeHead(200, { 'content-length': 2 });
      res.write('a');
      started.resolve(res);
    });
    let cleanup;
    try {
      const listening = once(target, 'listening');
      target.listen(0, '127.0.0.1');
      await listening;
      cleanup = await fixture((socket, request) => {
        assert.match(request, /^CONNECT example\.test:443 /);
        const upstream = connect(target.address().port, '127.0.0.1');
        upstream.on('error', () => socket.destroy());
        socket.once('close', () => upstream.destroy());
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.pipe(socket).pipe(upstream);
      });
      const response = await fetch('https://example.test/', { signal: AbortSignal.timeout(3000) });
      const stream = response.body.getReader();
      const first = await stream.read();
      assert.equal(Buffer.from(first.value).toString(), 'a');
      await delay(1100);
      (await started.promise).end('b');
      const second = await stream.read();
      assert.equal(Buffer.from(second.value).toString(), 'b');
      assert.equal((await stream.read()).done, true);
    } finally {
      setDefaultCACertificates(trusted);
      await cleanup?.();
      await new Promise(resolve => target.close(resolve));
    }
  });
});
