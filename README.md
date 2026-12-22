<p align="center"><img src="docs/img/banner.svg" alt="mcp-bookstack" width="100%"></p>

<p align="center">
  <a href="https://github.com/charlieRub/mcp-bookstack/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/charlieRub/mcp-bookstack/test.yml?branch=main&style=flat-square&label=tests" alt="Tests"></a>
  <img src="https://img.shields.io/badge/version-0.7.0-0F172A?style=flat-square" alt="Version 0.7.0">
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
               "--entrypoint", "node", "mcp-bookstack:0.7.0", "src/cli.mjs"]
    }
  }
}
```

</details>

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
| `BOOKSTACK_REQUIRE_USER_TOKEN` | `false` | Require a per-user token on every call (`USER_TOKEN_REQUIRED` if missing; never falls back to shared token) |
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
│   └── bookstack-api.mjs   # Hardened BookStack REST client (SSRF/rate-limit safe)
├── test/                   # 358 unit/integration tests + 27 hostile/ReDoS tests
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
- **Run checks locally:** `npm run security:gate` (ESLint + Prettier + `npm audit` + 358 tests + 27 hostile tests)

## License

[MIT](LICENSE)
