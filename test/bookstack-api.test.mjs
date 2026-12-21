import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {BookStackApi, Limiter, retryDelay} from '../src/bookstack-api.mjs';
import {config, mockServer, json} from './helpers.mjs';
test('Sólo permite GET a rutas de API conocidas', async () => {
  let requests = 0;
  const mock = await mockServer((q, r) => {
    requests++;
    assert.equal(q.method, 'GET');
    json(r, {data: [], total: 0});
  });
  try {
    const api = new BookStackApi(config(mock.url));
    await api.get('books');
    for (const p of ['../users', 'users', 'https://evil.test', 'pages/1/../../users', 'books?x=1', 'pages/0'])
      await assert.rejects(api.get(p), {code: 'ROUTE'});
    assert.equal(requests, 1);
  } finally {
    await mock.close();
  }
});
test('No sigue redirecciones ni reenvía credenciales a otro destino', async () => {
  let leaked = 0;
  const evil = await mockServer((q, r) => {
    leaked++;
    r.end();
  });
  const mock = await mockServer((q, r) => {
    r.writeHead(302, {Location: evil.url});
    r.end();
  });
  try {
    await assert.rejects(new BookStackApi(config(mock.url)).get('books'), {code: 'UPSTREAM_UNAVAILABLE'});
    assert.equal(leaked, 0);
  } finally {
    await mock.close();
    await evil.close();
  }
});
for (const [status, code] of [
  [401, 'UNAUTHENTICATED'],
  [403, 'ACCESS_DENIED'],
  [404, 'NOT_FOUND'],
])
  test('HTTP ' + status + ' no reintenta ni revela cuerpo', async () => {
    let n = 0;
    const mock = await mockServer((q, r) => {
      n++;
      json(r, {secret: 'NO-REVELAR'}, status);
    });
    try {
      await assert.rejects(
        new BookStackApi(config(mock.url)).get('books'),
        e => e.code === code && !e.message.includes('NO-REVELAR'),
      );
      assert.equal(n, 1);
    } finally {
      await mock.close();
    }
  });
test('429 se recupera con reintentos acotados', async () => {
  let n = 0;
  const mock = await mockServer((q, r) => {
    n++;
    if (n < 3) {
      r.writeHead(429, {'Retry-After': '0'});
      r.end();
    } else json(r, {data: [], total: 0});
  });
  try {
    await new BookStackApi(config(mock.url)).get('books');
    assert.equal(n, 3);
  } finally {
    await mock.close();
  }
});
test('429 permanente termina sin bucle infinito', async () => {
  let n = 0;
  const mock = await mockServer((q, r) => {
    n++;
    r.writeHead(429, {'Retry-After': '0'});
    r.end();
  });
  try {
    await assert.rejects(new BookStackApi(config(mock.url)).get('books'), {code: 'RATE_LIMITED'});
    assert.equal(n, 3);
  } finally {
    await mock.close();
  }
});
test('Retry-After respeta segundos y fecha; presupuesto corta una espera larga', async () => {
  assert.equal(retryDelay('12', 0), 12000);
  assert.equal(retryDelay(new Date(5000).toUTCString(), 0, 1000), 4000);
  const mock = await mockServer((q, r) => {
    r.writeHead(429, {'Retry-After': '60'});
    r.end();
  });
  try {
    const start = Date.now();
    await assert.rejects(new BookStackApi(config(mock.url, {request_budget_ms: 150})).get('books'), {
      code: 'RATE_LIMITED',
      message: /esperar 60 s/,
    });
    assert(Date.now() - start < 1500);
  } finally {
    await mock.close();
  }
});
test('Timeout y cancelación se propagan a la petición HTTP', async () => {
  const mock = await mockServer(() => {});
  try {
    await assert.rejects(new BookStackApi(config(mock.url, {request_timeout_ms: 80})).get('books'), {code: 'TIMEOUT'});
    const c = new AbortController();
    const task = new BookStackApi(config(mock.url)).get('books', {}, {signal: c.signal});
    c.abort();
    await assert.rejects(task, {code: 'CANCELLED'});
  } finally {
    await mock.close();
  }
});
test('Respuesta grande sin Content-Length se corta por streaming', async () => {
  const mock = await mockServer((q, r) => {
    r.writeHead(200);
    r.write('x'.repeat(2000));
    r.end('x'.repeat(2000));
  });
  try {
    await assert.rejects(new BookStackApi(config(mock.url, {max_response_bytes: 1024})).get('books'), {
      code: 'RESPONSE_TOO_LARGE',
    });
  } finally {
    await mock.close();
  }
});
test('JSON inválido produce error explícito', async () => {
  const mock = await mockServer((q, r) => r.end('<html>Error interno secreto</html>'));
  try {
    await assert.rejects(new BookStackApi(config(mock.url)).get('books'), {code: 'BAD_RESPONSE'});
  } finally {
    await mock.close();
  }
});
test('Semáforo limita concurrencia, rechaza exceso y elimina cancelaciones de cola', async () => {
  const l = new Limiter(1, 1);
  let release;
  const first = l.run(() => new Promise(r => (release = r)));
  const c = new AbortController();
  const queued = l.run(() => 0, c.signal);
  await assert.rejects(
    l.run(() => 0),
    {code: 'BUSY'},
  );
  c.abort();
  await assert.rejects(queued, {code: 'CANCELLED'});
  assert.equal(l.queue.length, 0);
  release();
  await first;
  assert.equal(l.active, 0);
  let peak = 0;
  await Promise.all(
    [1, 2].map(() =>
      l.run(async () => {
        peak = Math.max(peak, l.active);
        await sleep(5);
      }),
    ),
  );
  assert.equal(peak, 1);
});
test('La ruta nativa de búsqueda de libro está permitida sin abrir rutas arbitrarias', async () => {
  const mock = await mockServer((q, r) => {
    assert(q.url.startsWith('/api/search/book/3?'));
    json(r, {data: [], total: 0});
  });
  const api = new BookStackApi(config(mock.url));
  try {
    await api.get('search/book/3', {query: 'x', page: 1, count: 10});
    for (const route of ['search/book/0', 'search/book/../users', 'search/book/3/pages'])
      await assert.rejects(api.get(route), {code: 'ROUTE'});
  } finally {
    await api.close();
    await mock.close();
  }
});
test('Un fallo de red dice qué revisar, sin copiar el error interno', async () => {
  const libre = await mockServer(() => {});
  const url = libre.url;
  await libre.close();
  const api = new BookStackApi(config(url));
  try {
    await assert.rejects(
      api.get('books'),
      e =>
        e.code === 'UPSTREAM_UNAVAILABLE' && /rechaza la conexión/.test(e.message) && !/127\.0\.0\.1/.test(e.message),
    );
  } finally {
    await api.close();
  }
});
test('La respuesta de una escritura también tiene tamaño máximo (y se trata como resultado incierto)', async () => {
  const mock = await mockServer((q, r) => {
    r.writeHead(200);
    r.write('x'.repeat(2000));
    r.end('x'.repeat(2000));
  });
  try {
    await assert.rejects(
      new BookStackApi(config(mock.url, {max_response_bytes: 1024})).send('PUT', 'pages/5', {name: 'a'}),
      {code: 'UPSTREAM_UNAVAILABLE'},
    );
  } finally {
    await mock.close();
  }
});
