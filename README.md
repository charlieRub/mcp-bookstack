<p align="center"><img src="docs/img/banner.svg" alt="mcp-bookstack" width="100%"></p>

<p align="center">
  <a href="https://github.com/charlieRub/mcp-bookstack/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/charlieRub/mcp-bookstack/test.yml?branch=main&style=flat-square&label=tests" alt="Tests"></a>
  <img src="https://img.shields.io/badge/version-0.7.1-0F172A?style=flat-square" alt="Version 0.7.1">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/MCP-Streamable_HTTP_%7C_stdio-6E56CF?style=flat-square" alt="MCP: Streamable HTTP and stdio">
  <img src="https://img.shields.io/badge/node-22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22">
  <img src="https://img.shields.io/badge/docker-ready-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker">
</p>

<p align="center">
  <b>Your BookStack wiki, inside any AI chat or coding agent.</b><br>
  Search with exact sources. Edit both <b>WYSIWYG (HTML)</b> and <b>Markdown</b> pages safely with human confirmation, change logs, and instant undo.
</p>

<p align="center">
  <a href="#architecture">Architecture</a> &nbsp;|&nbsp;
  <a href="#compatibility--requirements">Requirements</a> &nbsp;|&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;|&nbsp;
  <a href="#per-user-permissions-3-layers">Permissions</a> &nbsp;|&nbsp;
  <a href="#tools">Tools</a> &nbsp;|&nbsp;
  <a href="#key-options">Options</a> &nbsp;|&nbsp;
  <a href="#repository-layout">Layout</a> &nbsp;|&nbsp;
  <a href="README.es.md">Español</a>
</p>

---

## What it does

- **Exact answers with links:** Incremental section-level search index in RAM (IPs, IPv6, CIDR, UNC/Linux/Windows paths, error codes, tables). Reports undocumented parts (`cobertura`) instead of guessing.
- **Native WYSIWYG + Markdown editing:** Detects each page's format automatically. Pages created in BookStack's visual editor stay 100% native HTML (preserving `<div>`, `<span>`, tables, callouts and `draw.io` diagrams); Markdown pages stay Markdown.
- **Human-in-the-loop writes:** Read-only by default. Every edit, creation, batch (up to 5) or recycle-bin deletion goes through a **proposal → preview → explicit confirmation** flow, with `corrige` (adjust before saving) and `deshacer` (instant undo).
- **Screenshot pipeline:** Strips EXIF/metadata (`clean-image`), accepts chat screenshots via `/adjuntos` (up to 8 MiB), uploads them to BookStack's gallery on confirmation, and returns page screenshots to vision models.
- **Hardened & traceable:** Blocks passwords, API keys, private keys and active XSS HTML before saving. Signs every change in the page's «Registro de cambios» table, BookStack revision note, and JSONL audit log.

## Architecture

<p align="center"><img src="docs/img/arquitectura-v061.jpg" alt="mcp-bookstack v0.6.1 architecture diagram" width="100%"></p>

## See it in action

| Wiki search with exact sources | Proposal, confirmation & change log | Page created in BookStack with screenshots |
|---|---|---|
| <img src="docs/img/openwebui-consulta.png" alt="Search in Open WebUI" width="100%"> | <img src="docs/img/openwebui-escritura.png" alt="Write confirmation in Open WebUI" width="100%"> | <img src="docs/img/bookstack-resultado.png" alt="Result in BookStack" width="100%"> |

## Compatibility & requirements

| Component | Tested / Supported | Notes |
|---|---|---|
| **BookStack** | `24.x` / `25.x` / `26.x` (REST API, verified on `26.09.3`) | API token with *Access system API* + read/edit permissions on target books |
| **MCP Clients** | **Open WebUI `0.8.x` & `0.13+`**, Claude Code, Claude Desktop, VS Code, Cursor | Streamable HTTP (`Bearer` or `mTLS`) and `stdio` |
| **Runtime** | **Docker Engine + Compose** (or Node.js `22+`) | No GPU, no telemetry. ~23 MB heap for 1,000 pages (~69 MB for 3,000 normal pages, ~128 MB dense) |
| **Open WebUI `0.8.x` extras** | `ENABLE_FORWARD_USER_INFO_HEADERS=true` | Required for per-user attribution, confirmation isolation, and `/adjuntos` screenshots |

## Quick start

```bash
git clone https://github.com/charlieRub/mcp-bookstack.git /opt/mcp-bookstack
cd /opt/mcp-bookstack
cp mcp.env.example mcp.env && chmod 600 mcp.env
openssl rand -hex 32        # paste into MCP_BEARER_TOKEN
nano mcp.env                # set BOOKSTACK_URL, BOOKSTACK_TOKEN_ID, BOOKSTACK_TOKEN_SECRET
docker compose up -d --build
curl -s http://127.0.0.1:8765/healthz   # ok
```

> By default the container binds to `127.0.0.1:8765` in read-only mode. To expose it to another host (e.g. Open WebUI), place it behind your reverse proxy ([nginx example](deploy/nginx-mcp-bookstack.conf.example)) and add the hostname to `MCP_ALLOWED_HOSTS`.

### Connect a client

<details open>
<summary><b>Open WebUI</b></summary>

1. **Admin Panel → Settings → Integrations → `+`**: Type **MCP (Streamable HTTP)**, URL `https://<host>/mcp-bookstack/mcp` (or `http://mcp-bookstack:8765/mcp` on the same Docker network), Auth **Bearer**, ID `bookstack`.
2. Enable **bookstack** in your model or chat tools. Set `ENABLE_FORWARD_USER_INFO_HEADERS=true` on Open WebUI so each user's name/email is logged and isolated.
3. For chat screenshot uploads in Open WebUI, install [examples/open-webui/filtro-capturas.py](examples/open-webui/filtro-capturas.py).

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

Over `stdio`, the token in `mcp.env` is that of whoever runs it: use your own `mcp.env`, without `BOOKSTACK_USER_TOKENS_FILE`.

</details>

## Per-user permissions (3 layers)

Everyone searches, reads and writes with **their own BookStack account**. What a person cannot see in the wiki does not exist for them in the chat: not in results, counts or hints.

```mermaid
flowchart LR
  U(["User"]) --> O
  O["<b>1 · Open WebUI</b><br/>Groups: who gets the tool<br/>Signed JWT: who is asking<br/>Elicitation: accepts each change"]
  O -->|"Bearer + JWT"| M
  M["<b>2 · mcp-bookstack</b><br/>Verifies the JWT<br/>Uses the personal token<br/>Searches a filtered view"]
  M -->|"that person's token"| B
  B["<b>3 · BookStack</b><br/>Roles per shelf and book<br/>Revision signed by their account"]
```

### Set it up step by step

Example: Ana edits the “Networks” book and Luis only reads it.

**1. BookStack: what each person may do.** In *Settings → Roles*, create `Wiki read` and `Wiki edit`, both with **Access system API**, and give `Wiki edit` **Export content** as well (needed to edit visual-editor pages). In each book's permissions, tick *View* for both roles, and *Create* and *Update* only for `Wiki edit`. Shelf permissions do not cascade to books: use *Copy permissions to books*. Then create an API token in each person's profile.

**2. Add each person.** With the container already running, this asks for the token without showing it, tests it against BookStack and saves it with mode `0600`:

```bash
docker compose exec mcp-bookstack node src/cli.mjs tokens set ana@example.com
docker compose exec mcp-bookstack node src/cli.mjs tokens set luis@example.com
```

**3. Turn it on in `mcp.env`** and apply it with `docker compose up -d`. Do this after step 2: the server does not start if the file is missing.

```bash
# With this file, anyone not listed is refused (BOOKSTACK_REQUIRE_USER_TOKEN=true is implied)
BOOKSTACK_USER_TOKENS_FILE=/data/user-tokens.json
BOOKSTACK_USER_TOKEN_HELP=Ask the IT team for access
# Signed identity: openssl rand -hex 32, and the same value in Open WebUI
MCP_USER_JWT_SECRET=
# Writes: BookStack roles set the real limit
BOOKSTACK_WRITE_ALL=true
BOOKSTACK_WRITE_USERS=ana@example.com
BOOKSTACK_REQUIRE_FORM=true
```

`BOOKSTACK_TOKEN_ID` and `_SECRET` become optional. If you keep them, with a read-only account that can see the whole wiki, they are used to build the search index.

**4. Open WebUI (`0.14.3`): who is asking.** Grant the tool only to the groups that need it, close sign-up or use SSO, and set:

```bash
ENABLE_FORWARD_USER_INFO_HEADERS=true
# Same value as MCP_USER_JWT_SECRET
FORWARD_USER_INFO_HEADER_JWT_SECRET=
FORWARD_USER_INFO_HEADER_JWT_EXPIRES_SECONDS=1800
```

Open WebUI signs the JWT once per message. With the default 300 s it would expire when someone takes more than five minutes to accept a change.

**5. Check and manage it.** Everything applies without a restart. The command output is in Spanish:

```console
$ docker compose exec mcp-bookstack node src/cli.mjs tokens check
correo           | estado   | libros_visibles
ana@example.com  | OK       | 12
luis@example.com | CADUCADO | —
- luis@example.com: Ha caducado: amplía su fecha en BookStack o crea otro.
```

Status is `OK`, `REVOCADO` (revoked), `CADUCADO` (expired), `SIN_PERMISO_API` (no API permission) or `ERROR`; `libros_visibles` is the number of visible books.

| Command | Purpose |
|---|---|
| `tokens set <email>` | Add a person or change their token |
| `tokens check` | Test every token. Exits with `1` if any fails, so it works in a scheduled job |
| `tokens list` | See who is registered |
| `tokens remove <email>` | Remove a person: their next request is refused |

### What each person gets

| In the chat | Luis (read) | Ana (edit) | Someone without a token |
|---|---|---|---|
| Search and read “Networks” | Yes | Yes | `USER_TOKEN_REQUIRED`, with your help text |
| Search for something in a book they cannot see | “Not documented” | “Not documented” | `USER_TOKEN_REQUIRED` |
| Ask for a change in “Networks” | `USER_READ_ONLY` | Proposal → form → saved | `USER_TOKEN_REQUIRED` |
| Author in BookStack's history | — | Ana | — |

Security limits and assumptions: [SECURITY.md](SECURITY.md).

## Chat screenshots (`filtro-capturas.py`)

MCP servers do not directly receive images pasted into an Open WebUI chat. To let users attach screenshots when creating or updating BookStack pages, this repository includes the Open WebUI Filter function [examples/open-webui/filtro-capturas.py](examples/open-webui/filtro-capturas.py) (`1.0.3`), paired with `BOOKSTACK_CHAT_IMAGES=true`.

### How it works under the hood

1. **`inlet()` intercepts user messages containing images** before they reach the model.
2. **Reads the existing `bookstack` connection from Open WebUI** (`Config.get('tool_server.connections')`), deriving `/adjuntos` from `/mcp` and reusing `MCP_BEARER_TOKEN` without hardcoding any secret in the filter.
3. **Re-encodes every image from raw pixels (`redibujar`):** opens the image with Pillow (PNG/JPEG/WEBP/GIF only, capped at 50 MP and 4096 px per side, 2 concurrent decodes max), applies EXIF orientation, and writes a fresh PNG/JPEG from raw pixels (stripping EXIF, GPS, and embedded payloads). The MCP server validates and cleans it again independently.
4. **Identity & caching:** when Open WebUI sets `FORWARD_USER_INFO_HEADER_JWT_SECRET`, the filter signs and sends `X-OpenWebUI-User-Jwt` (HS256); otherwise it sends `X-OpenWebUI-User-Email`. Uploaded attachments are cached per `(email, chat, sha256)` so subsequent turns skip re-uploading, and an 18 s total time budget per message prevents stalling the chat if the MCP is slow.
5. **Tags `adjunto:N` without writing to BookStack yet:** the MCP stages the image in memory scoped to that user and chat and returns `N`; the filter appends `[La captura anterior es adjunto:N]`. The model references `![description](adjunto:N)` in its proposal, and **only after the user confirms** does the MCP upload the image to BookStack's gallery and embed it in the page.

### Setup in Open WebUI `0.14.x`

1. In `mcp.env`, set `BOOKSTACK_CHAT_IMAGES=true` (and `BOOKSTACK_GET_IMAGE=true` to let vision models inspect existing wiki screenshots).
2. In Open WebUI: **Workspace → Functions → `+`** → paste [examples/open-webui/filtro-capturas.py](examples/open-webui/filtro-capturas.py) → **Save**, and enable it on your BookStack model.
3. **Viewing existing screenshots (`get_image`):** Open WebUI `0.14.x` handles MCP `image` blocks natively — no extra tool is needed. *(Only legacy `0.8.x` needed the bridge tool [examples/open-webui/herramienta-capturas.py](examples/open-webui/herramienta-capturas.py).)*

## Tools

| Tool | Purpose | Mode |
|---|---|---|
| `search` | Section-level search with exact snippets, links and `cobertura` (what is missing) | Read |
| `read_page` | Read 1–4 full pages (with pagination, headings, links and image index) | Read |
| `wiki_map` | Full tree (`shelves → books → chapters`), writable books and similar pages | Read |
| `list_content` | Paginated listing of shelves, books, chapters or pages | Read |
| `get_image` | Return a cleaned page screenshot for vision models | Read (opt.) |
| `read_container`, `recent_changes`, `health` | Inspect a container, list recent updates, check BookStack connectivity | Read (opt.) |
| `report_missing_doc` | Log undocumented questions to `huecos.jsonl` (0600, redacted) | Log |
| `propose_page_update` | Propose surgical edits (`replace_text`, `add_table_row`, `add_section`, `append_to_section`, `replace_section`, `remove_section`), rename, move, tags, `corrige`, `deshacer` | Write |
| `propose_new_page` | Propose a new page, chapter, book or shelf (combined in one proposal) | Write |
| `propose_delete_page` | Propose moving a page to BookStack's recycle bin (`BOOKSTACK_ALLOW_DELETE=true`) | Write (opt.) |
| `apply_change` | Apply 1–5 confirmed proposals sequentially with conflict detection (`STALE`; reports `PARTIAL` if a later item fails) | Write |

## Key options

Full reference: [docs/OPCIONES.md](docs/OPCIONES.md) · Example file: [mcp.env.example](mcp.env.example).

| Variable | Default | Description |
|---|---|---|
| `BOOKSTACK_URL` | *(required)* | BookStack base URL (without `/api`). HTTPS required unless `BOOKSTACK_ALLOW_HTTP=true` |
| `BOOKSTACK_TOKEN_ID` / `_SECRET` | *(required)* | BookStack API token credentials |
| `MCP_BEARER_TOKEN` | *(required in HTTP)* | Shared secret (`≥ 32` chars) for Streamable HTTP mode |
| `MCP_ALLOWED_HOSTS` | `localhost:8765` | Allowed `Host` headers (anti-DNS-rebinding) |
| `BOOKSTACK_WRITE_BOOKS` | *(empty)* | Comma-separated book IDs where writes are allowed |
| `BOOKSTACK_WRITE_SHELVES` | *(empty)* | Comma-separated shelf IDs where writes are allowed |
| `BOOKSTACK_WRITE_ALL` | `false` | Allow writing across all visible books (and creating shelves) |
| `BOOKSTACK_ALLOW_DELETE` | `false` | Enable `propose_delete_page` (recycle bin only, never books/shelves) |
| `BOOKSTACK_CHAT_IMAGES` | `false` | Enable `POST /adjuntos` for chat screenshot uploads (max 8 MiB) |
| `BOOKSTACK_REQUIRE_FORM` | `false` | Require MCP Elicitation modal (`true` recommended on Open WebUI `0.13+`/`0.14+`; keep `false` on `0.8.x`) |
| `BOOKSTACK_USER_TOKENS_FILE` | *(unset)* | Mode-`0600` JSON map (`email → token_id:token_secret`) for per-user BookStack read/write permissions (hot-reloaded) |
| `BOOKSTACK_REQUIRE_USER_TOKEN` | `true` with the file, else `false` | Require a per-user token on every call (`USER_TOKEN_REQUIRED` if missing; never falls back to shared token) |
| `BOOKSTACK_USER_TOKEN_HELP` | *(empty)* | Text shown to people without a token, e.g. `Ask the IT team for access` |
| `MCP_USER_JWT_SECRET` | *(unset)* | Secret (`≥ 32` chars) equal to Open WebUI's `FORWARD_USER_INFO_HEADER_JWT_SECRET`. Only signed identities are accepted |
| `BOOKSTACK_ALLOW_USER_TOKEN_HEADER` | `false` | Accept `X-BookStack-Token: <id>:<secret>` per request (for personal MCP connections; keep `false` when using the file) |
| `BOOKSTACK_TICKET_PATTERN` | *(empty)* | Optional regex enforcing ticket IDs (e.g. `^INC\d{4,6}$`) |
| `BOOKSTACK_PUBLIC_URL` | `BOOKSTACK_URL` | External URL used in page links when BookStack is reached via loopback/Docker |

## Repository layout

```text
mcp-bookstack/
├── src/
│   ├── cli.mjs             # Entrypoint (--stdio, --http, --https mTLS)
│   ├── server.mjs          # MCP tools, Zod schemas & sealed confirmation forms
│   ├── write.mjs           # Proposals, locks, batch apply, undo & conflict checks
│   ├── html-edit.mjs       # Native WYSIWYG HTML editing & changelog
│   ├── markdown-edit.mjs   # Markdown editing, tables, sections & changelog
│   ├── search-index.mjs    # Incremental in-memory section search index
│   ├── secrets.mjs         # Password, token, private key & URL credential guard
│   ├── clean-image.mjs     # PNG/JPEG re-encoding & EXIF/metadata stripping
│   ├── identity.mjs        # Open WebUI identity: signed JWT or header
│   ├── user-tokens.mjs     # Personal token, sessions and per-user view
│   ├── tokens-cli.mjs      # "tokens" command: set, remove, list and check
│   └── bookstack-api.mjs   # Hardened BookStack REST client (SSRF/rate-limit safe)
├── test/                   # 383 unit/integration tests + 27 hostile/ReDoS tests
├── deploy/                 # Reverse proxy example (nginx)
├── examples/open-webui/    # Open WebUI screenshot filter
├── prompts/                # Optional assistant system prompt
└── docs/                   # OPCIONES.md, AGENTES.md, AUDITORIA.md, img/
```

## Security & docs

- **Security model & hardening:** [SECURITY.md](SECURITY.md)
- **Audit logs & traceability:** [docs/AUDITORIA.md](docs/AUDITORIA.md)
- **Using with AI agents:** [docs/AGENTES.md](docs/AGENTES.md)
- **Changelog:** [CHANGELOG.md](CHANGELOG.md)
- **Run checks locally:** `npm run security:gate` (ESLint + Prettier + `npm audit` + 383 tests + 27 hostile tests)

## License

[MIT](LICENSE)
