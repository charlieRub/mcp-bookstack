import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import {X509Certificate} from 'node:crypto';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {startHttps} from '../src/https.mjs';
import {BookStackApi} from '../src/bookstack-api.mjs';
import {ROOT, config, result, fakeCredentials} from './helpers.mjs';
import {certificates} from './tls-fixtures.mjs';
function request(url, fixtures, options = {}, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        servername: 'localhost',
        ca: fixtures.read('ca.crt'),
        cert: fixtures.read('client.crt'),
        key: fixtures.read('client.key'),
        method: body ? 'POST' : 'GET',
        headers: {Host: 'localhost', ...(body ? {'Content-Type': 'application/json'} : {}), ...options.headers},
        ...options,
      },
      res => {
        const chunks = [];
        res.on('data', x => chunks.push(x));
        res.on('end', () =>
          resolve({status: res.statusCode, body: Buffer.concat(chunks).toString(), tls: req.socket?.getProtocol()}),
        );
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
test('Perfil remoto exige HTTPS hacia BookStack', () =>
  assert.throws(() => startHttps(config('http://localhost:6875'), {}), {code: 'CONFIG'}));
test('HTTPS mTLS: identidad, TLS 1.3, validación de certificados y restricciones HTTP', async () => {
  const f = certificates();
  let upstreamRequests = 0;
  const upstream = https.createServer(
    {key: f.read('server.key'), cert: f.read('server.crt'), minVersion: 'TLSv1.3'},
    (req, res) => {
      upstreamRequests++;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({data: [], total: 0}));
    },
  );
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamUrl = `https://localhost:${upstream.address().port}`;
  const fingerprint = new X509Certificate(f.read('client.crt')).fingerprint256.replaceAll(':', '').toLowerCase();
  const tls = {
    host: '127.0.0.1',
    port: 0,
    key_file: f.path('server.key'),
    cert_file: f.path('server.crt'),
    client_ca_file: f.path('ca.crt'),
    allowed_hosts: ['localhost'],
    allowed_client_fingerprints: [fingerprint],
  };
  const handle = startHttps(config(upstreamUrl), tls);
  await once(handle.server, 'listening');
  const url = `https://localhost:${handle.server.address().port}/mcp`;
  try {
    await assert.rejects(request(url, f, {cert: undefined, key: undefined}));
    await assert.rejects(request(url, f, {ca: undefined}));
    await assert.rejects(request(url, f, {cert: f.read('rogue.crt'), key: f.read('rogue.key')}));
    await assert.rejects(request(url, f, {maxVersion: 'TLSv1.2'}));
    assert.equal((await request(url, f, {cert: f.read('other.crt'), key: f.read('other.key')})).status, 403);
    assert.equal((await request(url, f, {headers: {Host: 'evil.test'}})).status, 403);
    assert.equal((await request(url, f, {headers: {Host: 'localhost', Origin: 'https://evil.test'}})).status, 403);
    assert.equal((await request(url.replace('/mcp', '/otro'), f)).status, 404);
    assert.equal((await request(url, f)).status, 405);
    // The default outbound client rejects an untrusted upstream certificate.
    const api = new BookStackApi(config(upstreamUrl));
    try {
      await assert.rejects(api.get('books'), {code: 'UPSTREAM_UNAVAILABLE', message: /certificado no es de confianza/});
    } finally {
      await api.close();
    }
    assert.equal(upstreamRequests, 0);
  } finally {
    await handle.close();
    upstream.closeAllConnections();
    await new Promise(r => upstream.close(r));
    f.close();
  }
});
test('MCP entre servidores: mTLS entrante, HTTPS saliente, proxy CONNECT y sin contenido en los logs', async () => {
  const f = certificates();
  const sockets = new Set();
  let connectHeaders = '',
    tunnelData = Buffer.alloc(0),
    upstreamCalls = 0;
  const upstream = https.createServer(
    {key: f.read('server.key'), cert: f.read('server.crt'), minVersion: 'TLSv1.3'},
    (req, res) => {
      upstreamCalls++;
      assert.equal(req.headers.authorization, `Token ${fakeCredentials.token_id}:${fakeCredentials.token_secret}`);
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/pages/1')
        res.end(JSON.stringify({id: 1, name: 'Interna', markdown: 'DOCUMENTO-PRIVADO-DE-ENSAYO'}));
      else res.end(JSON.stringify({data: [], total: 0}));
    },
  );
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const proxy = http.createServer();
  proxy.on('connect', (req, client, head) => {
    connectHeaders = JSON.stringify(req.headers);
    const target = `localhost:${upstream.address().port}`;
    if (req.url !== target) {
      client.destroy();
      return;
    }
    const remote = net.connect(upstream.address().port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) remote.write(head);
      client.pipe(remote);
      remote.pipe(client);
    });
    sockets.add(client);
    sockets.add(remote);
    client.on('data', x => {
      if (tunnelData.length < 100000) tunnelData = Buffer.concat([tunnelData, x]);
    });
    client.on('error', () => {});
    remote.on('error', () => client.destroy());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const fingerprint = new X509Certificate(f.read('client.crt')).fingerprint256.replaceAll(':', '').toLowerCase();
  fs.writeFileSync(
    f.path('config.json'),
    JSON.stringify({
      ...config(`https://localhost:${upstream.address().port}`),
      audit: true,
      bookstack_ca_file: f.path('ca.crt'),
      proxy_url: `http://127.0.0.1:${proxy.address().port}`,
    }),
    {mode: 0o600},
  );
  fs.writeFileSync(
    f.path('mtls.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: 0,
      key_file: f.path('server.key'),
      cert_file: f.path('server.crt'),
      client_ca_file: f.path('ca.crt'),
      allowed_hosts: ['localhost'],
      allowed_client_fingerprints: [fingerprint],
    }),
    {mode: 0o600},
  );
  const child = spawn(process.execPath, [ROOT + 'src/cli.mjs', '--https'], {
    env: {
      PATH: process.env.PATH,
      BOOKSTACK_CONFIG_FILE: f.path('config.json'),
      BOOKSTACK_MTLS_CONFIG_FILE: f.path('mtls.json'),
      NODE_EXTRA_CA_CERTS: f.path('ca.crt'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '',
    stdout = '';
  child.stderr.on('data', x => (logs += x));
  child.stdout.on('data', x => (stdout += x));
  let client;
  try {
    const deadline = Date.now() + 5000;
    while (!logs.includes('https_listening') && Date.now() < deadline && child.exitCode === null)
      await new Promise(r => setTimeout(r, 20));
    const ready = logs
      .split('\n')
      .filter(Boolean)
      .map(x => JSON.parse(x))
      .find(x => x.event === 'https_listening');
    assert(ready, 'El servidor remoto no arrancó: ' + logs);
    const url = `https://localhost:${ready.port}/mcp`;
    const customFetch = async (input, init) => {
      const req = new Request(input, init);
      const body = req.method === 'POST' ? await req.text() : undefined;
      const r = await request(
        req.url,
        f,
        {method: req.method, headers: {...Object.fromEntries(req.headers), Host: 'localhost'}, signal: req.signal},
        body,
      );
      return new Response(r.status === 202 ? null : r.body, {
        status: r.status,
        headers: {'Content-Type': r.body.startsWith('event:') ? 'text/event-stream' : 'application/json'},
      });
    };
    client = new Client({name: 'servidor-interno', version: '1'}, {versionNegotiation: {mode: 'auto'}});
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {fetch: customFetch}));
    assert.equal(result(await client.callTool({name: 'health', arguments: {}})).status, 'ok');
    assert.equal(
      result(await client.callTool({name: 'read_page', arguments: {id: 1}})).content,
      'DOCUMENTO-PRIVADO-DE-ENSAYO',
    );
    assert(upstreamCalls >= 2);
    assert(connectHeaders, 'No hubo CONNECT al proxy');
    assert(!connectHeaders.includes(fakeCredentials.token_secret));
    assert(!tunnelData.includes(Buffer.from(fakeCredentials.token_secret)));
    assert(!tunnelData.includes(Buffer.from('DOCUMENTO-PRIVADO-DE-ENSAYO')));
    assert(!logs.includes(fakeCredentials.token_secret));
    assert(!logs.includes('DOCUMENTO-PRIVADO-DE-ENSAYO'));
    assert.equal(stdout, '');
    assert(logs.includes(fingerprint), 'Falta identidad de máquina en auditoría');
    assert.equal((await request(url, f, {}, 'x'.repeat(70000))).status, 413);
  } finally {
    if (client) await client.close();
    child.kill('SIGTERM');
    await once(child, 'exit');
    for (const s of sockets) s.destroy();
    proxy.closeAllConnections();
    await new Promise(r => proxy.close(r));
    upstream.closeAllConnections();
    await new Promise(r => upstream.close(r));
    f.close();
  }
});
test('Backend con CA confiable pero sólo TLS 1.2 se rechaza antes de enviar la consulta', async () => {
  const f = certificates();
  let calls = 0;
  const server = https.createServer(
    {key: f.read('server.key'), cert: f.read('server.crt'), minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2'},
    (req, res) => {
      calls++;
      res.end('{}');
    },
  );
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const api = new BookStackApi(
    config(`https://localhost:${server.address().port}`, {bookstack_ca_file: f.path('ca.crt')}),
  );
  try {
    await assert.rejects(api.get('books'), {code: 'UPSTREAM_UNAVAILABLE'});
    assert.equal(calls, 0);
  } finally {
    await api.close();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    f.close();
  }
});
