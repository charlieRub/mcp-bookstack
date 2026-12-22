// Genera docs/OPCIONES.md a partir de src/config.mjs, para que la documentación nunca se desvíe del código.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {OPTION_GROUPS} from '../src/config.mjs';

const celda = v => String(v).replace(/\|/g, '\\|').replace(/\n/g, '\\n');
const defecto = t =>
  t.defaultText ??
  (t.required
    ? '**obligatoria**'
    : t.requiredUnless
      ? `**obligatoria** salvo con \`${t.requiredUnless}\``
      : t.def === undefined
        ? '—'
        : Array.isArray(t.def)
          ? t.def.length
            ? 'todas'
            : 'vacío'
          : `\`${t.def}\``);

export function generar() {
  const total = Object.values(OPTION_GROUPS).reduce((n, g) => n + Object.keys(g).length, 0);
  return [
    '# Opciones del MCP',
    '',
    '> Generado por `npm run docs:options` desde `src/config.mjs`. No lo edites a mano: un test comprueba que coincide.',
    '',
    `Hay ${total} opciones, pero solo **tres son obligatorias**: \`BOOKSTACK_URL\`, \`BOOKSTACK_TOKEN_ID\` y \`BOOKSTACK_TOKEN_SECRET\` (las dos últimas, no si se exige un token por persona). Los demás valores por defecto son los que mejor resultado dieron en las pruebas.`,
    '',
    'Se pueden dar como variables de entorno o en un JSON con permisos 600 (`BOOKSTACK_CONFIG_FILE`) usando el nombre de la columna «En el JSON». Si están en los dos sitios, gana la variable.',
    '',
    'Para ver la configuración efectiva, sin secretos: `node src/cli.mjs --config` (en Docker: `docker exec mcp-bookstack node src/cli.mjs --config`).',
    '',
    ...Object.entries(OPTION_GROUPS).flatMap(([grupo, opciones]) => [
      `## ${grupo}`,
      '',
      '| Variable | En el JSON | Por defecto | Valores | Para qué sirve |',
      '|---|---|---|---|---|',
      ...Object.entries(opciones).map(
        ([k, [variable, t, explicacion]]) =>
          `| ${variable ? `\`${variable}\`` : '—'} | \`${k}\` | ${celda(defecto(t))} | ${celda(t.limits)} | ${celda(explicacion)} |`,
      ),
      '',
    ]),
    '## Tokens por persona desde la terminal',
    '',
    'En Docker, delante: `docker compose exec mcp-bookstack`. Usan `--file <ruta>`, `BOOKSTACK_USER_TOKENS_FILE` o `/data/user-tokens.json`, y nunca muestran un secreto.',
    '',
    '| Orden | Qué hace |',
    '|---|---|',
    '| `node src/cli.mjs tokens set <correo>` | Alta o cambio de token. Lo pide sin mostrarlo (o `--token <id:secreto>`, o por la entrada) y lo prueba contra BookStack (salvo con `--no-verify`). |',
    '| `node src/cli.mjs tokens remove <correo>` | Baja. |',
    '| `node src/cli.mjs tokens list` | Correos y principio del ID de su token. |',
    '| `node src/cli.mjs tokens check` | Revisa el archivo y prueba cada token. Termina con 1 si algo falla. |',
    '',
    '## Arranque y red',
    '',
    '| Variable | Para qué sirve |',
    '|---|---|',
    '| `BOOKSTACK_CONFIG_FILE` | JSON de configuración con permisos 600. |',
    '| `BOOKSTACK_PROFILE` | `local`: menos texto por llamada (5 resultados, 3000 caracteres) para modelos pequeños en CPU. |',
    '| `MCP_HOST`, `MCP_PORT` | Escucha del modo `--http` (`127.0.0.1`, `8765`; la imagen Docker usa `0.0.0.0`). |',
    '| `MCP_BEARER_TOKEN` o `MCP_BEARER_TOKEN_FILE` | Token que debe presentar el cliente (32 caracteres o más). |',
    '| `MCP_ALLOWED_HOSTS` | Cabeceras `Host` admitidas, separadas por comas. |',
    '| `BOOKSTACK_HTTP_CONFIG_FILE` | Alternativa a las cuatro anteriores en un JSON. |',
    '| `BOOKSTACK_MTLS_CONFIG_FILE` | JSON del modo `--https` (ver `examples/mtls.example.json`). |',
    '| `NODE_EXTRA_CA_CERTS` | CA interna para los servidores de embeddings y rerank por HTTPS. |',
    '',
  ].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(new URL('../docs/OPCIONES.md', import.meta.url), generar());
  console.log('docs/OPCIONES.md actualizado');
}
