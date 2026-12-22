<p align="center"><img src="docs/img/banner.svg" alt="mcp-bookstack" width="100%"></p>

<p align="center">
  <a href="https://github.com/charlieRub/mcp-bookstack/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/charlieRub/mcp-bookstack/test.yml?branch=main&style=flat-square&label=tests" alt="Tests"></a>
  <img src="https://img.shields.io/badge/versión-0.7.0-0F172A?style=flat-square" alt="Versión 0.7.0">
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
               "--entrypoint", "node", "mcp-bookstack:0.7.0", "src/cli.mjs"]
    }
  }
}
```

</details>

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
| `BOOKSTACK_REQUIRE_USER_TOKEN` | `false` | Exige token personal en cada petición (`USER_TOKEN_REQUIRED` si falta; nunca cae al token común) |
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
│   └── bookstack-api.mjs   # Cliente REST endurecido (anti-SSRF y rate-limit)
├── test/                   # 358 tests unitarios/integración + 27 tests hostiles/ReDoS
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
- **Verificación local:** `npm run security:gate` (ESLint + Prettier + `npm audit` + 358 tests + 27 hostiles)

## Licencia

[MIT](LICENSE)
