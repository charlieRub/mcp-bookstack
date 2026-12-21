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
- **Writes that people control.** The model proposes, shows the full preview in chat first, and only after a later "yes" triggers the confirmation dialog (MCP Elicitation) and saves it. Page deletion is disabled by default and, when enabled (`BOOKSTACK_ALLOW_DELETE=true`), only sends pages to BookStack's recycle bin (recoverable).
- **Traceable.** Each page change adds a row to the page's change log (date, author, ticket, how to undo it), a note to the BookStack revision and a line to the server's audit log.
- **Any client, any model.** Open WebUI, Claude Code, Claude Desktop, VS Code, Cursor or your own scripts, with local or hosted models. No special prompt is required.
- **Small and hardened.** One read-only container, tens of MB of memory on a small wiki (512 MB limit), no GPU, no telemetry.

## See it in action

A normal Open WebUI chat with DeepSeek and the tool enabled, **no system prompt**. The model decides on its own to search the wiki, reads two pages and answers with the documented data and links:

<p align="center"><img src="docs/img/openwebui-consulta.png" alt="The model searches the wiki and answers with the documented steps and links" width="720"></p>

A write. The model prepares the change without saving anything, shows it, and applies it after the person confirms. The new row is in the table and the change, with its ticket, in the page's change log:

<p align="center"><img src="docs/img/openwebui-escritura.png" alt="Proposal, confirmation and applied change in Open WebUI" width="720"></p>

And this is the page in BookStack, created from a chat with two attached screenshots:

<p align="center"><img src="docs/img/bookstack-resultado.png" alt="The page in BookStack, created from the chat, with each screenshot in its step" width="560"></p>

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

The server listens on `127.0.0.1:8765` only. To let another host reach it, put it behind the nginx that already serves BookStack ([example](deploy/nginx-mcp-bookstack.conf.example)) and add the public host name to `MCP_ALLOWED_HOSTS`. To enable writes, list book IDs in `BOOKSTACK_WRITE_BOOKS` or shelf IDs in `BOOKSTACK_WRITE_SHELVES`. The [Spanish guide](README.es.md) covers every step in detail, including Docker installation on Ubuntu.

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
               "--entrypoint", "node", "mcp-bookstack:0.6.0", "src/cli.mjs"]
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
| `read_page` | Reads a whole page (20,000 characters per call; longer pages say how to continue), or up to four at once, with the pages it links to | read |
| `list_content` | Books, chapters and pages, to browse when a search is not enough | read |
| `wiki_map` | The wiki tree (shelves → books → chapters) with what is editable and where similar pages are, so the model can decide where something new goes | read |
| `get_image` | Returns a screenshot from a page, for vision models | read, opt-in |
| `read_container`, `recent_changes`, `health` | A whole chapter, latest changes, server status | read, opt-in |
| `report_missing_doc` | Records a question the wiki could not answer, for the documentation team | log |
| `propose_page_update` | Prepares a change: add or remove table rows, replace text, add/replace/remove a section (`remove_section`), rename, move, tags, adjust (`corrige`) or undo (`deshacer`) | write |
| `propose_new_page` | Prepares a new page, chapter, book or shelf (or a page with its new chapter and book in one proposal) | write |
| `propose_delete_page` | Prepares sending a page to BookStack's recycle bin (only when `BOOKSTACK_ALLOW_DELETE=true`; recoverable, never deletes books or shelves) | write, opt-in |
| `apply_change` | Saves one or several proposals (up to 5 in a batch, including deletes with a prominent warning) after the person confirms | write |

The model sees only the read tools listed in `BOOKSTACK_TOOLS`, and the write tools only when `BOOKSTACK_WRITE_BOOKS`, `BOOKSTACK_WRITE_SHELVES` or `BOOKSTACK_WRITE_ALL` is set.

**Where new content goes.** `wiki_map` gives the model the facts; the model picks the place (an existing chapter on the topic, a new chapter in the right book, or a new book) and the person confirms or changes it. The server only blocks objective errors: creating a chapter, book or shelf that already exists (ignoring case and accents), or writing outside the allowed scope.

### What each function is for

#### Reading

**`search`: find the answer**
- **Purpose:** locate what the wiki says about a topic, asked the way a person would ask it.
- **What it allows:** search with a normal question or a pasted error, narrow it to one book, or look for a literal text with `mode=exact` and go through every page containing it.
- **Returns:** the best matching sections with their text and page link, plus `cobertura`, which says what the wiki does not document.
- **Example:** "how do I renew the nginx certificate?"

**`read_page`: read the whole page**
- **Purpose:** get every step, not just the matching fragment.
- **What it allows:** read a full page, up to four at once, or carry on where a very long one stopped. Includes its screenshots and related pages.
- **Limit:** it does not read page attachments or comments.

**`get_image`: look at a screenshot**
- **Purpose:** let a vision model read what is inside a wiki screenshot.
- **Limit:** check values read from an image before using them.

**`list_content`: browse the wiki**
- **Purpose:** see what exists without searching for anything specific.
- **What it allows:** list shelves, books, chapters or pages, filtered by book or chapter.
- **Example:** "which pages are in the Linux book?"

**`wiki_map`: decide where something goes**
- **Purpose:** choose the place for a new page.
- **What it allows:** see the tree of shelves, books and chapters, what can be edited and where similar pages are.
- **Example:** "where would you put the user offboarding procedure?"

**`read_container`: see what is inside** a shelf, book or chapter: its details and its direct children.

**`recent_changes`: see what changed**
- **Purpose:** catch up. "What was updated this week?"
- **Limit:** it returns updated pages, not every single edit.

**`health`: check the connection** to BookStack and that its token works.

**`report_missing_doc`: note what is missing**
- **Purpose:** tell the team what people ask for that is undocumented, incomplete, outdated or contradictory.
- **Limit:** it writes to a file on the server. It does not change BookStack.

#### Changing the documentation

No `propose_` function saves anything: they only prepare the change and show how it would look.

**`propose_page_update`: prepare a change to a page**
- **Purpose:** keep existing pages up to date.
- **What it allows:**
  - fix a text or a command, add or remove table rows (`quitar_filas=true`), and add, replace or remove a section (`remove_section`);
  - swap a whole procedure for another (`replace_section` with `hasta`), even with more or fewer steps, without duplicating headings or touching the change log;
  - rename, move to another chapter (creating it if needed) and set tags;
  - place screenshots attached in the chat in their exact step (up to 8 MiB per image);
  - adjust the proposal without losing the rest (`corrige`);
  - undo that person's latest change (`deshacer=true`).
- **Example:** "we changed these two steps and the old section is obsolete, how would you update it?"
- **Limit:** it does not allow emptying a whole page or editing the change log directly, and blocks secrets or private keys.

**`propose_new_page`: prepare new content**
- **Purpose:** document something that is missing, such as what you just solved in the chat.
- **What it allows:** create a page, chapter, book or shelf, or a page together with its chapter and book in one proposal.
- **Limit:** it does not duplicate an existing chapter, book or shelf. New shelves need `BOOKSTACK_WRITE_ALL=true`.

**`propose_delete_page`: send a page to the recycle bin (opt-in)**
- **Purpose:** retire duplicate or obsolete pages (e.g. when replacing an old guide with a new one) without leaving the chat.
- **How to enable:** disabled by default; exposed only when `BOOKSTACK_ALLOW_DELETE=true`.
- **What it allows:** propose deleting a specific page (with optional reason and ticket) and confirm it alone or in a batch with other changes (e.g. create the replacement page and recycle the old one in one confirmation).
- **Limit:** sends pages to BookStack's **recycle bin** only (recoverable), never deletes books, chapters or shelves, requires later-message confirmation and checks optimistic locking (`STALE`).

**`apply_change`: save what the person accepted**
- **Purpose:** it is the only function that writes or recycles pages in BookStack.
- **What it allows:** save one proposal or several together in a batch (up to 5 `change_id`s), and upload their attached screenshots.
- **Limit:** always requires the proposal to be shown in chat first (`NOT_CONFIRMED` in the same turn). In compatible clients (like Open WebUI), a server-verified confirmation modal (MCP Elicitation) pops up on confirmation; if a batch includes deletes, a prominent warning appears at the very top listing the deletes first. Also blocks cross-user applies (`ACCESS_DENIED`), expired proposals (`EXPIRED`) and concurrent edits (`STALE`). With `BOOKSTACK_REQUIRE_FORM=true`, nothing is saved without accepting the modal.

The model decides which ones to use and in what order. The server provides the information and only sets limits on writing.

## Screenshots

The server gives the model every screenshot on a page: its URL, its section and the text next to it. **The model decides which ones to show**, so this depends on your system prompt and on the model.

- **Tell it to show them.** The [sample prompt](prompts/asistente-bookstack.es.txt) (in Spanish) asks for every screenshot of a procedure, in order and right after its step, even if nobody asks; for a single fact, only the screenshot that shows it.
- **Use a capable model.** A prompt is an instruction, not a guarantee: weaker models may skip some. Local Qwen models worked better in our tests with reasoning enabled; without it, they sometimes repeated the same search many times.
- **Each person's browser loads the image straight from BookStack**, so it must be able to reach BookStack.
- **If your chat runs on HTTPS, serve BookStack on HTTPS too**, or the browser may block the images. With `STORAGE_TYPE=local_secure`, the person also has to be signed in to BookStack.
- **To let the model read what is inside a screenshot**, enable `get_image` and use a vision model. Check values read from an image before applying them.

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

- **Only where allowed.** Writes outside `BOOKSTACK_WRITE_BOOKS` (or the books on `BOOKSTACK_WRITE_SHELVES`) are refused. Shelves can only be created with `BOOKSTACK_WRITE_ALL`.
- **No deletion.** There is no delete tool. Removing a large part of a page is refused, and a change that drops table rows is refused unless the model states that the person asked for it.
- **Confirmation by the person.** If the client supports MCP forms (elicitation; Open WebUI does), `apply_change` shows the person a form describing the change in the server's own words, and only an accepted form saves anything: the model cannot answer it. Otherwise, with Open WebUI (user headers on) the server checks that the "yes" arrives in a later message than the proposal. With agents and stdio clients it relies on the client's own tool approval. A proposal can only be applied by the person who asked for it and expires after 15 minutes.
- **No lost updates.** The revision is checked again right before saving: if the page changed since the proposal, nothing is written. Writes to the same page are serialised. BookStack has no conditional save, so an edit made in that same instant is detected afterwards and reported.
- **Screenshots from the chat.** With the [Open WebUI filter](examples/open-webui/filtro-capturas.py), the images a person attached in the conversation are placed in their step and uploaded to BookStack when they accept. Off by default (`BOOKSTACK_CHAT_IMAGES=true` to enable). The original file is never stored: the filter redraws the image from its pixels, and the server independently checks the whole file and rebuilds it. Only PNG and JPEG pass, judged by content; metadata, appended data, disguised files and decompression bombs do not. Images are kept in memory only, per person and per chat. Other MCP clients do not hand attachments to the server: there, each one is saved as a visible “Captura pendiente” mark to paste by hand.
- **Asked once, at the right moment.** “How would you change it?” shows the proposal in the chat. “Do it” shows the proposal and the form. With `BOOKSTACK_REQUIRE_FORM=true`, nothing is ever saved without that form.
- **No secrets in the wiki.** Text that looks like a password, key or token is refused.
- **Dry run.** `BOOKSTACK_WRITE_DRY_RUN=true` prepares proposals but never saves them.

### Everyday uses

- **Update an outdated procedure.** Paste the new step-by-step, even one written by another AI. The model finds the page, changes what changed and keeps the rest. It is told which sections, screenshots and commands disappear and which other pages still have the old commands.
- **Save what you worked out in the chat.** “Now put this in BookStack”: `wiki_map` shows the shelves, books and chapters, the model proposes a place, and you accept it or name another one. Missing chapters and books are created in the same proposal; new shelves need `BOOKSTACK_WRITE_ALL=true`.
- **Undo.** “That was a mistake, undo it” restores the previous version, with confirmation, if nobody edited the page afterwards.
- **See what is missing.** Ask which of a list of tasks are documented and which are not.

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
- **Who can use it is enforced by the server**, on every call: `BOOKSTACK_ALLOWED_USERS` (who may use it) and `BOOKSTACK_WRITE_USERS` (who may change documentation), by the email the chat forwards. Chat administrators are checked too, and unidentified callers are refused. Empty lists do not restrict. Whoever holds the Bearer token can claim any email, so keep it between the chat server and the MCP.
- **Where it can write** is the overlap of the BookStack role behind the token and the books or shelves you list.
- With `BOOKSTACK_REQUIRE_FORM=true`, clients without confirmation forms cannot write at all.
- Constant-time Bearer check, exact `Host` allow-list, requests with `Origin` refused (no DNS rebinding), body and connection limits.
- The container runs as a non-root user on a read-only file system, with all capabilities dropped and a memory limit.
- Errors and `--config` never show secrets. The audit log holds no page content; only `report_missing_doc` keeps the topic of the unanswered question, for the documentation team.
- Page text is sent to `EMBED_URL` and `RERANK_URL` when they are set: use HTTPS or a private network for them.
- Content that would run in the reader's browser is never saved, on top of BookStack's own filter. Keep that filter on: do not set `ALLOW_CONTENT_SCRIPTS=true`.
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
