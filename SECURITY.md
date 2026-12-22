# Security

Please report vulnerabilities privately through **Security > Report a vulnerability** in this repository, not in a public issue. Include the version, the configuration without secrets, and the steps to reproduce.

Only the latest version receives fixes. The project has automated tests, including hostile input, and version 0.6.2 was reviewed by AI agents and attacked as a black box (access, protocol, hostile input, writes and load). It has not been audited by an independent firm.

Never publish `mcp.env` or the user token file: they contain credentials. `mcp.env` is already in `.gitignore`.

**Per-user BookStack tokens (recommended).** With `BOOKSTACK_USER_TOKENS_FILE`, every person searches, reads and writes with their own BookStack account, and BookStack enforces their roles.
- Anyone not in the file is refused. `BOOKSTACK_REQUIRE_USER_TOKEN=false` turns that off: those people then use the shared token, and the server logs a warning at startup.
- The file holds secrets: mode `0600`, in a folder only the server can read. The `tokens` command writes it atomically and never prints a secret. Prefer the prompt or standard input over `--token`, which stays in the shell history.
- One invalid or duplicated entry makes the server refuse everyone who depends on the file, because it does not guess. Run `tokens check` after editing it by hand.
- To cut off a person at once, run `tokens remove`. If you only revoke a permission in BookStack, `read_page` notices immediately, but search may keep showing the old list for one minute, or up to three while BookStack is overloaded.

**Who is asking.**
- Without `MCP_USER_JWT_SECRET`, identity is the plain `X-OpenWebUI-User-Email` header. **Anyone who knows the Bearer token can claim any email in the file**, so only the Open WebUI server should have it.
- With `MCP_USER_JWT_SECRET`, every call needs a valid `X-OpenWebUI-User-Jwt`: HS256 only, issuer `open-webui`, not expired. Plain user headers are ignored, even as a fallback.
- The JWT does not protect against an Open WebUI administrator, a compromised Open WebUI server, or someone who registers with another person's email: use SSO or close sign-up.
- Open WebUI's JWT has no audience: it sends the same one to every tool server and model provider that receives user information. Until it expires, any of them could reuse it here **if they also had the Bearer token**. Use a different Bearer token for each service.
- With `BOOKSTACK_ALLOW_USER_TOKEN_HEADER`, the account comes from the token and the email from the identity, and they may not match. `BOOKSTACK_WRITE_USERS` and the audit log use the email; BookStack applies the permissions of the token. If you log request headers in a reverse proxy, filter out `X-BookStack-Token`.

**Images.** `get_image` respects each person's permissions, but the image URL in the answer is served by BookStack. If screenshots are sensitive, set `STORAGE_TYPE=local_secure_restricted` in BookStack.

**Shared BookStack API token.** Without per-user tokens, the server authenticates to BookStack using a single API token. Every user allowed to call the MCP server can read any page that token can read, regardless of their individual BookStack role. Restrict access to the MCP server at the client/gateway layer (e.g., Open WebUI group permissions or `BOOKSTACK_WRITE_USERS`) and scope the BookStack token to the minimum required books.

**Write confirmation guarantees.**
- With **MCP Elicitation** (Open WebUI `0.13+`, or `stdio` clients supporting elicitation, enforced via `BOOKSTACK_REQUIRE_FORM=true`), the server opens a signed confirmation form directly with the user and will not write unless the user explicitly accepts.
- Without Elicitation (e.g., Open WebUI `0.8.x`, `BOOKSTACK_REQUIRE_FORM=false`), the server verifies that `apply_change` runs in a *subsequent* user message from the same user and chat (preventing same-turn self-confirmation), but it cannot inspect the natural-language text of that message.

**Shelves with restricted books.** When a new book is placed on a shelf, BookStack's API replaces the shelf's book list. BookStack `25.11` and later keep the books that the account cannot see. In older versions (checked up to `25.07`) those books are taken off the shelf, although not deleted: there, the account must be able to see every book on the shelves where it may create books.
