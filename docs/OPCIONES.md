# Opciones del MCP

> Generado por `npm run docs:options` desde `src/config.mjs`. No lo edites a mano: un test comprueba que coincide.

Hay 75 opciones, pero solo **tres son obligatorias**: `BOOKSTACK_URL`, `BOOKSTACK_TOKEN_ID` y `BOOKSTACK_TOKEN_SECRET` (las dos últimas, no si se exige un token por persona). Los demás valores por defecto son los que mejor resultado dieron en las pruebas.

Se pueden dar como variables de entorno o en un JSON con permisos 600 (`BOOKSTACK_CONFIG_FILE`) usando el nombre de la columna «En el JSON». Si están en los dos sitios, gana la variable.

Para ver la configuración efectiva, sin secretos: `node src/cli.mjs --config` (en Docker: `docker exec mcp-bookstack node src/cli.mjs --config`).

## Conexión con BookStack

| Variable | En el JSON | Por defecto | Valores | Para qué sirve |
|---|---|---|---|---|
| `BOOKSTACK_URL` | `base_url` | **obligatoria** | URL | Raíz de BookStack, sin /api. HTTPS salvo localhost. |
| `BOOKSTACK_PUBLIC_URL` | `public_url` | — | URL | URL que abren los navegadores (enlaces e imágenes). Si falta, la misma. |
| `BOOKSTACK_TOKEN_ID` | `token_id` | **obligatoria** salvo con `BOOKSTACK_REQUIRE_USER_TOKEN` | sin espacios, tildes ni «:» | ID del token de API. |
| `BOOKSTACK_TOKEN_SECRET` | `token_secret` | **obligatoria** salvo con `BOOKSTACK_REQUIRE_USER_TOKEN` | sin espacios, tildes ni «:» | Secreto del token de API. |
| `BOOKSTACK_CA_FILE` | `bookstack_ca_file` | — | hasta 500 caracteres | CA corporativa (.pem) si el certificado es interno. |
| `BOOKSTACK_ALLOW_HTTP` | `allow_http` | `false` | true / false | Permite HTTP sin cifrar hacia un equipo remoto. Solo laboratorio. |
| `BOOKSTACK_PROXY_URL` | `proxy_url` | — | URL | Proxy CONNECT para llegar a BookStack, sin credenciales en la URL. |
| `BOOKSTACK_PROXY_AUTHORIZATION` | `proxy_authorization` | — | hasta 2000 caracteres, sin tildes ni saltos de línea | Cabecera de autorización del proxy. |

## Token de BookStack por persona (opcional)

| Variable | En el JSON | Por defecto | Valores | Para qué sirve |
|---|---|---|---|---|
| `BOOKSTACK_ALLOW_USER_TOKEN_HEADER` | `allow_user_token_header` | `false` | true / false | Acepta en cada petición la cabecera X-BookStack-Token: <token_id>:<token_secret>. BookStack aplica los permisos de esa cuenta, también al leer y buscar. Si es false, la cabecera se ignora. |
| `BOOKSTACK_USER_TOKENS_FILE` | `user_tokens_file` | — | hasta 500 caracteres | JSON con permisos 600 que asigna a cada correo su token: {"ana@example.com": "id:secreto"}, o {"token_id", "token_secret"} como valor. La persona se identifica por el correo que envía Open WebUI. Se relee solo al cambiar. Se administra con «node src/cli.mjs tokens». |
| `BOOKSTACK_REQUIRE_USER_TOKEN` | `require_user_token` | `true` con `BOOKSTACK_USER_TOKENS_FILE`; si no, `false` | true / false | Exige un token personal: sin él, la petición se rechaza (USER_TOKEN_REQUIRED) y nunca se usa el token común, que pasa a ser opcional (si se da, solo sirve para construir el índice). Con archivo de tokens se activa solo; false hace que quien no esté en él use el token común. |
| `BOOKSTACK_USER_TOKEN_HELP` | `user_token_help` | — | hasta 300 caracteres | Texto que se añade al error de quien no tiene token, para decirle a quién acudir (p. ej. «Pide tu alta al equipo de IT»). |
| `MCP_USER_JWT_SECRET` | `user_jwt_secret` | — | 32 caracteres o más, sin tildes ni saltos de línea | El mismo valor que FORWARD_USER_INFO_HEADER_JWT_SECRET en Open WebUI. Con él, cada llamada debe traer un X-OpenWebUI-User-Jwt válido (HS256) y las cabeceras planas de usuario dejan de contar. Sin él, se usa X-OpenWebUI-User-Email. |

## Permisos y escritura

| Variable | En el JSON | Por defecto | Valores | Para qué sirve |
|---|---|---|---|---|
| `BOOKSTACK_ALLOWED_USERS` | `allowed_users` | vacío | correos separados por comas; *@dominio = todo el dominio | Quién puede usar el MCP, por el correo con el que entra en el chat. Vacío = quien deje entrar el cliente. Se comprueba en cada llamada, también para las cuentas de administración. |
| `BOOKSTACK_WRITE_USERS` | `write_users` | vacío | correos separados por comas; *@dominio = todo el dominio | De ellos, quién puede proponer y guardar cambios; el resto solo consulta. Vacío = todos los que pueden usarlo. |
| `BOOKSTACK_TOOLS` | `enabled_tools` | todas | search, read_page, get_image, list_content, read_container, wiki_map, recent_changes, health | Herramientas de lectura que ve el modelo. Recomendado: search,read_page,list_content, y wiki_map si se escribe. |
| `BOOKSTACK_WRITE_BOOKS` | `write_books` | vacío | IDs separados por comas | Libros donde se puede escribir. Vacío = solo lectura. |
| `BOOKSTACK_WRITE_SHELVES` | `write_shelves` | vacío | IDs separados por comas | Estantes donde se puede escribir: sus libros se pueden editar y se pueden crear libros nuevos en ellos. |
| `BOOKSTACK_WRITE_ALL` | `write_all` | `false` | true / false | Escribir en cualquier libro que permitan los permisos del usuario de BookStack, y crear estantes. El límite lo ponen los roles de BookStack. |
| — | `write_enabled` | `false` | true / false | Solo en el archivo JSON; con variables se activa al indicar BOOKSTACK_WRITE_BOOKS, BOOKSTACK_WRITE_SHELVES o BOOKSTACK_WRITE_ALL. |
| `BOOKSTACK_WRITE_DRY_RUN` | `write_dry_run` | `false` | true / false | Ensayo: propone cambios pero nunca los guarda. |
| `BOOKSTACK_ALLOW_DELETE` | `allow_delete` | `false` | true / false | Permite enviar páginas a la papelera de BookStack (de una en una, con propuesta y confirmación). Nunca borra libros ni estantes. |
| `BOOKSTACK_CONFIRM_FORM` | `confirm_form` | `true` | true / false | Si el cliente admite formularios MCP (elicitation, p. ej. Open WebUI), apply_change pide a la persona que acepte el cambio en uno. |
| `BOOKSTACK_REQUIRE_FORM` | `require_form` | `false` | true / false | No guarda nada sin ese formulario: si el cliente no lo admite, no se puede escribir. Recomendado con Open WebUI. |
| `BOOKSTACK_CHAT_IMAGES` | `chat_images` | `false` | true / false | Admite capturas adjuntas en el chat (POST /adjuntos) para subirlas a BookStack al aceptar un cambio. Solo PNG y JPEG, rehechos sin metadatos. Necesita el filtro de Open WebUI. |
| `BOOKSTACK_WRITE_AUTHOR` | `write_author` | — | hasta 80 caracteres | Autor del registro de cambios si no llega el usuario. |
| `BOOKSTACK_WRITE_MAX_CHARS` | `write_max_chars` | `100000` | 200–500000 | Tamaño máximo del texto de un cambio. |
| `BOOKSTACK_TICKET_PATTERN` | `ticket_pattern` | — | hasta 200 caracteres | Formato obligatorio del ticket, como expresión regular que debe cumplir el ticket entero (p. ej. [A-Z]+-[0-9]+). Usa un patrón sencillo: se evalúa con cada propuesta. Vacío = el ticket es opcional y libre. |
| `BOOKSTACK_PROPOSAL_TTL_MS` | `proposal_ttl_ms` | `900000` | 30000–3600000 | Tiempo para confirmar una propuesta (15 min). |

## Registro y auditoría

| Variable | En el JSON | Por defecto | Valores | Para qué sirve |
|---|---|---|---|---|
| `BOOKSTACK_AUDIT` | `audit` | `true` | true / false | Una línea JSON por operación, sin documentos, consultas ni secretos. |
| `GAPS_FILE` | `gaps_file` | — | hasta 500 caracteres | Archivo donde se anotan los temas no documentados. |
| `BOOKSTACK_DEBUG_QUERIES` | `debug_queries` | `false` | true / false | Escribe las consultas en el registro. Solo para diagnóstico: son datos de las personas. |

## Búsqueda

| Variable | En el JSON | Por defecto | Valores | Para qué sirve |
|---|---|---|---|---|
| `BOOKSTACK_INDEX` | `index_enabled` | `true` | true / false | Índice propio por secciones, en memoria. Sin él se usa el buscador de BookStack. |
| `BOOKSTACK_STDIO_INDEX` | `stdio_index` | `false` | true / false | Usa también el índice en modo stdio (cada proceso construye el suyo). |
| `BOOKSTACK_INDEX_MAX_PAGES` | `index_max_pages` | `5000` | 100–100000 | Páginas como máximo en el índice propio (memoria). Si hay más, o si no caben en la memoria del proceso, se usa el buscador de BookStack y se avisa en el registro. |
| `BOOKSTACK_INDEX_REFRESH_S` | `index_refresh_s` | `60` | 30–86400 | Cada cuánto se buscan cambios en BookStack. |
| `INDEX_BOOK_CONTEXT` | `index_book_context` | `true` | true / false | El nombre del libro y del capítulo cuentan en la búsqueda. |
| `INDEX_SKIP_META` | `index_skip_meta` | `true` | true / false | No indexa las secciones «Registro de cambios». |
| `THIN_PAGE_CHARS` | `thin_page_chars` | `300` | 0–5000 | Por debajo de este tamaño, una página se considera pobre. |
| `THIN_PAGE_PENALTY` | `thin_page_penalty` | `0.5` | 0–1 | Cuánto bajan las páginas pobres: su puesto en cada lista se divide por este factor (0,5 = el doble de abajo, pero la que mejor coincide sigue primera; 1 = no bajarlas; 0 = no mostrarlas). |
| `PER_PAGE_CAP` | `per_page_cap` | `3` | 1–10 | Secciones como máximo de cada página. |
| `FIRST_PAGE_CAP` | `first_page_cap` | `4` | 1–10 | Secciones como máximo de la primera página. |
| `SECTION_CHARS` | `section_chars` | `1800` | 400–8000 | Caracteres de cada sección enviados al modelo; si se recorta, se avisa. |
| `CONTEXT_NEIGHBOR` | `context_neighbor` | `true` | true / false | Añade la sección siguiente cuando la encontrada es corta. |
| `EXACT_BOOST` | `exact_boost` | `0` | 0–10 | Refuerzo de identificadores (SRV-01, INC123). 0 = automático: 1,5 sin embeddings. |
| `BOOKSTACK_SEARCH_LIMIT` | `default_search_limit` | `10` | 1–20 | Resultados por defecto (el índice da como mucho 8). |
| `BOOKSTACK_READ_LIMIT` | `default_read_limit` | `20000` | 500–20000 | Caracteres por defecto al leer una página. |
| `BOOKSTACK_MATCH_PAGES` | `search_match_pages` | `6` | 0–10 | Sin índice: páginas de las que se extraen líneas. |

## Embeddings (opcional)

| Variable | En el JSON | Por defecto | Valores | Para qué sirve |
|---|---|---|---|---|
| `EMBED_URL` | `embed_url` | — | URL | Servidor de embeddings: …/v1/embeddings (compatible con OpenAI) o …/api/embed (Ollama). Sin él, búsqueda por palabras. |
| `EMBED_MODEL` | `embed_model` | — | hasta 200 caracteres | Modelo de embeddings. Con «embeddinggemma» se aplican sus plantillas oficiales. |
| `EMBED_API_KEY` | `embed_api_key` | — | hasta 500 caracteres, sin tildes ni saltos de línea | Clave del servidor de embeddings. |
| `EMBED_QUERY_PREFIX` | `embed_query_prefix` | — | hasta 500 caracteres | Texto delante de la pregunta, si el modelo lo pide. |
| `EMBED_DOC_TEMPLATE` | `embed_doc_template` | — | hasta 500 caracteres | Plantilla del texto: {book} {chapter} {title} {head} {text}. |
| `EMBED_CACHE_FILE` | `embed_cache_file` | — | hasta 500 caracteres | Caché de vectores en disco (sin el texto de las páginas). |
| `EMBED_MAX_CHARS` | `embed_max_chars` | `2000` | 200–8000 | Texto máximo por vector. |
| `EMBED_BATCH` | `embed_batch` | `16` | 1–256 | Secciones por petición. |
| `EMBED_NUM_CTX` | `embed_num_ctx` | `2048` | 256–32768 | Contexto del modelo (solo Ollama). |
| `EMBED_TIMEOUT_MS` | `embed_timeout_ms` | `180000` | 5000–900000 | Plazo de cada petición. |
| `SEMANTIC_WEIGHT` | `semantic_weight` | `8` | 0–1000 | Peso del significado frente a las palabras. |
| `FUSION_K` | `fusion_k` | `20` | 1–200 | Constante de la fusión de listas (RRF). |

## Reordenador (opcional)

| Variable | En el JSON | Por defecto | Valores | Para qué sirve |
|---|---|---|---|---|
| `RERANK_URL` | `rerank_url` | — | URL | Servidor de rerank (…/v1/rerank) que reordena los mejores resultados. |
| `RERANK_MODEL` | `rerank_model` | — | hasta 200 caracteres | Modelo de rerank. |
| `RERANK_API_KEY` | `rerank_api_key` | — | hasta 500 caracteres, sin tildes ni saltos de línea | Clave del servidor de rerank. |
| `RERANK_TOP` | `rerank_top` | `20` | 2–100 | Resultados que se reordenan. |
| `RERANK_MAX_CHARS` | `rerank_max_chars` | `1500` | 200–8000 | Texto máximo por resultado. |
| `RERANK_TIMEOUT_MS` | `rerank_timeout_ms` | `30000` | 1000–300000 | Plazo de la petición. |

## Límites

| Variable | En el JSON | Por defecto | Valores | Para qué sirve |
|---|---|---|---|---|
| `BOOKSTACK_REQUEST_TIMEOUT_MS` | `request_timeout_ms` | `10000` | 50–60000 | Plazo de cada intento contra BookStack. |
| `BOOKSTACK_REQUEST_BUDGET_MS` | `request_budget_ms` | `20000` | 100–120000 | Plazo de una petición con cola y reintentos. |
| `BOOKSTACK_OPERATION_TIMEOUT_MS` | `operation_timeout_ms` | `30000` | 200–180000 | Plazo total de una herramienta. |
| `BOOKSTACK_MAX_RETRIES` | `max_retries` | `2` | 0–4 | Reintentos de lecturas (429, 502, 503, 504). Las escrituras nunca se reintentan. |
| `BOOKSTACK_CONCURRENCY` | `concurrency` | `4` | 1–8 | Peticiones simultáneas a BookStack. El indexado deja siempre una libre para las personas. |
| `BOOKSTACK_MAX_QUEUE` | `max_queue` | `16` | 0–100 | Peticiones en espera antes de responder «ocupado». |
| `BOOKSTACK_MAX_RESPONSE_BYTES` | `max_response_bytes` | `2097152` | 1024–8388608 | Respuesta máxima de BookStack. |
| `BOOKSTACK_MAX_OUTPUT_CHARS` | `max_output_chars` | `40000` | 1000–60000 | Respuesta máxima de una herramienta. |
| `BOOKSTACK_MAX_IMAGE_BYTES` | `max_image_bytes` | `8388608` | 10240–8388608 | Tamaño máximo de una captura (por defecto 8 MiB, igual que /adjuntos). |

## Tokens por persona desde la terminal

En Docker, delante: `docker compose exec mcp-bookstack`. Usan `--file <ruta>`, `BOOKSTACK_USER_TOKENS_FILE` o `/data/user-tokens.json`, y nunca muestran un secreto.

| Orden | Qué hace |
|---|---|
| `node src/cli.mjs tokens set <correo>` | Alta o cambio de token. Lo pide sin mostrarlo (o `--token <id:secreto>`, o por la entrada) y lo prueba contra BookStack (salvo con `--no-verify`). |
| `node src/cli.mjs tokens remove <correo>` | Baja. |
| `node src/cli.mjs tokens list` | Correos y principio del ID de su token. |
| `node src/cli.mjs tokens check` | Revisa el archivo y prueba cada token. Termina con 1 si algo falla. |

## Arranque y red

| Variable | Para qué sirve |
|---|---|
| `BOOKSTACK_CONFIG_FILE` | JSON de configuración con permisos 600. |
| `BOOKSTACK_PROFILE` | `local`: menos texto por llamada (5 resultados, 3000 caracteres) para modelos pequeños en CPU. |
| `MCP_HOST`, `MCP_PORT` | Escucha del modo `--http` (`127.0.0.1`, `8765`; la imagen Docker usa `0.0.0.0`). |
| `MCP_BEARER_TOKEN` o `MCP_BEARER_TOKEN_FILE` | Token que debe presentar el cliente (32 caracteres o más). |
| `MCP_ALLOWED_HOSTS` | Cabeceras `Host` admitidas, separadas por comas. |
| `BOOKSTACK_HTTP_CONFIG_FILE` | Alternativa a las cuatro anteriores en un JSON. |
| `BOOKSTACK_MTLS_CONFIG_FILE` | JSON del modo `--https` (ver `examples/mtls.example.json`). |
| `NODE_EXTRA_CA_CERTS` | CA interna para los servidores de embeddings y rerank por HTTPS. |
