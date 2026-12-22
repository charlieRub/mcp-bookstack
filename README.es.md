<p align="center"><img src="docs/img/banner.svg" alt="mcp-bookstack" width="100%"></p>

<p align="center">
  <a href="https://github.com/charlieRub/mcp-bookstack/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/charlieRub/mcp-bookstack/test.yml?branch=main&style=flat-square&label=tests" alt="Tests"></a>
  <img src="https://img.shields.io/badge/versión-0.7.1-0F172A?style=flat-square" alt="Versión 0.7.1">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licencia-MIT-blue?style=flat-square" alt="Licencia MIT"></a>
  <img src="https://img.shields.io/badge/MCP-Streamable_HTTP_%7C_stdio-6E56CF?style=flat-square" alt="MCP">
  <img src="https://img.shields.io/badge/node-22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22">
  <img src="https://img.shields.io/badge/docker-listo-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker">
</p>

<p align="center">
  <b>Tu wiki de BookStack, conectada a cualquier chat o agente de IA.</b><br>
  Busca con fuentes exactas y edita páginas tanto en <b>editor visual (WYSIWYG/HTML)</b> como en <b>Markdown</b> con confirmación humana, registro de cambios y deshacer.
</p>

<p align="center">
  <a href="#arquitectura">Arquitectura</a> &nbsp;|&nbsp;
  <a href="#compatibilidad-y-requisitos">Requisitos</a> &nbsp;|&nbsp;
  <a href="#puesta-en-marcha-rápida">Instalación</a> &nbsp;|&nbsp;
  <a href="#permisos-por-usuario-3-capas">Permisos</a> &nbsp;|&nbsp;
  <a href="#herramientas">Herramientas</a> &nbsp;|&nbsp;
  <a href="#opciones-principales">Opciones</a> &nbsp;|&nbsp;
  <a href="#organización-del-repositorio">Organización</a> &nbsp;|&nbsp;
  <a href="README.md">English</a>
</p>

---

## Qué hace

- **Respuestas exactas con enlace:** índice incremental por secciones en RAM (IPs, IPv6, CIDR, rutas UNC/Linux/Windows, códigos de error, tablas). Indica qué parte de la pregunta no está documentada (`cobertura`).
- **Compatible con editor visual (WYSIWYG) y Markdown:** detecta automáticamente el formato de cada página. Las páginas creadas con el editor visual de BookStack se editan en **HTML nativo** conservando `<div>`, `<span>`, tablas, callouts y diagramas `draw.io`; las de Markdown siguen en Markdown.
- **Escritura controlada por personas:** solo lectura por defecto. Todo cambio, alta, lote (hasta 5) o borrado a papelera sigue el flujo **propuesta → vista previa → confirmación explícita**, con `corrige` (ajustar antes de guardar) y `deshacer` (restaurar en un clic).
- **Capturas limpias y seguras:** elimina EXIF y metadatos (`clean-image`), recibe capturas del chat por `/adjuntos` (hasta 8 MiB), las sube a la galería de BookStack al confirmar y permite a modelos con visión ver las capturas de la wiki.
- **Seguridad y trazabilidad:** bloquea contraseñas, tokens, claves privadas y HTML activo (XSS) antes de guardar. Firma cada cambio con fecha, usuario/correo y cómo deshacerlo en el «Registro de cambios» de la página y en la auditoría JSONL.

## Arquitectura

<p align="center"><img src="docs/img/arquitectura-v061.jpg" alt="Diagrama de arquitectura de mcp-bookstack v0.6.1" width="100%"></p>

## Cómo se ve en acción

| Consulta con fuentes exactas | Propuesta, confirmación y registro | Página creada en BookStack con capturas |
|---|---|---|
| <img src="docs/img/openwebui-consulta.png" alt="Consulta en Open WebUI" width="100%"> | <img src="docs/img/openwebui-escritura.png" alt="Escritura en Open WebUI" width="100%"> | <img src="docs/img/bookstack-resultado.png" alt="Resultado en BookStack" width="100%"> |

## Compatibilidad y requisitos

| Componente | Versión probada / soportada | Notas |
|---|---|---|
| **BookStack** | `24.x` / `25.x` / `26.x` (API REST, verificado en `26.09.3`) | Token API con permiso *Access system API* y acceso de lectura/edición en los libros deseados |
| **Clientes MCP** | **Open WebUI `0.8.x` y `0.13+`**, Claude Code, Claude Desktop, VS Code, Cursor | Streamable HTTP (`Bearer` o `mTLS`) y `stdio` |
| **Servidor** | **Docker Engine + Compose** (o Node.js `22+`) | Sin GPU ni telemetría. ~23 MB heap con 1.000 páginas (~69 MB con 3.000 normales, ~128 MB densas) |
| **Open WebUI `0.8.x`** | `ENABLE_FORWARD_USER_INFO_HEADERS=true` | Necesario para firmar con el correo real de cada usuario, aislar confirmaciones y usar `/adjuntos` |

## Puesta en marcha rápida

```bash
git clone https://github.com/charlieRub/mcp-bookstack.git /opt/mcp-bookstack
cd /opt/mcp-bookstack
cp mcp.env.example mcp.env && chmod 600 mcp.env
openssl rand -hex 32        # pegar en MCP_BEARER_TOKEN
nano mcp.env                # configurar BOOKSTACK_URL, BOOKSTACK_TOKEN_ID y BOOKSTACK_TOKEN_SECRET
docker compose up -d --build
curl -s http://127.0.0.1:8765/healthz   # ok
```

> Por defecto escucha solo en `127.0.0.1:8765` en modo solo lectura. Para conectarlo desde otro servidor (como Open WebUI), colócalo detrás de tu proxy inverso ([ejemplo nginx](deploy/nginx-mcp-bookstack.conf.example)) y añade el host a `MCP_ALLOWED_HOSTS`.

### Conectar un cliente

<details open>
<summary><b>Open WebUI</b></summary>

1. **Panel de administración → Ajustes → Integraciones → `+`**: tipo **MCP (Streamable HTTP)**, URL `https://<host>/mcp-bookstack/mcp` (o `http://mcp-bookstack:8765/mcp` si comparten red Docker), autenticación **Bearer**, ID `bookstack`.
2. Activa la herramienta **bookstack** en tu modelo o chat. En Open WebUI `0.8.x`, activa `ENABLE_FORWARD_USER_INFO_HEADERS=true` y pon `BOOKSTACK_REQUIRE_FORM=false` en `mcp.env`.
3. Para subir capturas desde el chat, instala el filtro [examples/open-webui/filtro-capturas.py](examples/open-webui/filtro-capturas.py).

</details>

<details>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add --transport http bookstack https://wiki.example.com/mcp-bookstack/mcp \
  --header "Authorization: Bearer $BOOKSTACK_MCP_TOKEN"
```

</details>

<details>
<summary><b>Claude Desktop / VS Code (stdio)</b></summary>

```json
{
  "mcpServers": {
    "bookstack": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "--env-file", "/opt/mcp-bookstack/mcp.env",
               "--entrypoint", "node", "mcp-bookstack:0.7.1", "src/cli.mjs"]
    }
  }
}
```

Con `stdio`, el token de `mcp.env` es el de quien lo ejecuta: usa un `mcp.env` propio, sin `BOOKSTACK_USER_TOKENS_FILE`.

</details>

## Permisos por usuario (3 capas)

Cada persona busca, lee y escribe con **su propia cuenta de BookStack**. Lo que no puede ver en la wiki no existe para ella en el chat: ni en los resultados, ni en los recuentos, ni en los avisos.

```mermaid
flowchart LR
  U(["Usuario"]) --> O
  O["<b>1 · Open WebUI</b><br/>Grupos: quién tiene la herramienta<br/>JWT firmado: quién pregunta<br/>Elicitation: acepta cada cambio"]
  O -->|"Bearer + JWT"| M
  M["<b>2 · mcp-bookstack</b><br/>Verifica el JWT<br/>Usa el token personal<br/>Busca en su vista filtrada"]
  M -->|"token de esa persona"| B
  B["<b>3 · BookStack</b><br/>Roles por estantería y libro<br/>Firma la revisión con su cuenta"]
```

### Configurarlo paso a paso

Ejemplo: Ana edita el libro «Redes» y Luis solo lo consulta.

**1. BookStack: qué puede hacer cada uno.** En *Ajustes → Roles*, crea `Wiki lectura` y `Wiki edición`, los dos con **API de sistema de acceso** (*Access system API*), y da a `Wiki edición` también **Exportar contenido** (hace falta para editar páginas del editor visual). En los permisos de cada libro, marca *Ver* para los dos roles y *Crear* y *Actualizar* solo para `Wiki edición`. Los permisos de una estantería no pasan solos a sus libros: usa *Copiar permisos a los libros*. Después crea un token de API en el perfil de cada persona.

**2. Da de alta a cada persona.** Con el contenedor ya en marcha, pide el token sin mostrarlo, lo prueba contra BookStack y lo guarda con permisos `0600`:

```bash
docker compose exec mcp-bookstack node src/cli.mjs tokens set ana@example.com
docker compose exec mcp-bookstack node src/cli.mjs tokens set luis@example.com
```

**3. Actívalo en `mcp.env`** y aplica los cambios con `docker compose up -d`. Hazlo después del paso 2: si el archivo no existe, el servidor no arranca.

```bash
# Con este archivo, quien no esté en él no entra (BOOKSTACK_REQUIRE_USER_TOKEN=true implícito)
BOOKSTACK_USER_TOKENS_FILE=/data/user-tokens.json
BOOKSTACK_USER_TOKEN_HELP=Pide tu alta al equipo de IT
# Identidad firmada: openssl rand -hex 32, y el mismo valor en Open WebUI
MCP_USER_JWT_SECRET=
# Escritura: el límite real lo ponen los roles de BookStack
BOOKSTACK_WRITE_ALL=true
BOOKSTACK_WRITE_USERS=ana@example.com
BOOKSTACK_REQUIRE_FORM=true
```

`BOOKSTACK_TOKEN_ID` y `_SECRET` pasan a ser opcionales. Si los dejas, con una cuenta de solo lectura que vea toda la wiki, sirven para construir el índice de búsqueda.

**4. Open WebUI (`0.14.3`): quién pregunta.** Da acceso a la herramienta solo a los grupos que la necesiten, cierra el registro o usa SSO, y define:

```bash
ENABLE_FORWARD_USER_INFO_HEADERS=true
# El mismo valor que MCP_USER_JWT_SECRET
FORWARD_USER_INFO_HEADER_JWT_SECRET=
FORWARD_USER_INFO_HEADER_JWT_EXPIRES_SECONDS=1800
```

Open WebUI firma el JWT una vez por mensaje. Con los 300 s por defecto caducaría si alguien tarda más de cinco minutos en aceptar un cambio.

**5. Compruébalo y adminístralo.** Todo se aplica sin reiniciar:

```console
$ docker compose exec mcp-bookstack node src/cli.mjs tokens check
correo           | estado   | libros_visibles
ana@example.com  | OK       | 12
luis@example.com | CADUCADO | —
- luis@example.com: Ha caducado: amplía su fecha en BookStack o crea otro.
```

| Orden | Para qué |
|---|---|
| `tokens set <correo>` | Alta o cambio de token |
| `tokens check` | Probar todos los tokens. Termina con `1` si alguno falla: sirve para una tarea programada |
| `tokens list` | Ver quién está dado de alta |
| `tokens remove <correo>` | Baja: su siguiente petición se rechaza |

### Qué ve cada uno

| En el chat | Luis (lectura) | Ana (edición) | Alguien sin token |
|---|---|---|---|
| Buscar y leer «Redes» | Sí | Sí | `USER_TOKEN_REQUIRED`, con tu texto de ayuda |
| Buscar algo de un libro que no puede ver | «No está documentado» | «No está documentado» | `USER_TOKEN_REQUIRED` |
| Pedir un cambio en «Redes» | `USER_READ_ONLY` | Propuesta → formulario → guardado | `USER_TOKEN_REQUIRED` |
| Autor en el historial de BookStack | — | Ana | — |

Límites y supuestos de seguridad: [SECURITY.md](SECURITY.md).

## Capturas desde el chat (`filtro-capturas.py`)

Los servidores MCP no reciben directamente las imágenes que una persona pega en el chat de Open WebUI. Para poder adjuntar capturas al crear o editar páginas en BookStack, se incluye la función de Open WebUI [examples/open-webui/filtro-capturas.py](examples/open-webui/filtro-capturas.py) (`1.0.3`), que actúa junto con `BOOKSTACK_CHAT_IMAGES=true`.

### Cómo funciona internamente

1. **`inlet()` intercepta los mensajes con imágenes** antes de enviarlos al modelo.
2. **Lee la conexión `bookstack` directamente de Open WebUI** (`Config.get('tool_server.connections')`), reutilizando la URL (`/mcp` → `/adjuntos`) y el `MCP_BEARER_TOKEN` sin copiar ningún secreto en el código del filtro.
3. **Limpia cada imagen desde sus píxeles (`redibujar`):** abre la imagen con Pillow (solo PNG/JPEG/WEBP/GIF, máximo 50 MP y lado de 4096 px, con semáforo de 2 en paralelo), corrige orientación EXIF y genera un PNG/JPEG nuevo solo con los píxeles (elimina EXIF, ubicación y datos incrustados). El servidor MCP vuelve a validarla y limpiarla por su cuenta.
4. **Identidad y caché:** si Open WebUI tiene `FORWARD_USER_INFO_HEADER_JWT_SECRET`, el filtro firma y envía `X-OpenWebUI-User-Jwt` (HS256); si no, envía `X-OpenWebUI-User-Email`. Cachea las capturas ya entregadas en el chat por `(correo, chat, sha256)` para no reenviarlas en turnos siguientes y aplica un presupuesto total de 18 s por mensaje para no bloquear el chat si el MCP no responde.
5. **Etiqueta `adjunto:N` sin subir nada todavía:** el MCP guarda la captura temporalmente en memoria ligada a esa persona y chat y devuelve su número `N`; el filtro inserta `[La captura anterior es adjunto:N]`. El modelo propone `![descripción](adjunto:N)` y **solo cuando la persona acepta el cambio** el MCP sube la captura a la galería de BookStack y la enlaza en la página.

### Instalación en Open WebUI `0.14.x`

1. En `mcp.env`, activa `BOOKSTACK_CHAT_IMAGES=true` (y `BOOKSTACK_GET_IMAGE=true` si quieres que modelos con visión vean capturas existentes de la wiki).
2. En Open WebUI: **Espacio de trabajo → Funciones → `+`** → pega [examples/open-webui/filtro-capturas.py](examples/open-webui/filtro-capturas.py) → **Guardar** y actívala en tu modelo de BookStack.
3. **Ver capturas existentes (`get_image`):** en Open WebUI `0.14.x` funciona de forma nativa sin instalar nada adicional. *(Solo en versiones antiguas como `0.8.x` era necesaria la herramienta puente [examples/open-webui/herramienta-capturas.py](examples/open-webui/herramienta-capturas.py).)*

## Herramientas

| Herramienta | Qué hace | Modo |
|---|---|---|
| `search` | Búsqueda por secciones con texto exacto, enlaces y `cobertura` (lo que no está documentado) | Lectura |
| `read_page` | Lee de 1 a 4 páginas completas (con paginación, secciones, enlaces e índice de capturas) | Lectura |
| `wiki_map` | Árbol completo (`estantes → libros → capítulos`), libros editables y páginas parecidas | Lectura |
| `list_content` | Listado paginado de estantes, libros, capítulos o páginas | Lectura |
| `get_image` | Devuelve una captura limpia de una página para modelos con visión | Lectura (opc.) |
| `read_container`, `recent_changes`, `health` | Contenido de un contenedor, cambios recientes y estado de conexión | Lectura (opc.) |
| `report_missing_doc` | Registra preguntas sin documentar en `huecos.jsonl` (permisos `0600`, correos redactados) | Registro |
| `propose_page_update` | Prepara ediciones (`replace_text`, `add_table_row`, `add_section`, `append_to_section`, `replace_section`, `remove_section`), renombrar, mover, etiquetas, `corrige` y `deshacer` | Escritura |
| `propose_new_page` | Prepara una página, capítulo, libro o estante nuevos (incluso combinados en una propuesta) | Escritura |
| `propose_delete_page` | Prepara el envío de una página a la papelera de BookStack (`BOOKSTACK_ALLOW_DELETE=true`) | Escritura (opc.) |
| `apply_change` | Aplica de 1 a 5 propuestas confirmadas en secuencia con control de conflictos (`STALE`; informa `PARTIAL` si falla alguna posterior) | Escritura |

## Opciones principales

Referencia completa: [docs/OPCIONES.md](docs/OPCIONES.md) · Plantilla: [mcp.env.example](mcp.env.example).

| Variable | Por defecto | Para qué sirve |
|---|---|---|
| `BOOKSTACK_URL` | *(obligatoria)* | URL base de BookStack (sin `/api`). Exige HTTPS salvo `BOOKSTACK_ALLOW_HTTP=true` |
| `BOOKSTACK_TOKEN_ID` / `_SECRET` | *(obligatorias)* | Credenciales del token API de BookStack |
| `MCP_BEARER_TOKEN` | *(obligatoria en HTTP)* | Token compartido (`≥ 32` caracteres) para Streamable HTTP |
| `MCP_ALLOWED_HOSTS` | `localhost:8765` | Cabeceras `Host` permitidas (protección anti DNS rebinding) |
| `BOOKSTACK_WRITE_BOOKS` | *(vacío)* | IDs de libros donde se permite escribir (separados por comas) |
| `BOOKSTACK_WRITE_SHELVES` | *(vacío)* | IDs de estantes donde se permite escribir |
| `BOOKSTACK_WRITE_ALL` | `false` | Permite escribir en todos los libros visibles (y crear estantes) |
| `BOOKSTACK_ALLOW_DELETE` | `false` | Activa `propose_delete_page` (solo papelera, nunca libros ni estantes) |
| `BOOKSTACK_CHAT_IMAGES` | `false` | Activa `POST /adjuntos` para subir capturas desde el chat (hasta 8 MiB) |
| `BOOKSTACK_REQUIRE_FORM` | `false` | Exige modal MCP Elicitation (`true` recomendado en Open WebUI `0.13+`/`0.14+`; dejar en `false` en `0.8.x`) |
| `BOOKSTACK_USER_TOKENS_FILE` | *(vacío)* | Mapa JSON `0600` (`correo → token_id:token_secret`) para permisos de lectura/escritura por usuario (recarga en caliente) |
| `BOOKSTACK_REQUIRE_USER_TOKEN` | `true` con el archivo; si no, `false` | Exige token personal en cada petición (`USER_TOKEN_REQUIRED` si falta; nunca cae al token común) |
| `BOOKSTACK_USER_TOKEN_HELP` | *(vacío)* | Texto que recibe quien no tiene token, p. ej. `Pide tu alta al equipo de IT` |
| `MCP_USER_JWT_SECRET` | *(vacío)* | Secreto (`≥ 32` caracteres) igual a `FORWARD_USER_INFO_HEADER_JWT_SECRET` de Open WebUI. Solo se admite la identidad firmada |
| `BOOKSTACK_ALLOW_USER_TOKEN_HEADER` | `false` | Acepta cabecera `X-BookStack-Token: <id>:<secret>` por petición (conexiones personales; dejar `false` si usas el archivo) |
| `BOOKSTACK_TICKET_PATTERN` | *(vacío)* | Expresión regular opcional para exigir ticket (ej. `^INC\d{4,6}$`) |
| `BOOKSTACK_PUBLIC_URL` | `BOOKSTACK_URL` | URL pública usada en los enlaces si el MCP entra por loopback o red Docker |

## Organización del repositorio

```text
mcp-bookstack/
├── src/
│   ├── cli.mjs             # Punto de entrada (--stdio, --http, --https mTLS)
│   ├── server.mjs          # Herramientas MCP, esquemas Zod y confirmación sellada
│   ├── write.mjs           # Propuestas, bloqueos, lotes, deshacer y control de conflictos
│   ├── html-edit.mjs       # Edición HTML nativa para editor visual (WYSIWYG)
│   ├── markdown-edit.mjs   # Edición Markdown, tablas, secciones y registro de cambios
│   ├── search-index.mjs    # Índice incremental por secciones en RAM
│   ├── secrets.mjs         # Detector de contraseñas, tokens, claves privadas y URLs
│   ├── clean-image.mjs     # Limpieza de EXIF/metadatos y re-codificación PNG/JPEG
│   ├── identity.mjs        # Identidad de Open WebUI: JWT firmado o cabecera
│   ├── user-tokens.mjs     # Token personal, sesiones y vista de cada persona
│   ├── tokens-cli.mjs      # Orden «tokens»: set, remove, list y check
│   └── bookstack-api.mjs   # Cliente REST endurecido (anti-SSRF y rate-limit)
├── test/                   # 383 tests unitarios/integración + 27 tests hostiles/ReDoS
├── deploy/                 # Ejemplo de proxy inverso (nginx)
├── examples/open-webui/    # Filtro de capturas para Open WebUI
├── prompts/                # Prompt opcional para asistentes dedicados
└── docs/                   # OPCIONES.md, AGENTES.md, AUDITORIA.md, img/
```

## Seguridad y documentación adicional

- **Modelo de seguridad:** [SECURITY.md](SECURITY.md)
- **Auditoría y trazabilidad:** [docs/AUDITORIA.md](docs/AUDITORIA.md)
- **Guía para agentes:** [docs/AGENTES.md](docs/AGENTES.md)
- **Historial de cambios:** [CHANGELOG.md](CHANGELOG.md)
- **Verificación local:** `npm run security:gate` (ESLint + Prettier + `npm audit` + 383 tests + 27 hostiles)

## Licencia

[MIT](LICENSE)
