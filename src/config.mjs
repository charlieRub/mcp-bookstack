// Configuración: OPCIONES es la ÚNICA lista de ajustes. De ella salen la validación, la lectura de variables
// de entorno, los valores por defecto del código, `--config` y docs/OPCIONES.md (npm run docs:options).
import fs from 'node:fs';
import {z} from 'zod';
import {AppError} from './errors.mjs';

export const READ_TOOLS = [
  'search',
  'read_page',
  'get_image',
  'list_content',
  'read_container',
  'wiki_map',
  'recent_changes',
  'health',
];

// Tipos: cada uno sabe validar (zod) y leer su valor desde el texto de una variable de entorno.
const number = (min, max, def) => ({
  zod: z.number().min(min).max(max),
  def,
  parse: Number,
  trim: true,
  limits: `${min}–${max}`,
});
const integer = (min, max, def) => ({...number(min, max, def), zod: z.number().int().min(min).max(max)});
const boolean = def => ({
  zod: z.boolean(),
  def,
  parse: v => ({true: true, false: false})[v.toLowerCase()] ?? v,
  trim: true,
  limits: 'true / false',
});
const text = (max, def) => ({zod: z.string().max(max), def, parse: v => v, limits: `hasta ${max} caracteres`});
const template = max => ({...text(max), parse: v => v.replace(/\\n/g, '\n')}); // «\n» escrito en el .env = salto real
const url = () => ({zod: z.string().url(), parse: v => v, limits: 'URL'});
const credential = max => ({
  zod: z
    .string()
    .min(1)
    .max(max)
    .regex(/^[\x21-\x39\x3b-\x7e]+$/),
  parse: v => v,
  secret: true,
  limits: 'sin espacios, tildes ni «:»',
});
// Van en una cabecera: con un salto de línea u otro carácter no válido, el error de red citaría la clave en el registro.
const secret = max => ({
  zod: z
    .string()
    .trim()
    .max(max)
    .regex(/^[\x20-\x7e]*$/),
  parse: v => v,
  secret: true,
  limits: `hasta ${max} caracteres, sin tildes ni saltos de línea`,
});
// Secreto con el que se comprueba una firma: corto se podría adivinar probando.
const signingKey = () => ({
  zod: z
    .string()
    .trim()
    .min(32)
    .max(1000)
    .regex(/^[\x20-\x7e]+$/),
  parse: v => v,
  secret: true,
  limits: '32 caracteres o más, sin tildes ni saltos de línea',
});
const splitList = v => v.split(/[\s,;]+/).filter(Boolean);
const people = () => ({
  zod: z.array(z.string().regex(/^(?:\*|[^\s@*]+)@[^\s@*]+$/)).max(500),
  def: [],
  parse: splitList,
  limits: 'correos separados por comas; *@dominio = todo el dominio',
});
/** Un correo identifica a la misma persona con mayúsculas o sin ellas. */
export const normalizeEmail = x =>
  String(x ?? '')
    .slice(0, 200)
    .trim()
    .toLowerCase();

/** ¿Está esta persona en la lista? Una lista vacía no limita; con lista, quien llega sin identificar no entra. */
export const inList = (list, email) => {
  if (!list?.length) return true;
  const who = normalizeEmail(email);
  if (!who.includes('@')) return false;
  return list.some(x =>
    x.startsWith('*@') ? who.slice(who.lastIndexOf('@')) === x.slice(1).toLowerCase() : who === x.toLowerCase(),
  );
};

const STRICT = 'BOOKSTACK_REQUIRE_USER_TOKEN';
/** Forma de un token de BookStack escrito como «id:secreto». Devuelve null si no es válido: el valor nunca va en un error. */
export function parseToken(value) {
  const [token_id, token_secret, ...rest] = typeof value === 'string' ? value.split(':') : [];
  const valid = !rest.length && credential(500).zod.safeParse(token_id).success;
  return valid && credential(1000).zod.safeParse(token_secret).success ? {token_id, token_secret} : null;
}
/** ¿Puede haber personas con su propio token de BookStack? */
export const hasUserTokens = config => Boolean(config.allow_user_token_header || config.user_tokens_file);

// clave: [variable de entorno, tipo, explicación]
export const OPTION_GROUPS = {
  'Conexión con BookStack': {
    base_url: ['BOOKSTACK_URL', {...url(), required: true}, 'Raíz de BookStack, sin /api. HTTPS salvo localhost.'],
    public_url: [
      'BOOKSTACK_PUBLIC_URL',
      url(),
      'URL que abren los navegadores (enlaces e imágenes). Si falta, la misma.',
    ],
    token_id: ['BOOKSTACK_TOKEN_ID', {...credential(500), requiredUnless: STRICT}, 'ID del token de API.'],
    token_secret: [
      'BOOKSTACK_TOKEN_SECRET',
      {...credential(1000), requiredUnless: STRICT},
      'Secreto del token de API.',
    ],
    bookstack_ca_file: ['BOOKSTACK_CA_FILE', text(500), 'CA corporativa (.pem) si el certificado es interno.'],
    allow_http: [
      'BOOKSTACK_ALLOW_HTTP',
      boolean(false),
      'Permite HTTP sin cifrar hacia un equipo remoto. Solo laboratorio.',
    ],
    proxy_url: ['BOOKSTACK_PROXY_URL', url(), 'Proxy CONNECT para llegar a BookStack, sin credenciales en la URL.'],
    proxy_authorization: [
      'BOOKSTACK_PROXY_AUTHORIZATION',
      {...secret(2000), zod: secret(2000).zod.min(1)},
      'Cabecera de autorización del proxy.',
    ],
  },
  'Token de BookStack por persona (opcional)': {
    allow_user_token_header: [
      'BOOKSTACK_ALLOW_USER_TOKEN_HEADER',
      boolean(false),
      'Acepta en cada petición la cabecera X-BookStack-Token: <token_id>:<token_secret>. BookStack aplica los permisos de esa cuenta, también al leer y buscar. Si es false, la cabecera se ignora.',
    ],
    user_tokens_file: [
      'BOOKSTACK_USER_TOKENS_FILE',
      text(500),
      'JSON con permisos 600 que asigna a cada correo su token: {"ana@example.com": "id:secreto"}, o {"token_id", "token_secret"} como valor. La persona se identifica por el correo que envía Open WebUI. Se relee solo al cambiar. Se administra con «node src/cli.mjs tokens».',
    ],
    require_user_token: [
      STRICT,
      {...boolean(false), defaultText: '`true` con `BOOKSTACK_USER_TOKENS_FILE`; si no, `false`'},
      'Exige un token personal: sin él, la petición se rechaza (USER_TOKEN_REQUIRED) y nunca se usa el token común, que pasa a ser opcional (si se da, solo sirve para construir el índice). Con archivo de tokens se activa solo; false hace que quien no esté en él use el token común.',
    ],
    user_token_help: [
      'BOOKSTACK_USER_TOKEN_HELP',
      text(300),
      'Texto que se añade al error de quien no tiene token, para decirle a quién acudir (p. ej. «Pide tu alta al equipo de IT»).',
    ],
    user_jwt_secret: [
      'MCP_USER_JWT_SECRET',
      signingKey(),
      'El mismo valor que FORWARD_USER_INFO_HEADER_JWT_SECRET en Open WebUI. Con él, cada llamada debe traer un X-OpenWebUI-User-Jwt válido (HS256) y las cabeceras planas de usuario dejan de contar. Sin él, se usa X-OpenWebUI-User-Email.',
    ],
  },
  'Permisos y escritura': {
    allowed_users: [
      'BOOKSTACK_ALLOWED_USERS',
      people(),
      'Quién puede usar el MCP, por el correo con el que entra en el chat. Vacío = quien deje entrar el cliente. Se comprueba en cada llamada, también para las cuentas de administración.',
    ],
    write_users: [
      'BOOKSTACK_WRITE_USERS',
      people(),
      'De ellos, quién puede proponer y guardar cambios; el resto solo consulta. Vacío = todos los que pueden usarlo.',
    ],
    enabled_tools: [
      'BOOKSTACK_TOOLS',
      {
        zod: z.array(z.enum(READ_TOOLS)).min(1).max(READ_TOOLS.length),
        def: READ_TOOLS,
        parse: splitList,
        limits: READ_TOOLS.join(', '),
      },
      'Herramientas de lectura que ve el modelo. Recomendado: search,read_page,list_content, y wiki_map si se escribe.',
    ],
    write_books: [
      'BOOKSTACK_WRITE_BOOKS',
      {
        zod: z.array(z.number().int().min(1)).max(200),
        def: [],
        parse: v => splitList(v).map(Number),
        limits: 'IDs separados por comas',
      },
      'Libros donde se puede escribir. Vacío = solo lectura.',
    ],
    write_shelves: [
      'BOOKSTACK_WRITE_SHELVES',
      {
        zod: z.array(z.number().int().min(1)).max(200),
        def: [],
        parse: v => splitList(v).map(Number),
        limits: 'IDs separados por comas',
      },
      'Estantes donde se puede escribir: sus libros se pueden editar y se pueden crear libros nuevos en ellos.',
    ],
    write_all: [
      'BOOKSTACK_WRITE_ALL',
      boolean(false),
      'Escribir en cualquier libro que permitan los permisos del usuario de BookStack, y crear estantes. El límite lo ponen los roles de BookStack.',
    ],
    write_enabled: [
      null,
      boolean(false),
      'Solo en el archivo JSON; con variables se activa al indicar BOOKSTACK_WRITE_BOOKS, BOOKSTACK_WRITE_SHELVES o BOOKSTACK_WRITE_ALL.',
    ],
    write_dry_run: ['BOOKSTACK_WRITE_DRY_RUN', boolean(false), 'Ensayo: propone cambios pero nunca los guarda.'],
    allow_delete: [
      'BOOKSTACK_ALLOW_DELETE',
      boolean(false),
      'Permite enviar páginas a la papelera de BookStack (de una en una, con propuesta y confirmación). Nunca borra libros ni estantes.',
    ],
    confirm_form: [
      'BOOKSTACK_CONFIRM_FORM',
      boolean(true),
      'Si el cliente admite formularios MCP (elicitation, p. ej. Open WebUI), apply_change pide a la persona que acepte el cambio en uno.',
    ],
    require_form: [
      'BOOKSTACK_REQUIRE_FORM',
      boolean(false),
      'No guarda nada sin ese formulario: si el cliente no lo admite, no se puede escribir. Recomendado con Open WebUI.',
    ],
    chat_images: [
      'BOOKSTACK_CHAT_IMAGES',
      boolean(false),
      'Admite capturas adjuntas en el chat (POST /adjuntos) para subirlas a BookStack al aceptar un cambio. Solo PNG y JPEG, rehechos sin metadatos. Necesita el filtro de Open WebUI.',
    ],
    write_author: ['BOOKSTACK_WRITE_AUTHOR', text(80), 'Autor del registro de cambios si no llega el usuario.'],
    write_max_chars: [
      'BOOKSTACK_WRITE_MAX_CHARS',
      integer(200, 500000, 100000),
      'Tamaño máximo del texto de un cambio.',
    ],
    ticket_pattern: [
      'BOOKSTACK_TICKET_PATTERN',
      text(200),
      'Formato obligatorio del ticket, como expresión regular que debe cumplir el ticket entero (p. ej. [A-Z]+-[0-9]+). Usa un patrón sencillo: se evalúa con cada propuesta. Vacío = el ticket es opcional y libre.',
    ],
    proposal_ttl_ms: [
      'BOOKSTACK_PROPOSAL_TTL_MS',
      integer(30000, 3600000, 900000),
      'Tiempo para confirmar una propuesta (15 min).',
    ],
  },
  'Registro y auditoría': {
    audit: ['BOOKSTACK_AUDIT', boolean(true), 'Una línea JSON por operación, sin documentos, consultas ni secretos.'],
    gaps_file: ['GAPS_FILE', text(500), 'Archivo donde se anotan los temas no documentados.'],
    debug_queries: [
      'BOOKSTACK_DEBUG_QUERIES',
      boolean(false),
      'Escribe las consultas en el registro. Solo para diagnóstico: son datos de las personas.',
    ],
  },
  Búsqueda: {
    index_enabled: [
      'BOOKSTACK_INDEX',
      boolean(true),
      'Índice propio por secciones, en memoria. Sin él se usa el buscador de BookStack.',
    ],
    stdio_index: [
      'BOOKSTACK_STDIO_INDEX',
      boolean(false),
      'Usa también el índice en modo stdio (cada proceso construye el suyo).',
    ],
    index_max_pages: [
      'BOOKSTACK_INDEX_MAX_PAGES',
      integer(100, 100000, 5000),
      'Páginas como máximo en el índice propio (memoria). Si hay más, o si no caben en la memoria del proceso, se usa el buscador de BookStack y se avisa en el registro.',
    ],
    index_refresh_s: [
      'BOOKSTACK_INDEX_REFRESH_S',
      integer(30, 86400, 60),
      'Cada cuánto se buscan cambios en BookStack.',
    ],
    index_book_context: [
      'INDEX_BOOK_CONTEXT',
      boolean(true),
      'El nombre del libro y del capítulo cuentan en la búsqueda.',
    ],
    index_skip_meta: ['INDEX_SKIP_META', boolean(true), 'No indexa las secciones «Registro de cambios».'],
    thin_page_chars: [
      'THIN_PAGE_CHARS',
      integer(0, 5000, 300),
      'Por debajo de este tamaño, una página se considera pobre.',
    ],
    thin_page_penalty: [
      'THIN_PAGE_PENALTY',
      number(0, 1, 0.5),
      'Cuánto bajan las páginas pobres: su puesto en cada lista se divide por este factor (0,5 = el doble de abajo, pero la que mejor coincide sigue primera; 1 = no bajarlas; 0 = no mostrarlas).',
    ],
    per_page_cap: ['PER_PAGE_CAP', integer(1, 10, 3), 'Secciones como máximo de cada página.'],
    first_page_cap: ['FIRST_PAGE_CAP', integer(1, 10, 4), 'Secciones como máximo de la primera página.'],
    section_chars: [
      'SECTION_CHARS',
      integer(400, 8000, 1800),
      'Caracteres de cada sección enviados al modelo; si se recorta, se avisa.',
    ],
    context_neighbor: ['CONTEXT_NEIGHBOR', boolean(true), 'Añade la sección siguiente cuando la encontrada es corta.'],
    exact_boost: [
      'EXACT_BOOST',
      number(0, 10, 0),
      'Refuerzo de identificadores (SRV-01, INC123). 0 = automático: 1,5 sin embeddings.',
    ],
    default_search_limit: [
      'BOOKSTACK_SEARCH_LIMIT',
      integer(1, 20, 10),
      'Resultados por defecto (el índice da como mucho 8).',
    ],
    default_read_limit: [
      'BOOKSTACK_READ_LIMIT',
      integer(500, 20000, 20000),
      'Caracteres por defecto al leer una página.',
    ],
    search_match_pages: [
      'BOOKSTACK_MATCH_PAGES',
      integer(0, 10, 6),
      'Sin índice: páginas de las que se extraen líneas.',
    ],
  },
  'Embeddings (opcional)': {
    embed_url: [
      'EMBED_URL',
      url(),
      'Servidor de embeddings: …/v1/embeddings (compatible con OpenAI) o …/api/embed (Ollama). Sin él, búsqueda por palabras.',
    ],
    embed_model: [
      'EMBED_MODEL',
      text(200),
      'Modelo de embeddings. Con «embeddinggemma» se aplican sus plantillas oficiales.',
    ],
    embed_api_key: ['EMBED_API_KEY', secret(500), 'Clave del servidor de embeddings.'],
    embed_query_prefix: [
      'EMBED_QUERY_PREFIX',
      {...template(500), allowEmpty: true},
      'Texto delante de la pregunta, si el modelo lo pide.',
    ],
    embed_doc_template: [
      'EMBED_DOC_TEMPLATE',
      template(500),
      'Plantilla del texto: {book} {chapter} {title} {head} {text}.',
    ],
    embed_cache_file: ['EMBED_CACHE_FILE', text(500), 'Caché de vectores en disco (sin el texto de las páginas).'],
    embed_max_chars: ['EMBED_MAX_CHARS', integer(200, 8000, 2000), 'Texto máximo por vector.'],
    embed_batch: ['EMBED_BATCH', integer(1, 256, 16), 'Secciones por petición.'],
    embed_num_ctx: ['EMBED_NUM_CTX', integer(256, 32768, 2048), 'Contexto del modelo (solo Ollama).'],
    embed_timeout_ms: ['EMBED_TIMEOUT_MS', integer(5000, 900000, 180000), 'Plazo de cada petición.'],
    semantic_weight: ['SEMANTIC_WEIGHT', number(0, 1000, 8), 'Peso del significado frente a las palabras.'],
    fusion_k: ['FUSION_K', integer(1, 200, 20), 'Constante de la fusión de listas (RRF).'],
  },
  'Reordenador (opcional)': {
    rerank_url: ['RERANK_URL', url(), 'Servidor de rerank (…/v1/rerank) que reordena los mejores resultados.'],
    rerank_model: ['RERANK_MODEL', text(200), 'Modelo de rerank.'],
    rerank_api_key: ['RERANK_API_KEY', secret(500), 'Clave del servidor de rerank.'],
    rerank_top: ['RERANK_TOP', integer(2, 100, 20), 'Resultados que se reordenan.'],
    rerank_max_chars: ['RERANK_MAX_CHARS', integer(200, 8000, 1500), 'Texto máximo por resultado.'],
    rerank_timeout_ms: ['RERANK_TIMEOUT_MS', integer(1000, 300000, 30000), 'Plazo de la petición.'],
  },
  Límites: {
    request_timeout_ms: [
      'BOOKSTACK_REQUEST_TIMEOUT_MS',
      integer(50, 60000, 10000),
      'Plazo de cada intento contra BookStack.',
    ],
    request_budget_ms: [
      'BOOKSTACK_REQUEST_BUDGET_MS',
      integer(100, 120000, 20000),
      'Plazo de una petición con cola y reintentos.',
    ],
    operation_timeout_ms: [
      'BOOKSTACK_OPERATION_TIMEOUT_MS',
      integer(200, 180000, 30000),
      'Plazo total de una herramienta.',
    ],
    max_retries: [
      'BOOKSTACK_MAX_RETRIES',
      integer(0, 4, 2),
      'Reintentos de lecturas (429, 502, 503, 504). Las escrituras nunca se reintentan.',
    ],
    concurrency: [
      'BOOKSTACK_CONCURRENCY',
      integer(1, 8, 4),
      'Peticiones simultáneas a BookStack. El indexado deja siempre una libre para las personas.',
    ],
    max_queue: ['BOOKSTACK_MAX_QUEUE', integer(0, 100, 16), 'Peticiones en espera antes de responder «ocupado».'],
    max_response_bytes: [
      'BOOKSTACK_MAX_RESPONSE_BYTES',
      integer(1024, 8388608, 2097152),
      'Respuesta máxima de BookStack.',
    ],
    max_output_chars: [
      'BOOKSTACK_MAX_OUTPUT_CHARS',
      integer(1000, 60000, 40000),
      'Respuesta máxima de una herramienta.',
    ],
    max_image_bytes: [
      'BOOKSTACK_MAX_IMAGE_BYTES',
      integer(10240, 8388608, 8388608),
      'Tamaño máximo de una captura (por defecto 8 MiB, igual que /adjuntos).',
    ],
  },
};

export const OPTIONS = Object.assign({}, ...Object.values(OPTION_GROUPS));
const defaultEntries = Object.entries(OPTIONS)
  .filter(([, [, t]]) => t.def !== undefined)
  .map(([k, [, t]]) => [k, t.def]);
/** Valores por defecto. El índice parte de ellos, así que no hay otros escondidos en el código. */
export const DEFAULTS = Object.freeze(Object.fromEntries(defaultEntries));

const schema = z
  .object(
    Object.fromEntries(
      Object.entries(OPTIONS).map(([k, [, t]]) => [
        k,
        t.def !== undefined ? t.zod.default(t.def) : t.required ? t.zod : t.zod.optional(),
      ]),
    ),
  )
  .strict();

// Plantillas de la ficha oficial de EmbeddingGemma: las que ganaron en las pruebas.
const EMBEDDINGGEMMA_TEMPLATES = {
  embed_query_prefix: 'task: search result | query: ',
  embed_doc_template: 'title: {book} › {title} | text: {head}\n{text}',
};

const fail = message => {
  throw new AppError('CONFIG', message);
};

function baseUrl(value, allowHttp) {
  const u = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !['http:', 'https:'].includes(u.protocol) ||
    (u.protocol === 'http:' && !loopback && !allowHttp) ||
    /\/api\/?$/.test(u.pathname)
  ) {
    fail(
      'URL de BookStack inválida: use la raíz HTTPS, sin credenciales ni /api. HTTP remoto requiere allow_http explícito.',
    );
  }
  return u.href.replace(/\/+$/, '');
}

/** Nombra los ajustes incorrectos y sus límites, nunca el valor recibido (podría ser un secreto). */
function explainIssues(issues) {
  const keys = new Set(issues.flatMap(i => (i.code === 'unrecognized_keys' ? i.keys : [String(i.path[0] ?? '')])));
  return [...keys]
    .map(k => {
      const [variable, optionType] = OPTIONS[k] ?? [];
      return optionType ? `${k}${variable ? ` (${variable})` : ''}: ${optionType.limits}` : `${k}: no existe`;
    })
    .join('; ');
}

export function validateConfig(input) {
  // Con archivo de tokens, quien no está en él no entra: heredar el token común le daría permisos que nadie le ha dado.
  if (input?.user_tokens_file && input.require_user_token === undefined) input = {...input, require_user_token: true};
  const result = schema.safeParse(input);
  if (!result.success) fail(`Configuración inválida. ${explainIssues(result.error.issues)}.`);
  const config = result.data;
  const missing = ['token_id', 'token_secret'].filter(k => !config[k]);
  if (missing.length && !(config.require_user_token && missing.length === 2))
    fail(`Configuración inválida. ${explainIssues(missing.map(k => ({path: [k]})))}.`);
  if (config.require_user_token && !hasUserTokens(config))
    fail(
      `${STRICT} necesita una forma de recibir los tokens: BOOKSTACK_ALLOW_USER_TOKEN_HEADER=true o BOOKSTACK_USER_TOKENS_FILE.`,
    );
  if (config.proxy_url) {
    const proxy = new URL(config.proxy_url);
    if (
      !['http:', 'https:'].includes(proxy.protocol) ||
      proxy.username ||
      proxy.password ||
      proxy.search ||
      proxy.hash ||
      proxy.pathname !== '/'
    ) {
      fail('Proxy inválido: use una URL HTTP(S) sin credenciales, ruta ni query.');
    }
  }
  if (config.write_enabled && !config.write_books.length && !config.write_shelves?.length && !config.write_all) {
    fail('write_enabled requiere write_books, write_shelves o write_all: dónde se permite escribir.');
  }
  // Embeddings y rerank reciben el texto de la wiki: HTTPS, salvo en la propia máquina o en una red interna de
  // contenedores (nombre sin punto, como «embeddings»), donde no sale a ninguna red compartida.
  for (const key of ['embed_url', 'rerank_url']) {
    if (!config[key]) continue;
    const u = new URL(config[key]);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || !/[.:]/.test(u.hostname);
    if (u.username || u.password) fail(`${key} no debe llevar credenciales en la URL.`);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local))
      fail(`${key} debe usar HTTPS (HTTP solo en la misma máquina o con un nombre de contenedor de una red interna).`);
  }
  if (config.ticket_pattern) {
    try {
      new RegExp(config.ticket_pattern, 'u');
    } catch {
      fail('BOOKSTACK_TICKET_PATTERN no es una expresión regular válida.');
    }
  }
  if (/embeddinggemma/i.test(config.embed_model ?? '')) {
    for (const [k, v] of Object.entries(EMBEDDINGGEMMA_TEMPLATES)) config[k] ??= v;
  }
  config.base_url = baseUrl(config.base_url, config.allow_http);
  config.public_url = baseUrl(config.public_url ?? config.base_url, config.allow_http);
  return Object.freeze(config);
}

export function readConfigFile(path) {
  try {
    const stat = fs.statSync(path);
    if (!stat.isFile() || (process.platform !== 'win32' && stat.mode & 0o077)) throw new Error();
    const parsed = JSON.parse(fs.readFileSync(path, 'utf8'));
    // Solo se importan los ajustes conocidos: el archivo puede tener otros campos.
    return Object.fromEntries(
      Object.keys(OPTIONS)
        .filter(k => parsed[k] !== undefined)
        .map(k => [k, parsed[k]]),
    );
  } catch {
    return fail('No se puede leer el archivo de configuración: use JSON y permisos 600.');
  }
}

// Las que no están en OPTIONS y se leen aparte.
const OTHER_VARIABLES = new Set(
  'CONFIG_FILE HTTP_CONFIG_FILE MTLS_CONFIG_FILE TOKEN_ID TOKEN_SECRET BASE_URL WRITE_BOOKS WRITE_SHELVES WRITE_ALL PROFILE'
    .split(' ')
    .map(x => `BOOKSTACK_${x}`),
);
/** Variables BOOKSTACK_* que nadie lee: casi siempre una errata (BOOKSTACK_WRITE_DRYRUN), y sin aviso el ajuste se pierde. */
export const unknownVariables = (env = process.env) =>
  Object.keys(env).filter(
    k => /^BOOKSTACK_/.test(k) && !OTHER_VARIABLES.has(k) && !Object.values(OPTIONS).some(([v]) => v === k),
  );

/** Archivo JSON (BOOKSTACK_CONFIG_FILE) y, por encima, las variables de entorno. */
export function loadConfig(env = process.env) {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') fail('No se permite desactivar la verificación TLS.');
  if (Boolean(env.BOOKSTACK_TOKEN_ID) !== Boolean(env.BOOKSTACK_TOKEN_SECRET)) {
    fail('Las credenciales de entorno deben incluir ID y secreto juntos.');
  }
  const values = env.BOOKSTACK_CONFIG_FILE ? readConfigFile(env.BOOKSTACK_CONFIG_FILE) : {};
  for (const [key, [variable, optionType]] of Object.entries(OPTIONS)) {
    let v = variable && env[variable];
    // Un número o un sí/no con espacios alrededor (o solo espacios) en el .env: « » no es 0.
    if (v && optionType.trim) v = v.trim();
    if (v || (v === '' && optionType.allowEmpty)) values[key] = optionType.parse(v);
  }
  if (env.BOOKSTACK_BASE_URL) values.base_url = env.BOOKSTACK_BASE_URL; // nombre anterior, aún admitido
  if (env.BOOKSTACK_WRITE_BOOKS !== undefined) {
    const ids = splitList(env.BOOKSTACK_WRITE_BOOKS);
    if (ids.some(x => !/^[1-9]\d*$/.test(x)))
      fail('BOOKSTACK_WRITE_BOOKS debe ser una lista de IDs numéricos separados por comas.');
    values.write_books = ids.map(Number);
    values.write_enabled = ids.length > 0 || Boolean(values.write_shelves?.length);
  }
  if (env.BOOKSTACK_WRITE_SHELVES !== undefined) {
    const ids = splitList(env.BOOKSTACK_WRITE_SHELVES);
    if (ids.some(x => !/^[1-9]\d*$/.test(x)))
      fail('BOOKSTACK_WRITE_SHELVES debe ser una lista de IDs numéricos separados por comas.');
    values.write_shelves = ids.map(Number);
    values.write_enabled = ids.length > 0 || Boolean(values.write_books?.length);
  }
  if (values.write_all === true) values.write_enabled = true;
  // Perfil para modelos locales pequeños: menos texto por llamada (leer el prompt es lo que más tarda en CPU).
  if (env.BOOKSTACK_PROFILE === 'local') {
    values.default_search_limit ??= 5;
    values.default_read_limit ??= 3000;
  } else if (env.BOOKSTACK_PROFILE) {
    fail('BOOKSTACK_PROFILE solo admite "local".');
  }
  return validateConfig(values);
}

/** Combinaciones válidas que conviene revisar. Se escriben en el registro al arrancar y con --config. */
export function configWarnings(config) {
  return [
    // Con archivo, el modo estricto solo se apaga pidiéndolo.
    config.user_tokens_file &&
      !config.require_user_token &&
      `${STRICT}=false con BOOKSTACK_USER_TOKENS_FILE: quien no esté en el archivo (una baja, un alta pendiente o un correo mal escrito) usará el token común, con todo lo que este puede leer y escribir. Quita esa variable para que se le rechace.`,
    // Quien envía su propia cabecera conoce el token Bearer, y con él podría decir que es cualquier correo del archivo.
    config.user_tokens_file &&
      config.allow_user_token_header &&
      !config.user_jwt_secret &&
      'Cabecera y archivo de tokens a la vez: quien conozca el token Bearer puede presentarse con el correo de otra persona del archivo. No lo repartas; para conexiones personales usa otra instancia, sin archivo.',
  ].filter(Boolean);
}

/** Configuración efectiva para auditar (`--config`): qué vale cada ajuste y si se ha cambiado. Sin secretos. */
export function describeConfig(config) {
  return Object.fromEntries(
    Object.entries(OPTION_GROUPS).map(([grupo, options]) => [
      grupo,
      Object.fromEntries(
        Object.entries(options).map(([k, [, optionType]]) => {
          const value = config[k];
          const shown = value === undefined ? '(sin definir)' : optionType.secret ? '(definido, oculto)' : value;
          const changed = value !== undefined && JSON.stringify(value) !== JSON.stringify(optionType.def);
          return [k, changed ? {valor: shown, por_defecto: optionType.def ?? null} : shown];
        }),
      ),
    ]),
  );
}
