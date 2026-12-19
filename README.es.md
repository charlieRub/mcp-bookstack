<p align="center"><img src="docs/img/banner.svg" alt="mcp-bookstack" width="100%"></p>

<p align="center">
  <a href="https://github.com/charlieRub/mcp-bookstack/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/charlieRub/mcp-bookstack/test.yml?branch=main&style=flat-square&label=tests" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licencia-MIT-blue?style=flat-square" alt="Licencia MIT"></a>
  <img src="https://img.shields.io/badge/MCP-Streamable_HTTP_%7C_stdio-6E56CF?style=flat-square" alt="MCP">
  <img src="https://img.shields.io/badge/node-22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22">
  <img src="https://img.shields.io/badge/docker-listo-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker">
</p>

<p align="center">
  <a href="README.md">English</a> &nbsp;|&nbsp; <a href="docs/AGENTES.md">Uso con agentes</a> &nbsp;|&nbsp; <a href="docs/OPCIONES.md">Opciones</a> &nbsp;|&nbsp; <a href="docs/AUDITORIA.md">Auditoría</a>
</p>

Servidor MCP para [BookStack](https://www.bookstackapp.com/). Permite que un modelo de IA busque, lea y actualice la documentación de BookStack desde un chat como Open WebUI o desde un agente como Claude Code, con las fuentes enlazadas y con confirmación humana antes de cualquier escritura.

- **Responde con fuentes.** Busca por secciones y devuelve el texto exacto con el enlace a la página.
- **No escribe por su cuenta.** El modelo prepara una propuesta, la persona la confirma y solo entonces se guarda. No existe ninguna operación de borrado.
- **Solo lectura por defecto.** La escritura se habilita libro a libro.
- **Indica lo que no está documentado.** La búsqueda informa de qué parte de la pregunta no aparece en ninguna página (`cobertura`). Qué hacer con ello lo deciden las instrucciones del asistente.
- **Traza cada cambio.** Cada cambio en una página añade una entrada al «Registro de cambios» de la página, con fecha, autor, ticket y cómo deshacerlo.
- **Sin GPU ni telemetría.** Un contenedor que en una wiki pequeña usa unas decenas de MB (límite de 512 MB).

<p align="center"><img src="docs/img/arquitectura.svg" alt="Clientes, servidor MCP y BookStack" width="100%"></p>

## Cómo se ve

Un chat normal de Open WebUI con un modelo cualquiera (aquí DeepSeek) y la herramienta activada, sin instrucciones especiales. El modelo decide por su cuenta buscar en la wiki, lee las páginas y responde con los datos exactos y su enlace:

<p align="center"><img src="docs/img/openwebui-consulta.png" alt="Consulta en Open WebUI" width="760"></p>

Una actualización: el modelo prepara la propuesta sin guardar nada, la enseña y solo la aplica tras el «sí». La fila queda en la tabla y el cambio, con su ticket, en el «Registro de cambios» de la página:

<p align="center"><img src="docs/img/openwebui-escritura.png" alt="Propuesta y cambio aplicado en Open WebUI" width="760"></p>

Capturas reales de Open WebUI 0.13.3 con una wiki de ejemplo.

## Herramientas

| Herramienta | Qué hace | Tipo |
|---|---|---|
| `search` | Búsqueda por secciones con la fuente, y `cobertura`: qué partes de la pregunta no están documentadas | lectura |
| `read_page` | Lee una página, o hasta cuatro a la vez, con las páginas que enlaza | lectura |
| `list_content` | Libros, capítulos y páginas, para explorar cuando la búsqueda no basta | lectura |
| `wiki_map` | El árbol de la wiki (estantes → libros → capítulos), qué se puede editar y dónde hay páginas parecidas, para que el modelo decida dónde va algo nuevo | lectura |
| `get_image` | Devuelve una captura de una página, para modelos con visión | lectura, opcional |
| `read_container`, `recent_changes`, `health` | Un capítulo entero, últimos cambios, estado del servidor | lectura, opcional |
| `report_missing_doc` | Anota una pregunta que la wiki no pudo responder | registro |
| `propose_page_update` | Prepara un cambio: añadir una fila, sustituir texto, añadir o sustituir una sección, renombrar, mover, etiquetas | escritura |
| `propose_new_page` | Prepara una página, capítulo, libro o estante nuevos (o una página con su capítulo y libro nuevos en una sola propuesta) | escritura |
| `apply_change` | Guarda una o varias propuestas cuando la persona confirma | escritura |

## Cómo funcionan las escrituras

```mermaid
sequenceDiagram
    actor P as Persona
    participant M as Modelo
    participant S as mcp-bookstack
    participant B as BookStack
    P->>M: Añade web-03 al inventario, ticket OPS-142
    M->>S: search, read_page
    M->>S: propose_page_update
    S->>B: lee la página actual
    S-->>M: vista previa, avisos y change_id (no guarda nada)
    M-->>P: enseña la propuesta y pregunta
    P->>M: Sí
    M->>S: apply_change(change_id, confirmed=true)
    S->>B: ¿sin cambios desde la propuesta? guarda
    S-->>M: guardado, revisión nueva, enlace
```

## Trazabilidad

Cada cambio en una página deja rastro en tres sitios, y el ticket aparece en los tres:

| Dónde | Qué queda | Quién lo ve |
|---|---|---|
| «Registro de cambios» al final de la página | Fecha, autor, ticket, cambio y cómo deshacerlo | Cualquiera que lea la página |
| Historial de revisiones de BookStack | Nota «OPS-142: resumen (vía asistente)» y la diferencia exacta | Quien puede editar la página |
| Registro del servidor MCP (JSON, `docker logs`) | `change_id`, usuario, ticket, página, revisión y cómo se confirmó | Administración |

El ticket lo da la persona; el modelo nunca lo inventa. Por defecto es opcional. Para exigirlo con el formato de tu gestor de incidencias, indica una expresión regular:

```bash
BOOKSTACK_TICKET_PATTERN=^(OPS|INC|CHG)-[0-9]+$
```

Con ella (el ticket entero tiene que cumplir el patrón), un cambio sin ticket o con un ticket mal escrito no se propone: el modelo pide el número correcto a la persona. El autor sale del usuario de Open WebUI (`ENABLE_FORWARD_USER_INFO_HEADERS=true`) o, si no llega, de `BOOKSTACK_WRITE_AUTHOR`.

## Requisitos

| | |
|---|---|
| Sistema | Ubuntu 22.04 o 24.04 (cualquier Linux con Docker sirve) |
| Software | Docker Engine con el plugin Compose |
| Recursos | 1 vCPU, 512 MB de memoria, 300 MB de disco |
| BookStack | Un usuario dedicado con su token de API (permiso «Acceso a la API del sistema») y acceso de lectura a los libros que deba ver; de edición solo en los libros donde vaya a escribir |
| Open WebUI | Una cuenta de administración para registrar el servidor MCP. Probado con Open WebUI 0.13.3 |

## Instalación en Ubuntu

### 1. Docker

Si el servidor no lo tiene:

```bash
sudo apt-get update && sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" | sudo tee /etc/apt/sources.list.d/docker.list
sudo apt-get update && sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
```

### 2. Código y configuración

```bash
sudo git clone https://github.com/charlieRub/mcp-bookstack.git /opt/mcp-bookstack
cd /opt/mcp-bookstack
sudo cp mcp.env.example mcp.env
sudo chmod 600 mcp.env
openssl rand -hex 32          # copia el resultado en MCP_BEARER_TOKEN
sudo nano mcp.env
```

En `mcp.env` hay que rellenar como mínimo `BOOKSTACK_URL`, `BOOKSTACK_PUBLIC_URL`, `BOOKSTACK_TOKEN_ID`, `BOOKSTACK_TOKEN_SECRET` y `MCP_BEARER_TOKEN`. Si Open WebUI no está en el mismo equipo, añade también a `MCP_ALLOWED_HOSTS` el nombre con el que llegará al MCP (ver «Conexión con Open WebUI»): Compose no lo hace solo. Para permitir escrituras, añade los IDs de libro en `BOOKSTACK_WRITE_BOOKS`. El resto de opciones están en [docs/OPCIONES.md](docs/OPCIONES.md).

### 3. Arranque

```bash
sudo docker compose up -d --build
sudo docker compose ps                         # debe aparecer «healthy»
curl -s http://127.0.0.1:8765/healthz          # responde ok
sudo docker exec mcp-bookstack node src/cli.mjs --config   # configuración en uso, sin secretos
```

El servicio escucha solo en `127.0.0.1:8765`, se reinicia solo y corre con disco de solo lectura, sin privilegios y con 512 MB como máximo.

## Conexión con Open WebUI

La dirección del MCP depende de dónde esté Open WebUI.

### Open WebUI en otro servidor (lo habitual)

El MCP se publica por HTTPS a través del nginx que ya sirve BookStack.

1. Pega [deploy/nginx-mcp-bookstack.conf.example](deploy/nginx-mcp-bookstack.conf.example) dentro del bloque `server` HTTPS de BookStack y pon la IP del servidor de Open WebUI en `allow`.
2. Añade el nombre público a `MCP_ALLOWED_HOSTS` en `mcp.env`, por ejemplo `127.0.0.1:8765,localhost:8765,wiki.example.com`, y aplica el cambio con `sudo docker compose up -d`.
3. Recarga nginx: `sudo nginx -t && sudo systemctl reload nginx`.
4. Abre en el cortafuegos el tráfico del servidor de Open WebUI hacia este servidor por TCP 443.

URL del MCP: `https://wiki.example.com/mcp-bookstack/mcp`

### Open WebUI en Docker en el mismo servidor

Copia [deploy/docker-compose.override.example.yml](deploy/docker-compose.override.example.yml) a `docker-compose.override.yml`, pon el nombre de la red de Open WebUI (`docker network ls`), añade `mcp-bookstack:8765` a `MCP_ALLOWED_HOSTS` y ejecuta `sudo docker compose up -d`.

URL del MCP: `http://mcp-bookstack:8765/mcp`

### Registro en Open WebUI

1. **Panel de administración > Ajustes > Integraciones > +**.
   - Tipo: **MCP (Streamable HTTP)**.
   - URL: la del apartado anterior.
   - Autenticación: **Bearer**, con el valor de `MCP_BEARER_TOKEN`.
   - ID: `bookstack`. Visibilidad: el grupo que vaya a usarlo.
2. **Espacio de trabajo > Modelos > Crear**.
   - Modelo base: el modelo de IA que uséis.
   - Instrucciones del sistema: el contenido de [prompts/asistente-bookstack.es.txt](prompts/asistente-bookstack.es.txt).
   - Herramientas: marca **bookstack**.
   - Parámetros avanzados: llamada a funciones **Nativa**, temperatura 0,2.
3. Para permitir escrituras, Open WebUI debe arrancar con `ENABLE_FORWARD_USER_INFO_HEADERS=true`. Con esa variable, el MCP sabe quién pide cada cambio, lo anota en el registro y comprueba que la confirmación llega en un mensaje posterior a la propuesta. Sin ella, el asistente solo consulta.

Prueba: abre un chat con el modelo nuevo y pregunta algo que esté documentado. Encima de la respuesta debe aparecer una llamada `bookstack_search` y, al final, la fuente.

En Open WebUI 0.13.3, pulsar Esc en el cuadro de mensaje desactiva las herramientas de ese chat sin avisar. Si no aparece ninguna llamada `bookstack_…`, abre un chat nuevo.

## Uso con agentes (Claude Code, Claude Desktop, Cursor...)

Funciona igual: es un servidor MCP estándar. Con el servidor ya instalado, basta con añadirlo por HTTP:

```bash
claude mcp add --transport http bookstack https://wiki.example.com/mcp-bookstack/mcp \
  --header "Authorization: Bearer $BOOKSTACK_MCP_TOKEN"
```

También se puede ejecutar en local por stdio, con Docker o con Node.js. En los agentes, la confirmación de cada escritura la da la persona en el aviso de permiso del cliente. Configuraciones, escrituras y recomendaciones: [docs/AGENTES.md](docs/AGENTES.md).

## Operación

| Tarea | Comando |
|---|---|
| Ver el registro de consultas y cambios | `sudo docker logs -f mcp-bookstack` |
| Aplicar cambios de `mcp.env` | `sudo docker compose up -d` (un `docker restart` no relee el archivo) |
| Actualizar | `git pull && sudo docker compose build --no-cache && sudo docker compose up -d` |
| Temas no documentados que se han preguntado | `sudo docker exec mcp-bookstack cat /data/huecos.jsonl` |
| Desinstalar | `sudo docker compose down -v` y borrar el servidor en Open WebUI |

El registro muestra cada consulta y cada cambio con el usuario de Open WebUI, sin el contenido de los documentos. BookStack conserva además cada revisión de página.

## Problemas frecuentes

| Síntoma | Causa y solución |
|---|---|
| HTTP 401 | El Bearer configurado en Open WebUI no coincide con `MCP_BEARER_TOKEN` |
| HTTP 403 con la página de error de nginx | nginx no permite la IP de origen: revisa `allow` |
| HTTP 403 «Host no permitido» | El nombre de la URL no está en `MCP_ALLOWED_HOSTS` |
| HTTP 404 «Ruta no encontrada» | La URL debe terminar en `/mcp` |
| «Failed to connect» | Comprueba la URL desde el servidor de Open WebUI con `curl -sI https://wiki.example.com/mcp-bookstack/healthz` |
| `UNCERTAIN` al aplicar un cambio | Se cortó la conexión al guardar. Comprueba la página en BookStack antes de repetir |
| Responde sin buscar | Usa el modelo con las instrucciones del asistente y comprueba que la herramienta está activa en el chat |
| No se ven las imágenes | `BOOKSTACK_PUBLIC_URL` debe ser la URL que abren los navegadores |

## Seguridad

- Lista cerrada de rutas de la API de BookStack, TLS verificado, token Bearer comparado en tiempo constante y nombres de host permitidos.
- La escritura se limita a los libros de `BOOKSTACK_WRITE_BOOKS` o de los estantes de `BOOKSTACK_WRITE_SHELVES`; los estantes nuevos solo con `BOOKSTACK_WRITE_ALL`. No se crea un capítulo, libro o estante que ya exista. Cada propuesta queda ligada a la persona que la pidió y no se aplica si la página ha cambiado entretanto. Si el cliente admite formularios MCP (Open WebUI sí), `apply_change` muestra a la persona un formulario con el cambio descrito por el servidor y solo se guarda si lo acepta; si no, con Open WebUI el servidor comprueba que el «sí» llega en un mensaje posterior; con agentes y stdio, la confirmación es la aprobación de herramientas del propio cliente.
- BookStack no permite guardar de forma condicional: la revisión se comprueba justo antes de guardar, y si alguien edita en ese mismo instante, se detecta después y se avisa.
- Un filtro rechaza guardar contraseñas y secretos. Es una red de seguridad: una contraseña débil sin etiqueta puede pasar.
- El registro del servidor no guarda contenido de páginas; solo `report_missing_doc` guarda el tema de la pregunta sin respuesta, para el equipo de documentación.
- Si configuras `EMBED_URL` o `RERANK_URL`, el texto de las páginas se envía a ese servicio: usa HTTPS o una red privada.
- Quien use el asistente ve lo que ve el token de BookStack. Da al token solo el acceso que quieras compartir.
- Usa un solo contenedor por BookStack si hay escritura: los bloqueos que evitan pisar cambios viven en su memoria.

[Cómo auditarlo](docs/AUDITORIA.md). [Informar de una vulnerabilidad](SECURITY.md).

## Desarrollo

```bash
npm ci
npm run check            # eslint, prettier y tests
npm run test:stress      # prueba de carga
```

Licencia MIT. Proyecto independiente, sin relación con BookStack.
