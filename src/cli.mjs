#!/usr/bin/env node
// Arranque. Modos: stdio (por defecto), --http (token Bearer), --https (mTLS).
//   --config   muestra la configuración efectiva, sin secretos, y termina. No contacta con BookStack.
//   tokens     administra el archivo de tokens por persona (tokens-cli.mjs) y termina.
import fs from 'node:fs';
import {serveStdio, StdioServerTransport} from '@modelcontextprotocol/server/stdio';
import {BookStackApi} from './bookstack-api.mjs';
import {SectionIndex} from './search-index.mjs';
import {startHttps} from './https.mjs';
import {startHttpBearer} from './http-bearer.mjs';
import {configWarnings, describeConfig, loadConfig, unknownVariables} from './config.mjs';
import {createServer} from './server.mjs';
import {WikiStructure} from './structure.mjs';
import {createProposalStore} from './proposal-store.mjs';
import {maxBodyBytes} from './mcp-handler.mjs';
import {AppError, writeLog, publicError} from './errors.mjs';
import {runTokens} from './tokens-cli.mjs';
import {UserTokensFile} from './user-tokens.mjs';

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
  let data, mode;
  try {
    data = JSON.parse(fs.readFileSync(process.env[variable], 'utf8'));
    mode = fs.statSync(process.env[variable]).mode;
  } catch {
    throw new AppError('CONFIG', `No se puede leer el JSON indicado en ${variable}.`);
  }
  if (data?.bearer_token && process.platform !== 'win32' && mode & 0o077)
    throw new AppError('CONFIG', `El archivo de ${variable} lleva el token Bearer: necesita permisos 600.`);
  return data;
}

function startStdio(config) {
  // En stdio no hay cabeceras: nadie podría presentar su token.
  if (config.require_user_token)
    throw new AppError(
      'CONFIG',
      'BOOKSTACK_REQUIRE_USER_TOKEN solo vale en los modos de red (--http o --https), y BOOKSTACK_USER_TOKENS_FILE lo activa. En stdio, quita las dos variables: el token de la configuración es el de quien lo ejecuta.',
    );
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
  const unknown = unknownVariables();
  if (unknown.length)
    writeLog({
      event: 'config_warning',
      message: 'Variables que no existen y no se aplican (¿errata?)',
      variables: unknown,
    });
  for (const message of configWarnings(config)) writeLog({event: 'config_warning', message});
  if (process.argv.includes('--config')) {
    // Al arrancar, un archivo de tokens que falta o está mal es un error; aquí es un aviso.
    try {
      if (config.user_tokens_file) new UserTokensFile(config.user_tokens_file);
    } catch (error) {
      writeLog({event: 'config_warning', message: `Así el servidor no arranca. ${publicError(error).message}`});
    }
    return void process.stdout.write(JSON.stringify(describeConfig(config), null, 2) + '\n');
  }
  const [mode, handle] = startServer(config, process.argv);
  handle.server?.once('listening', () => writeLog({event: `${mode}_listening`, port: handle.server.address().port}));
  // Puerto ocupado o sin permiso para abrirlo: se dice en el registro y se sale, sin volcado.
  handle.server?.once('error', error => {
    writeLog({event: 'startup_error', error: {code: error.code ?? 'LISTEN', message: 'No se pudo abrir el puerto.'}});
    process.exit(1);
  });
  let closing = false;
  const close = async () => {
    if (!closing) {
      closing = true;
      await handle.close().catch(error => {
        writeLog({event: 'shutdown_error', ...publicError(error)});
        process.exitCode = 1;
      });
    }
  };
  if (mode === 'stdio') process.stdin.once('end', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

process.on('unhandledRejection', error => {
  writeLog({event: 'unhandled_rejection', ...publicError(error)});
});

if (process.argv[2] === 'tokens') process.exitCode = await runTokens(process.argv.slice(3));
else
  try {
    main();
  } catch (error) {
    writeLog({event: 'startup_error', ...publicError(error)});
    process.exitCode = 1;
  }
