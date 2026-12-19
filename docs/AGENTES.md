# Uso con agentes y otros clientes MCP

mcp-bookstack es un servidor MCP estándar. Open WebUI es solo uno de sus clientes: Claude Code, Claude Desktop, Cursor, VS Code, Codex o un script propio lo usan igual, con las mismas herramientas.

No hacen falta instrucciones de sistema: las descripciones de las herramientas bastan para que el agente decida cuándo buscar, leer o proponer un cambio. Si una parte de la pregunta no está en la wiki, la búsqueda lo indica en `cobertura` y el agente puede decirlo en vez de inventar.

## Dos formas de conectarlo

| Forma | Cuándo | Qué necesita el equipo del agente |
|---|---|---|
| **HTTP** con token Bearer | El servidor ya está instalado (ver el README) y varias personas o agentes lo comparten | Llegar a la URL del MCP y el token |
| **stdio** | Cada persona lo ejecuta en su equipo con su propio token de BookStack | Docker o Node.js 22.19+, y llegar a BookStack |

### HTTP

Claude Code:

```bash
claude mcp add --transport http bookstack https://wiki.example.com/mcp-bookstack/mcp \
  --header "Authorization: Bearer $BOOKSTACK_MCP_TOKEN"
```

Otros clientes que leen un JSON de servidores (Cursor, VS Code, `.mcp.json` de un proyecto): [examples/mcp-http.json](../examples/mcp-http.json). Claude Code sustituye `${BOOKSTACK_MCP_TOKEN}` por la variable de entorno; en otros clientes, pon el token directamente o usa su mecanismo de secretos.

La IP del equipo del agente debe estar permitida en nginx (`allow`). El nombre de la URL debe estar en `MCP_ALLOWED_HOSTS`.

### stdio

Con la imagen de Docker y un `mcp.env` propio:

```bash
claude mcp add bookstack -- docker run -i --rm --env-file /opt/mcp-bookstack/mcp.env \
  --entrypoint node mcp-bookstack:0.5.1 src/cli.mjs
```

Claude Desktop (`claude_desktop_config.json`): [examples/claude-desktop.json](../examples/claude-desktop.json).

Con Node.js, sin Docker:

```bash
claude mcp add bookstack \
  -e BOOKSTACK_URL=https://wiki.example.com \
  -e BOOKSTACK_TOKEN_ID=... -e BOOKSTACK_TOKEN_SECRET=... \
  -- node /opt/mcp-bookstack/src/cli.mjs
```

En stdio no hace falta token Bearer: el canal es el propio proceso.

## Escrituras con un agente

El flujo es el mismo: `propose_page_update` o `propose_new_page` prepara el cambio sin guardar nada, y `apply_change` lo guarda.

La diferencia está en quién confirma:

- **Open WebUI**, con `ENABLE_FORWARD_USER_INFO_HEADERS=true`, envía el identificador de cada mensaje. El MCP comprueba que la confirmación llega en un mensaje posterior a la propuesta, y rechaza la escritura si el modelo intenta aplicarla en el mismo turno.
- **Un agente** no envía esas cabeceras. La confirmación la da la persona en el aviso de permiso del propio cliente: Claude Code pregunta antes de cada llamada a `apply_change`. En el registro del MCP la escritura queda anotada con `confirmacion: declarada por el modelo`.

Recomendaciones:

- No añadas `apply_change` a las herramientas aprobadas automáticamente (`allowedTools`, «Always allow» o equivalentes). Así cada escritura pasa por una persona.
- Para agentes desatendidos (CI, tareas programadas), deja `BOOKSTACK_WRITE_BOOKS` vacío (solo lectura) o pon `BOOKSTACK_WRITE_DRY_RUN=true`: prepara propuestas que alguien revisa, pero nunca escribe.
- Da a cada agente su propio token de BookStack. Así, el historial de BookStack muestra qué cambio hizo cada uno.

## Instrucciones del agente

No son obligatorias: el servidor describe sus herramientas y sus resultados, y un modelo capaz los usa bien sin más. Para fijar un estilo de respuesta (fuentes al final, un apartado separado para lo no documentado, confirmación antes de escribir), usa [prompts/asistente-bookstack.es.txt](../prompts/asistente-bookstack.es.txt) como instrucciones de sistema, o como `CLAUDE.md` / `AGENTS.md` del proyecto.
