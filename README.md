<p align="center"><img src="docs/img/banner.svg" alt="mcp-bookstack" width="100%"></p>

<p align="center">
  <a href="https://github.com/charlieRub/mcp-bookstack/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/charlieRub/mcp-bookstack/test.yml?branch=main&style=flat-square&label=tests" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/MCP-Streamable_HTTP_%7C_stdio-6E56CF?style=flat-square" alt="MCP: Streamable HTTP and stdio">
  <img src="https://img.shields.io/badge/node-22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22">
  <img src="https://img.shields.io/badge/docker-ready-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker">
</p>

<p align="center">
  <b>Your BookStack wiki, inside any AI chat or agent.</b><br>
  Search and read with exact sources. Update pages with a proposal, a human "yes" and a change log.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> &nbsp;|&nbsp;
  <a href="#connect-a-client">Clients</a> &nbsp;|&nbsp;
  <a href="#tools">Tools</a> &nbsp;|&nbsp;
  <a href="#how-writes-work">Writes</a> &nbsp;|&nbsp;
  <a href="#security">Security</a> &nbsp;|&nbsp;
  <a href="README.es.md">Español</a>
</p>

---

## Why

Team documentation lives in BookStack, but people ask their questions in a chat. **mcp-bookstack** gives any model with tool calling direct, permission-aware access to the wiki:

- **Exact answers with sources.** A section-level search index returns the paragraph, command or table row that answers the question, with a link to the page. Commands and IPs are copied, not paraphrased.
- **Says what is not documented.** Searches report which part of the question appears on no page (`cobertura`), so the model can say so instead of filling the gap with something that only looks similar.
- **Writes that people control.** The model proposes, the person sees a preview with warnings, and only a later "yes" saves it. There is no delete operation, and writing is off until you enable it per book.
- **Traceable.** Each page change adds a row to the page's change log (date, author, ticket, how to undo it), a note to the BookStack revision and a line to the server's audit log.
- **Any client, any model.** Open WebUI, Claude Code, Claude Desktop, VS Code, Cursor or your own scripts, with local or hosted models. No special prompt is required.
- **Small and hardened.** One read-only container, tens of MB of memory on a small wiki (512 MB limit), no GPU, no telemetry.

## See it in action

A normal Open WebUI chat with DeepSeek and the tool enabled, **no system prompt**. The model decides on its own to search the wiki, reads two pages and answers with the documented data and links:

<p align="center"><img src="docs/img/openwebui-consulta.png" alt="The model searches the wiki and answers with the documented steps and links" width="720"></p>

A write. The model prepares the change without saving anything, shows it, and applies it after the person confirms. The new row is in the table and the change, with its ticket, in the page's change log:

<p align="center"><img src="docs/img/openwebui-escritura.png" alt="Proposal, confirmation and applied change in Open WebUI" width="720"></p>

<sub>Real screenshots: Open WebUI 0.13.3, DeepSeek V4.1 Flash, sample wiki.</sub>

## How it works

<p align="center"><img src="docs/img/arquitectura.en.svg" alt="Clients connect to mcp-bookstack, which talks to the BookStack REST API" width="100%"></p>

The server keeps an in-memory index of the pages its BookStack token can see, split by section and refreshed every minute. Page reads always go to BookStack, so they respect permissions and show the latest version.

## Quick start

**You need:** Linux with Docker Engine and the Compose plugin (1 vCPU, 512 MB), and a BookStack user with an API token (*Access system API*), read access to the books it should see and edit access only where it will write.

```bash
git clone https://github.com/charlieRub/mcp-bookstack.git /opt/mcp-bookstack
cd /opt/mcp-bookstack
cp mcp.env.example mcp.env && chmod 600 mcp.env
openssl rand -hex 32        # paste it as MCP_BEARER_TOKEN
nano mcp.env                # BOOKSTACK_URL, BOOKSTACK_TOKEN_ID, BOOKSTACK_TOKEN_SECRET
docker compose up -d --build
curl -s http://127.0.0.1:8765/healthz     # ok
```

The server listens on `127.0.0.1:8765` only. To let another host reach it, put it behind the nginx that already serves BookStack ([example](deploy/nginx-mcp-bookstack.conf.example)) and add the public host name to `MCP_ALLOWED_HOSTS`. To enable writes, list the book IDs in `BOOKSTACK_WRITE_BOOKS`. The [Spanish guide](README.es.md) covers every step in detail, including Docker installation on Ubuntu.

## Connect a client

The endpoint is `https://<your-host>/mcp-bookstack/mcp` behind nginx, or `http://mcp-bookstack:8765/mcp` from a container on the same Docker network. Every request to this HTTP endpoint needs `Authorization: Bearer <MCP_BEARER_TOKEN>`; only `/healthz` is open. Desktop clients can use stdio instead, and a mutual-TLS mode (`--https`, see [examples/mtls.example.json](examples/mtls.example.json)) is available for unattended agents.

<details open>
<summary><b>Open WebUI</b></summary>

1. **Admin Panel > Settings > Integrations > +**: type **MCP (Streamable HTTP)**, the URL above, **Bearer** with your token, ID `bookstack`.
2. In a chat, open **+ > Tools** and enable **bookstack**. Any model with native function calling can use it. To have it on by default, enable the tool in the model's settings (**Workspace > Models**).
3. Optional: use [prompts/asistente-bookstack.es.txt](prompts/asistente-bookstack.es.txt) as the system prompt of a dedicated assistant. It adds stricter rules, such as always citing the page and putting undocumented advice in its own section.
4. For writes, start Open WebUI with `ENABLE_FORWARD_USER_INFO_HEADERS=true`. The server then knows who asked for each change and checks that the confirmation arrives in a later message.

</details>

<details>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add --transport http bookstack https://wiki.example.com/mcp-bookstack/mcp \
  --header "Authorization: Bearer $BOOKSTACK_MCP_TOKEN"
```

</details>

<details>
<summary><b>Claude Desktop</b> (stdio, runs the container locally)</summary>

```json
{
  "mcpServers": {
    "bookstack": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "--env-file", "/opt/mcp-bookstack/mcp.env",
               "--entrypoint", "node", "mcp-bookstack:0.5.1", "src/cli.mjs"]
    }
  }
}
```

</details>

<details>
<summary><b>VS Code</b> (<code>.vscode/mcp.json</code>)</summary>

```json
{
  "inputs": [{ "type": "promptString", "id": "token", "description": "mcp-bookstack token", "password": true }],
  "servers": {
    "bookstack": {
      "type": "http",
      "url": "https://wiki.example.com/mcp-bookstack/mcp",
      "headers": { "Authorization": "Bearer ${input:token}" }
    }
  }
}
```

</details>

<details>
<summary><b>Cursor and other clients</b></summary>

```json
{
  "mcpServers": {
    "bookstack": {
      "url": "https://wiki.example.com/mcp-bookstack/mcp",
      "headers": { "Authorization": "Bearer ${BOOKSTACK_MCP_TOKEN}" }
    }
  }
}
```

More on agents, stdio and unattended use in [docs/AGENTES.md](docs/AGENTES.md).

</details>

## Tools

| Tool | What it does | Type |
|---|---|---|
| `search` | Section-level search with sources, plus `cobertura`: which parts of the question are not documented | read |
| `read_page` | Reads one page, or up to four at once, with the pages it links to | read |
| `list_content` | Books, chapters and pages, to browse when a search is not enough | read |
| `wiki_map` | The wiki tree (shelves → books → chapters) with what is editable and where similar pages are, so the model can decide where something new goes | read |
| `get_image` | Returns a screenshot from a page, for vision models | read, opt-in |
| `read_container`, `recent_changes`, `health` | A whole chapter, latest changes, server status | read, opt-in |
| `report_missing_doc` | Records a question the wiki could not answer, for the documentation team | log |
| `propose_page_update` | Prepares a change: add a table row, replace text, add or replace a section, rename, move, tags | write |
| `propose_new_page` | Prepares a new page, chapter, book or shelf (or a page with its new chapter and book in one proposal) | write |
| `apply_change` | Saves one or several proposals after the person confirms | write |

The model sees only the read tools listed in `BOOKSTACK_TOOLS`, and the write tools only when `BOOKSTACK_WRITE_BOOKS`, `BOOKSTACK_WRITE_SHELVES` or `BOOKSTACK_WRITE_ALL` is set.

**Where new content goes.** `wiki_map` gives the model the facts; the model picks the place (an existing chapter on the topic, a new chapter in the right book, or a new book) and the person confirms or changes it. The server only blocks objective errors: creating a chapter, book or shelf that already exists (ignoring case and accents), or writing outside the allowed scope.

## How writes work

```mermaid
sequenceDiagram
    actor P as Person
    participant M as Model
    participant S as mcp-bookstack
    participant B as BookStack
    P->>M: Add web-03 to the inventory, ticket OPS-142
    M->>S: search, read_page
    M->>S: propose_page_update
    S->>B: read the current page
    S-->>M: preview, warnings, change_id (nothing saved)
    M-->>P: shows the proposal and asks
    P->>M: Yes
    M->>S: apply_change(change_id, confirmed=true)
    S->>B: unchanged since the proposal? save
    S-->>M: saved, new revision, link
```

What the server enforces, whatever the model does:

- **Only allowed books.** Writes outside `BOOKSTACK_WRITE_BOOKS` (or the books on `BOOKSTACK_WRITE_SHELVES`) are refused. Shelves can only be created with `BOOKSTACK_WRITE_ALL`.
- **No deletion.** There is no delete tool. Removing a large part of a page is refused, and a change that drops table rows is refused unless the model states that the person asked for it.
- **Confirmation by the person.** If the client supports MCP forms (elicitation; Open WebUI does), `apply_change` shows the person a form describing the change in the server's own words, and only an accepted form saves anything: the model cannot answer it. Otherwise, with Open WebUI (user headers on) the server checks that the "yes" arrives in a later message than the proposal. With agents and stdio clients it relies on the client's own tool approval. A proposal can only be applied by the person who asked for it and expires after 15 minutes.
- **No lost updates.** The revision is checked again right before saving: if the page changed since the proposal, nothing is written. Writes to the same page are serialised. BookStack has no conditional save, so an edit made in that same instant is detected afterwards and reported.
- **No secrets in the wiki.** Text that looks like a password, key or token is refused.
- **Dry run.** `BOOKSTACK_WRITE_DRY_RUN=true` prepares proposals but never saves them.

### Traceability

| Where | What | Who sees it |
|---|---|---|
| Change log table at the end of the page | Date, author, ticket, change, how to undo it | Anyone reading the page |
| BookStack revision history | `OPS-142: summary (vía asistente)` and the exact diff | Page editors |
| Server audit log (JSON, `docker logs`) | `change_id`, user, ticket, page, revision, how it was confirmed | Administrators |

The ticket comes from the person: the tools tell the model to ask for it and never invent one. To require it in your tracker's format, set `BOOKSTACK_TICKET_PATTERN`, for example `^(OPS|INC|CHG)-[0-9]+$`. A change without a valid ticket is then refused and the model asks for it.

## Configuration

Only three settings are required. The most common ones:

| Variable | Default | Purpose |
|---|---|---|
| `BOOKSTACK_URL` | required | BookStack root URL, without `/api` |
| `BOOKSTACK_TOKEN_ID`, `BOOKSTACK_TOKEN_SECRET` | required | API token of a dedicated BookStack user |
| `MCP_BEARER_TOKEN` | required for HTTP | Token clients must send (32+ characters) |
| `MCP_ALLOWED_HOSTS` | `mcp-bookstack:8765,localhost:8765,127.0.0.1:8765` | Host names clients use to reach the server |
| `BOOKSTACK_WRITE_BOOKS` | empty (read-only) | Book IDs where writing is allowed |
| `BOOKSTACK_WRITE_SHELVES` | empty | Shelf IDs: their books are writable and new books can be created there |
| `BOOKSTACK_WRITE_ALL` | `false` | Write wherever the BookStack user may, including new shelves |
| `BOOKSTACK_TICKET_PATTERN` | empty (ticket optional) | Regular expression a ticket must match |
| `BOOKSTACK_TOOLS` | all read tools | Read tools the model sees |
| `EMBED_URL`, `EMBED_MODEL` | off | Optional semantic search with any OpenAI-compatible or Ollama embeddings endpoint |

All options, with limits and defaults: [docs/OPCIONES.md](docs/OPCIONES.md). Show the effective configuration, without secrets: `docker exec mcp-bookstack node src/cli.mjs --config`.

## Security

- Closed list of BookStack API routes; TLS always verified; redirects refused.
- Constant-time Bearer check, exact `Host` allow-list, requests with `Origin` refused (no DNS rebinding), body and connection limits.
- The container runs as a non-root user on a read-only file system, with all capabilities dropped and a memory limit.
- Errors and `--config` never show secrets. The audit log holds no page content; only `report_missing_doc` keeps the topic of the unanswered question, for the documentation team.
- Page text is sent to `EMBED_URL` and `RERANK_URL` when they are set: use HTTPS or a private network for them.
- Everyone using the tool sees what its BookStack token can see: give that user only the books the assistant should read.

Threat model and how to verify each control: [docs/AUDITORIA.md](docs/AUDITORIA.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Troubleshooting

<details>
<summary><b>401</b> or <b>403 «Host no permitido»</b> when connecting</summary>

401: the client is not sending `Authorization: Bearer <MCP_BEARER_TOKEN>`. 403: the host name in the URL is missing from `MCP_ALLOWED_HOSTS`; include the port if the URL has one.
</details>

<details>
<summary>The model does not use the tool</summary>

Enable the tool in the chat (**+ > Tools**) or in the model settings, and set function calling to **Native**. Very small models may ignore tools; use a model with reliable tool calling.
</details>

<details>
<summary>An edit made directly in BookStack does not show up in searches yet</summary>

The search index is refreshed every minute (`BOOKSTACK_INDEX_REFRESH_S`). `read_page` always reads the live page.
</details>

<details>
<summary><code>UNCERTAIN</code> after a write</summary>

BookStack did not answer in time, so it is unknown whether the change was saved. The model is told not to retry blindly: open the page, check, and propose again if needed.
</details>

More cases in the [Spanish guide](README.es.md#problemas-frecuentes).

## Development

```bash
npm ci
npm run check          # eslint, prettier and 200+ tests
npm run test:stress    # random data, failures, attacks and load (about 1 minute)
```

Server messages and tool descriptions are in Spanish; models answer in the user's language.

## License

MIT. Independent project, not affiliated with BookStack.
