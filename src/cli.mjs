#!/usr/bin/env node
// Arranque. Modos: stdio (por defecto), --http (token Bearer), --https (mTLS).
//   --config   muestra la configuración efectiva, sin secretos, y termina. No contacta con BookStack.
import fs from 'node:fs';
import {serveStdio, StdioServerTransport} from '@modelcontextprotocol/server/stdio';
import {BookStackApi} from './bookstack-api.mjs';
import {SectionIndex} from './search-index.mjs';
import {startHttps} from './https.mjs';
import {startHttpBearer} from './http-bearer.mjs';
import {describeConfig, loadConfig} from './config.mjs';
import {createServer} from './server.mjs';
import {WikiStructure} from './structure.mjs';
import {createProposalStore} from './proposal-store.mjs';
import {maxBodyBytes} from './mcp-handler.mjs';
import {AppError, writeLog, publicError} from './errors.mjs';

/** Modo HTTP configurado con variables: MCP_HOST, MCP_PORT, MCP_BEARER_TOKEN[_FILE], MCP_ALLOWED_HOSTS. */
function httpFromEnv(env) {
  const port = Number(env.MCP_PORT || 8765);
  const hosts = env.MCP_ALLOWED_HOSTS || ['mcp-bookstack', 'localhost', '127.0.0.1'].map(h => `${h}:${port}`).join(',');
  return {
    host: env.MCP_HOST || '127.0.0.1', // la imagen Docker fija 0.0.0.0; fuera de ella, solo local salvo que se pida
    port,
    ...(env.MCP_BEARER_TOKEN ? {bearer_token: env.MCP_BEARER_TOKEN} : {}),
    ...(env.MCP_BEARER_TOKEN_FILE ? {bearer_token_file: env.MCP_BEARER_TOKEN_FILE} : {}),
    allowed_hosts: hosts
      .split(',')
      .map(x => x.trim())
      .filter(Boolean),
  };
}

function readJsonFile(variable) {
  try {
    return JSON.parse(fs.readFileSync(process.env[variable], 'utf8'));
  } catch {
    throw new AppError('CONFIG', `No se puede leer el JSON indicado en ${variable}.`);
  }
}

function startStdio(config) {
  const api = new BookStackApi(config);
  const index =
    config.stdio_index && config.index_enabled ? new SectionIndex(api, config, writeLog).start() : undefined;
  const store = createProposalStore();
  const structure = new WikiStructure(api, config, index);
  const handle = serveStdio(() => createServer(config, {api, index, store, structure}), {
    transport: new StdioServerTransport(process.stdin, process.stdout, {maxBufferSize: maxBodyBytes(config)}),
    onerror: () => writeLog({event: 'protocol_error'}),
  });
  return {
    async close() {
      index?.stop();
      await handle.close();
      await api.close();
    },
  };
}

function startServer(config, args) {
  if (args.includes('--https')) return ['https', startHttps(config, readJsonFile('BOOKSTACK_MTLS_CONFIG_FILE'))];
  if (args.includes('--http'))
    return [
      'http',
      startHttpBearer(
        config,
        process.env.BOOKSTACK_HTTP_CONFIG_FILE ? readJsonFile('BOOKSTACK_HTTP_CONFIG_FILE') : httpFromEnv(process.env),
      ),
    ];
  return ['stdio', startStdio(config)];
}

function main() {
  const config = loadConfig();
  if (process.argv.includes('--config'))
    return void process.stdout.write(JSON.stringify(describeConfig(config), null, 2) + '\n');
  const [mode, handle] = startServer(config, process.argv);
  handle.server?.once('listening', () => writeLog({event: `${mode}_listening`, port: handle.server.address().port}));
  let closing = false;
  const close = async () => {
    if (!closing) {
      closing = true;
      await handle.close();
    }
  };
  if (mode === 'stdio') process.stdin.once('end', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

try {
  main();
} catch (error) {
  writeLog({event: 'startup_error', ...publicError(error)});
  process.exitCode = 1;
}
