import http from 'node:http';
import {once} from 'node:events';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {fileURLToPath} from 'node:url';
import {validateConfig} from '../src/config.mjs';
export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const fakeCredentials = {token_id: 'id-prueba', token_secret: 'secreto-prueba-no-real'};
export async function mockServer(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    server,
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections();
      await new Promise(r => server.close(r));
    },
  };
}
export const config = (url, extra = {}) => validateConfig({base_url: url, ...fakeCredentials, audit: false, ...extra});
export const json = (res, data, status = 200) => {
  res.writeHead(status, {'Content-Type': 'application/json'});
  res.end(JSON.stringify(data));
};
export async function spawnClient(url, extra = {}) {
  let logs = '';
  const client = new Client({name: 'suite-corporativa', version: '1.0.0'}, extra.clientOptions ?? {});
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ROOT + 'src/cli.mjs'],
    env: {
      ...process.env,
      BOOKSTACK_CONFIG_FILE: '',
      BOOKSTACK_BASE_URL: url,
      BOOKSTACK_TOKEN_ID: fakeCredentials.token_id,
      BOOKSTACK_TOKEN_SECRET: fakeCredentials.token_secret,
      ...extra.env,
    },
    stderr: 'pipe',
  });
  transport.stderr.on('data', x => (logs += x.toString()));
  await client.connect(transport);
  return {client, logs: () => logs, close: () => client.close()};
}
export function result(r) {
  if (r.isError) throw new Error(JSON.stringify(r.structuredContent ?? r.content));
  return r.structuredContent?.data ?? JSON.parse(r.content[0].text).data;
}
