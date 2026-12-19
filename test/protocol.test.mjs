import test from 'node:test';
import assert from 'node:assert/strict';
import {mockServer, json, spawnClient, result, fakeCredentials} from './helpers.mjs';
function upstream(req, res) {
  const u = new URL(req.url, 'http://mock');
  const offset = Number(u.searchParams.get('offset') ?? 0),
    count = Number(u.searchParams.get('count') ?? 25);
  if (u.pathname === '/api/books') return json(res, {data: [{id: 1, name: 'Libro'}], total: 1});
  if (u.pathname === '/api/pages')
    return json(res, {
      data: Array.from({length: Math.max(0, Math.min(count, 550 - offset))}, (_, i) => ({
        id: offset + i + 1,
        name: 'Página ' + (offset + i + 1),
      })),
      total: 550,
    });
  if (u.pathname === '/api/pages/1')
    return json(res, {id: 1, name: 'Página', markdown: 'texto '.repeat(1200), updated_at: '2026-11-12T10:00:00Z'});
  if (u.pathname === '/api/pages/2') return json(res, {error: 'No publicar'}, 404);
  if (u.pathname === '/api/search') return json(res, {data: [{id: 1, type: 'page', name: 'Página'}], total: 1});
  return json(res, {}, 404);
}
test('MCP real: herramientas compactas, lectura, prompts y recursos de más de 500 páginas', async () => {
  const mock = await mockServer(upstream);
  const c = await spawnClient(mock.url);
  try {
    const {tools} = await c.client.listTools();
    assert.equal(tools.length, 8);
    assert(tools.some(t => t.name === 'get_image'));
    assert(!JSON.stringify(tools).includes('exclusiveMinimum'));
    assert(
      tools.filter(t => t.name !== 'report_missing_doc').every(t => t.annotations.readOnlyHint),
      'solo lectura salvo el registro de huecos',
    );
    assert(
      tools.every(t => t.title),
      'todas con título legible',
    );
    const gap = tools.find(t => t.name === 'report_missing_doc');
    assert.equal(gap.annotations.destructiveHint, false);
    assert.equal(gap.annotations.openWorldHint, false);
    assert.equal(result(await c.client.callTool({name: 'health', arguments: {}})).api_authenticated, true);
    const page = result(await c.client.callTool({name: 'read_page', arguments: {id: 1, limit: 10}}));
    assert.equal(page.content.length, 10);
    assert.equal(page.content_next_offset, 10);
    const asText = result(await c.client.callTool({name: 'read_page', arguments: {page_id: '1', limit: 10}}));
    assert.equal(asText.id, 1, 'un ID escrito como texto también vale');
    const many = await c.client.callTool({name: 'read_page', arguments: {id: '1,2,3,4', page_id: '5'}});
    assert.equal(many.isError, true, 'más de 4 páginas se rechaza, no se recorta');
    const resources = [];
    let cursor;
    do {
      const r = await c.client.listResources(cursor ? {cursor} : {});
      resources.push(...r.resources);
      cursor = r.nextCursor;
    } while (cursor);
    assert.equal(resources.length, 550);
    assert.equal(new Set(resources.map(r => r.uri)).size, 550);
    const r = await c.client.readResource({uri: 'bookstack://page/1'});
    const meta = JSON.parse(r.contents[1].text);
    assert.equal(meta.next_uri, 'bookstack://page/1?offset=6000');
    const next = await c.client.readResource({uri: meta.next_uri});
    assert(next.contents[0].text.length > 0);
    await assert.rejects(c.client.readResource({uri: 'bookstack://page/2'}));
    await assert.rejects(c.client.listResources({cursor: 'invalido'}));
    const prompts = await c.client.listPrompts();
    assert.equal(prompts.prompts.length, 2);
    assert(
      JSON.stringify(
        await c.client.getPrompt({name: 'answer_from_wiki', arguments: {question: 'servicio Linux'}}),
      ).includes('read_page'),
    );
    assert(!c.logs().includes(fakeCredentials.token_secret));
    assert(!c.logs().includes('texto texto'));
    assert(c.logs().includes('request_id'));
  } finally {
    await c.close();
    await mock.close();
  }
});
test('MCP real: entradas inválidas y herramientas de escritura no llegan a BookStack', async () => {
  let n = 0;
  const mock = await mockServer((q, r) => {
    n++;
    upstream(q, r);
  });
  const c = await spawnClient(mock.url);
  try {
    for (const call of [
      {name: 'read_page', arguments: {id: -1}},
      {name: 'read_page', arguments: {id: 1, unexpected: 'x'}},
      {name: 'search', arguments: {query: 'hola', offset: 1}},
      {name: 'create_book', arguments: {name: 'NO'}},
    ]) {
      let denied = false;
      try {
        const r = await c.client.callTool(call);
        denied = Boolean(r.isError);
      } catch {
        denied = true;
      }
      assert(denied);
    }
    assert.equal(n, 0);
  } finally {
    await c.close();
    await mock.close();
  }
});
test('MCP moderno negocia y usa las mismas herramientas', async () => {
  const mock = await mockServer(upstream);
  const c = await spawnClient(mock.url, {clientOptions: {versionNegotiation: {mode: 'auto'}}});
  try {
    assert.equal(result(await c.client.callTool({name: 'health', arguments: {}})).status, 'ok');
  } finally {
    await c.close();
    await mock.close();
  }
});
test('Cancelación MCP interrumpe trabajo de red', async () => {
  let closed = false;
  const mock = await mockServer(q => {
    q.on('close', () => (closed = true));
  });
  const c = await spawnClient(mock.url);
  try {
    const cancel = new AbortController();
    const pending = c.client.callTool({name: 'health', arguments: {}}, {signal: cancel.signal});
    setTimeout(() => cancel.abort(), 100);
    await assert.rejects(pending);
    await new Promise(r => setTimeout(r, 100));
    assert(closed);
  } finally {
    await c.close();
    await mock.close();
  }
});
test('Lista permitida también bloquea recursos y prompts que darían acceso alternativo', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const mock = await mockServer(upstream);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-policy-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({base_url: mock.url, ...fakeCredentials, enabled_tools: ['health']}), {
    mode: 0o600,
  });
  const c = await spawnClient(mock.url, {env: {BOOKSTACK_CONFIG_FILE: file}});
  try {
    assert.deepEqual(
      (await c.client.listTools()).tools.map(x => x.name),
      ['health'],
    );
    let rejected = false;
    try {
      rejected = (await c.client.callTool({name: 'read_page', arguments: {id: 1}})).isError;
    } catch {
      rejected = true;
    }
    assert(rejected);
    await assert.rejects(c.client.readResource({uri: 'bookstack://page/1'}));
    await assert.rejects(c.client.getPrompt({name: 'answer_from_wiki', arguments: {question: 'hola'}}));
  } finally {
    await c.close();
    await mock.close();
    fs.rmSync(dir, {recursive: true});
  }
});
