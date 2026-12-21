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
- **No escribe por su cuenta.** El modelo prepara una propuesta y te la enseña primero en el chat; solo cuando respondes que sí aparece la ventana emergente de confirmación (MCP Elicitation) y se guarda. El borrado de páginas está desactivado por defecto y, si se activa (`BOOKSTACK_ALLOW_DELETE=true`), solo envía páginas a la papelera de BookStack (recuperables).
- **Solo lectura por defecto.** La escritura se habilita libro a libro, por estante o globalmente (`BOOKSTACK_WRITE_ALL=true`).
- **Indica lo que no está documentado.** La búsqueda informa de qué parte de la pregunta no aparece en ninguna página (`cobertura`). Qué hacer con ello lo deciden las instrucciones del asistente.
- **Traza cada cambio.** Cada cambio en una página añade una entrada al «Registro de cambios» de la página, con fecha, autor, ticket y cómo deshacerlo.
- **Sin GPU ni telemetría.** Un contenedor que con 1.000 páginas usa ~22 MiB de heap (~119 MiB RSS) y con 3.000 páginas ~42 MiB de heap (~172 MiB RSS), dentro del límite de 512 MiB, con índice incremental (< 0,5 ms al actualizar una página).

<p align="center"><img src="docs/img/arquitectura.svg" alt="Clientes, servidor MCP y BookStack" width="100%"></p>

## Cómo se ve

Un chat normal de Open WebUI con un modelo cualquiera (aquí DeepSeek) y la herramienta activada, sin instrucciones especiales. El modelo decide por su cuenta buscar en la wiki, lee las páginas y responde con los datos exactos y su enlace:

<p align="center"><img src="docs/img/openwebui-consulta.png" alt="Consulta en Open WebUI" width="760"></p>

Una actualización: el modelo prepara la propuesta sin guardar nada, la enseña y solo la aplica tras el «sí». La fila queda en la tabla y el cambio, con su ticket, en el «Registro de cambios» de la página:

<p align="center"><img src="docs/img/openwebui-escritura.png" alt="Propuesta y cambio aplicado en Open WebUI" width="760"></p>

Y así queda la página en BookStack, creada desde un chat con dos capturas adjuntas:

<p align="center"><img src="docs/img/bookstack-resultado.png" alt="La página en BookStack, creada desde el chat, con cada captura en su paso" width="560"></p>

Capturas reales de Open WebUI 0.13.3 con una wiki de ejemplo.

## Herramientas

| Herramienta | Qué hace | Tipo |
|---|---|---|
| `search` | Búsqueda por secciones con la fuente, y `cobertura`: qué partes de la pregunta no están documentadas | lectura |
| `read_page` | Lee una página entera (20 000 caracteres por llamada; si es más larga, dice cómo seguir), o hasta cuatro a la vez, con las páginas que enlaza | lectura |
| `list_content` | Libros, capítulos y páginas, para explorar cuando la búsqueda no basta | lectura |
| `wiki_map` | El árbol de la wiki (estantes → libros → capítulos), qué se puede editar y dónde hay páginas parecidas, para que el modelo decida dónde va algo nuevo | lectura |
| `get_image` | Devuelve una captura de una página, para modelos con visión | lectura, opcional |
| `read_container`, `recent_changes`, `health` | Un capítulo entero, últimos cambios, estado del servidor | lectura, opcional |
| `report_missing_doc` | Anota una pregunta que la wiki no pudo responder | registro |
| `propose_page_update` | Prepara un cambio: añadir o quitar filas, sustituir texto, añadir, sustituir o eliminar una sección (`remove_section`), renombrar, mover, etiquetas, corregir propuesta (`corrige`) o deshacer (`deshacer`) | escritura |
| `propose_new_page` | Prepara una página, capítulo, libro o estante nuevos (o una página con su capítulo y libro nuevos en una sola propuesta) | escritura |
| `propose_delete_page` | Prepara el envío de una página a la papelera de BookStack (solo si `BOOKSTACK_ALLOW_DELETE=true`; recuperable desde la papelera, nunca borra libros ni estantes) | escritura, opcional |
| `apply_change` | Guarda una o varias propuestas (hasta 5 en lote, incluidos borrados con aviso destacado) cuando la persona confirma | escritura |

### Cada función, para qué sirve

#### Consultar

**`search`: encontrar la respuesta**
- **Para qué:** localizar lo que la wiki dice de un tema, escrito como lo preguntaría una persona.
- **Qué permite:** buscar por palabras con una pregunta normal o un error pegado, limitar a un libro, o buscar un texto literal con `mode=exact` y recorrer todas las páginas donde sale.
- **Qué devuelve:** las secciones que mejor encajan, con su texto y el enlace a la página, y `cobertura`, con lo que la wiki no documenta.
- **Ejemplo:** «¿cómo renuevo el certificado de nginx?»

**`read_page`: leer la página entera**
- **Para qué:** tener todos los pasos, no solo el fragmento encontrado.
- **Qué permite:** leer una página completa, hasta cuatro a la vez, o seguir por donde se quedó si es muy larga. Incluye las capturas y las páginas relacionadas.
- **Límite:** no lee los archivos adjuntos ni los comentarios de la página.

**`get_image`: ver una captura**
- **Para qué:** que un modelo con visión lea lo que hay dentro de una captura de la wiki.
- **Límite:** comprueba los valores leídos de una imagen antes de usarlos.

**`list_content`: recorrer la wiki**
- **Para qué:** saber qué hay, sin buscar nada concreto.
- **Qué permite:** listar estantes, libros, capítulos o páginas, y filtrar por libro o capítulo.
- **Ejemplo:** «¿qué páginas tiene el libro de Linux?»

**`wiki_map`: decidir dónde va algo**
- **Para qué:** elegir el sitio de una página nueva.
- **Qué permite:** ver el árbol de estantes, libros y capítulos, qué se puede editar y dónde hay páginas parecidas.
- **Ejemplo:** «¿dónde pondrías el procedimiento de baja de un usuario?»

**`read_container`: ver qué contiene** un estante, un libro o un capítulo: sus datos y lo que cuelga de él.

**`recent_changes`: ver qué ha cambiado**
- **Para qué:** ponerse al día. «¿Qué se ha actualizado esta semana?»
- **Límite:** da las páginas actualizadas, no cada modificación.

**`health`: comprobar la conexión** con BookStack y que su token funciona.

**`report_missing_doc`: apuntar lo que falta**
- **Para qué:** que el equipo sepa qué se pregunta y no está documentado, está incompleto, anticuado o se contradice.
- **Límite:** lo anota en un archivo del servidor. No cambia BookStack.

#### Cambiar la documentación

Ninguna función de `propose_` guarda nada: solo preparan el cambio y enseñan cómo quedaría.

**`propose_page_update`: preparar un cambio en una página**
- **Para qué:** mantener al día lo que ya existe.
- **Qué permite:**
  - corregir un texto o un comando, añadir una fila a una tabla, quitar filas obsoletas (`quitar_filas=true`), y añadir, sustituir o eliminar una sección (`remove_section`);
  - cambiar un procedimiento entero por otro (`replace_section` con `hasta`), aunque tenga más o menos pasos, sin duplicar encabezados ni tocar el «Registro de cambios»;
  - renombrar, mover a otro capítulo (creándolo si hace falta) y poner etiquetas;
  - poner en su paso exacto las capturas adjuntas en el chat (hasta 8 MiB por captura);
  - ajustar la propuesta antes de guardar sin perder el resto (`corrige`);
  - deshacer el último cambio de esa persona (`deshacer=true`).
- **Ejemplo:** «hemos cambiado estos dos pasos y sobra el apartado antiguo, ¿cómo lo dejarías?»
- **Límite:** no permite vaciar una página entera ni tocar el «Registro de cambios» directamente, y bloquea contraseñas o claves privadas.

**`propose_new_page`: preparar contenido nuevo**
- **Para qué:** documentar algo que no está, por ejemplo lo que acabáis de resolver en el chat.
- **Qué permite:** crear una página, un capítulo, un libro o un estante, o la página con su capítulo y su libro en una sola propuesta.
- **Límite:** no duplica un capítulo, libro o estante que ya exista. Los estantes nuevos necesitan `BOOKSTACK_WRITE_ALL=true`.

**`propose_delete_page`: enviar una página a la papelera (opcional)**
- **Para qué:** retirar páginas duplicadas u obsoletas (por ejemplo, al sustituir una guía antigua por una nueva) sin salir del chat.
- **Cómo se activa:** está desactivada por defecto; solo se expone si `BOOKSTACK_ALLOW_DELETE=true`.
- **Qué permite:** preparar el borrado de una página concreta (con motivo y ticket opcionales) y confirmarlo solo o en lote junto con otros cambios (por ejemplo, crear la guía nueva y enviar la antigua a la papelera en una sola confirmación).
- **Límite:** solo envía páginas a la **papelera de BookStack** (recuperables), nunca borra libros, capítulos ni estantes, exige confirmación en mensaje posterior y comprueba que nadie haya modificado la página entretanto (`STALE`).

**`apply_change`: guardar lo que la persona ha aceptado**
- **Para qué:** es la única función que escribe o envía a la papelera en BookStack.
- **Qué permite:** guardar una propuesta o varias juntas en lote (máximo 5 `change_id`), y subir sus capturas adjuntas.
- **Límite:** exige siempre que la propuesta se haya enseñado primero en el chat (`NOT_CONFIRMED` si el modelo intenta aplicar en el mismo turno). Cuando la persona confirma, en clientes compatibles (como Open WebUI) salta una ventana emergente verificada por el servidor; si el lote incluye borrados, aparece un aviso destacado arriba del todo (`ATENCIÓN: este lote incluye N borrado(s) de página`) listando los borrados en primer lugar. Tampoco guarda si la propuesta es de otra persona (`ACCESS_DENIED`), ha caducado (`EXPIRED`) o la página cambió entretanto (`STALE`). Con `BOOKSTACK_REQUIRE_FORM=true`, solo se guarda si la persona acepta la ventana emergente.

El modelo decide cuáles usar y en qué orden. El servidor le da la información y solo pone límites al escribir.

## Capturas en las respuestas

El MCP entrega al modelo todas las capturas de la página: su URL, su sección y el texto que acompañan. **Cuáles enseña lo decide el modelo**, así que depende de las instrucciones y del modelo que uses.

- **Pídeselo en las instrucciones.** Las [de ejemplo](prompts/asistente-bookstack.es.txt) piden todas las capturas de un procedimiento, en orden y justo después de su paso, aunque nadie las pida; en un dato suelto, solo la que lo enseña.
- **Usa un modelo capaz.** Es una instrucción, no una garantía: un modelo flojo puede saltarse alguna. En nuestras pruebas, los Qwen locales fueron mejor con el razonamiento activado; sin él, a veces repetían la misma búsqueda muchas veces.
- **La imagen la carga el navegador de cada persona directamente desde BookStack**, así que tiene que poder llegar a él.
- **Si el chat va por HTTPS, BookStack también**, o el navegador puede bloquear las imágenes. Con `STORAGE_TYPE=local_secure`, la persona debe tener además la sesión de BookStack iniciada.
- **Para que el modelo lea lo que hay dentro de una captura**, activa `get_image` y usa un modelo con visión. Comprueba los valores leídos de una imagen antes de usarlos.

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

## Usos de cada día

- **Actualizar un procedimiento obsoleto.** Pega el paso a paso nuevo, aunque lo haya escrito otra IA. El modelo busca la página, cambia lo que ha cambiado y conserva lo demás. El MCP le dice qué apartados, capturas y comandos desaparecen y en qué otras páginas siguen los viejos.
- **Guardar lo trabajado en el chat.** «Ahora mételo en BookStack»: `wiki_map` enseña estantes, libros y capítulos, el modelo propone un sitio y tú lo aceptas o dices otro. Si faltan el capítulo o el libro, se crean en la misma propuesta; para estantes nuevos hace falta `BOOKSTACK_WRITE_ALL=true`.
- **Deshacer.** «Me he equivocado, deshaz ese cambio» vuelve a la versión anterior, con confirmación, si nadie ha tocado la página después.
- **Ver qué falta.** Pregunta cuáles de una lista de tareas están documentadas y cuáles no.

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

En `mcp.env` hay que rellenar como mínimo `BOOKSTACK_URL`, `BOOKSTACK_PUBLIC_URL`, `BOOKSTACK_TOKEN_ID`, `BOOKSTACK_TOKEN_SECRET` y `MCP_BEARER_TOKEN`. Si Open WebUI no está en el mismo equipo, añade también a `MCP_ALLOWED_HOSTS` el nombre con el que llegará al MCP (ver «Conexión con Open WebUI»): Compose no lo hace solo. Para permitir escrituras, añade los IDs de libro en `BOOKSTACK_WRITE_BOOKS` o los de estante en `BOOKSTACK_WRITE_SHELVES` (todos sus libros, y crear libros nuevos en ellos). El resto de opciones están en [docs/OPCIONES.md](docs/OPCIONES.md).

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

### Registro en Open WebUI (con permisos de administración)

#### 1. Reenviar el usuario desde Open WebUI (obligatorio para escribir)

En el `docker-compose.yml` o entorno de Open WebUI asegúrate de tener esta variable y reinicia Open WebUI:

```bash
ENABLE_FORWARD_USER_INFO_HEADERS=true
```

Con ella, Open WebUI envía al MCP quién está escribiendo, el chat y el ID de mensaje: así el MCP firma el «Registro de cambios» con el autor real, aísla propuestas y capturas por usuario/chat y garantiza que la confirmación llega después de enseñar la propuesta.

#### 2. Conectar el servidor MCP en Open WebUI

1. Ve a **Panel de administración > Ajustes > Integraciones > +** (o **Herramientas externas** según versión).
2. Rellena:
   - **Tipo:** `MCP (Streamable HTTP)`
   - **URL:** `https://wiki.example.com/mcp-bookstack/mcp` (si Open WebUI está en otro servidor con nginx) o `http://mcp-bookstack:8765/mcp` (si comparte red Docker).
   - **Autenticación:** `Bearer`, con el valor exacto de `MCP_BEARER_TOKEN`.
   - **ID:** `bookstack` *(importante usar este ID si activas el filtro de capturas)*.
   - **Visibilidad:** el grupo o usuarios que vayan a utilizarlo.
3. Pulsa **Verificar conexión** y guarda.

#### 3. Activarlo en los modelos (dos formas)

- **Opción A — Modelo genérico (sin limitar la capacidad del modelo):**
  En **Panel de administración > Ajustes > Modelos** (o en un modelo existente), activa la herramienta **bookstack** (y marca **Visión** si el modelo soporta imágenes y vas a pasar capturas). El modelo razona con total libertad y decide cuándo consultar o proponer cambios en BookStack.
- **Opción B — Asistente dedicado de BookStack:**
  En **Espacio de trabajo > Modelos > Crear**, elige el modelo base, pega las instrucciones de [prompts/asistente-bookstack.es.txt](prompts/asistente-bookstack.es.txt), marca la herramienta **bookstack**, activa **Visión** (si aplica) y pon **Llamada a funciones: Nativa** y temperatura `0.2`.

#### 4. Activar subida de capturas desde el chat (opcional pero muy recomendado)

Para que las capturas que pegues en el chat se suban automáticamente a BookStack en el paso exacto donde correspondan (hasta **8 MiB** por imagen, tanto al subir como al leer con `get_image`):

1. En `mcp.env` del servidor MCP añade `BOOKSTACK_CHAT_IMAGES=true` y aplica con `sudo docker compose up -d`.
2. En Open WebUI ve a **Panel de administración > Funciones > + (Crear nueva función)**.
3. Pega el contenido completo de [examples/open-webui/filtro-capturas.py](examples/open-webui/filtro-capturas.py) y guárdalo. **No hay que rellenar ningún Valve ni copiar tokens**: el filtro lee automáticamente la URL y la clave Bearer de la conexión MCP con ID `bookstack` registrada en el paso 2.
4. Activa el filtro y asígnalo en los ajustes de los modelos con los que vayas a usar BookStack (asegurándote de que tengan **Visión** activada). Evita marcarlo como **Global** si usas Open WebUI para muchos otros chats con imágenes que no tienen relación con la wiki.

#### Configuración recomendada en `mcp.env` para administradores con acceso total

Si vas a montar `mcp-bookstack` en el **mismo servidor que BookStack** y tu equipo tiene permisos de administración sobre la wiki (recuerda que Docker no admite comentarios al final de una línea en `env_file`):

```bash
# URL interna para el MCP y URL pública que abren los navegadores.
# Si usas http://bookstack por red interna Docker, añade BOOKSTACK_ALLOW_HTTP=true.
BOOKSTACK_URL=https://wiki.example.com
BOOKSTACK_PUBLIC_URL=https://wiki.example.com
BOOKSTACK_TOKEN_ID=tu_token_id
BOOKSTACK_TOKEN_SECRET=tu_token_secret

BOOKSTACK_WRITE_ALL=true
# Borrado controlado (envía páginas a la papelera de BookStack; BookStack la vacía tras RECYCLE_BIN_LIFETIME, 30 días por defecto).
BOOKSTACK_ALLOW_DELETE=true
BOOKSTACK_REQUIRE_FORM=true
BOOKSTACK_CHAT_IMAGES=true
BOOKSTACK_MAX_IMAGE_BYTES=8388608

# Salida de: openssl rand -hex 32
MCP_BEARER_TOKEN=pega_aqui_tu_token_de_64_hex
MCP_ALLOWED_HOSTS=127.0.0.1:8765,localhost:8765,wiki.example.com
BOOKSTACK_TOOLS=search,read_page,list_content,wiki_map,get_image,recent_changes
GAPS_FILE=/data/huecos.jsonl
```

Prueba rápida: abre un chat con la herramienta `bookstack` activa y pregunta algo que esté documentado. Encima de la respuesta debe aparecer `bookstack_search` y, al final, el enlace a la página.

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
- **Quién puede usarlo lo comprueba el servidor en cada llamada**, por el correo que reenvía el chat: `BOOKSTACK_ALLOWED_USERS` (quién puede usarlo) y `BOOKSTACK_WRITE_USERS` (quién puede cambiar documentación). También se aplica a las cuentas de administración del chat, y quien llega sin identificar no entra. Una lista vacía no limita. Quien tenga el token Bearer puede hacerse pasar por cualquier correo: que no salga del servidor del chat y del MCP.
- **Dónde puede escribir** es lo que coincide entre el rol de BookStack del token y los libros o estantes indicados.
- Con `BOOKSTACK_REQUIRE_FORM=true`, nada se guarda sin aceptar el formulario (sellado criptográficamente con `requestState` y nonce de un solo uso, con resumen de riesgo calculado por el servidor: delta de caracteres, bloques de código y dominios externos nuevos), y un cliente que no lo muestre no puede escribir.
- **Capturas del chat:** con el [filtro de Open WebUI](examples/open-webui/filtro-capturas.py), las imágenes adjuntas en la conversación se colocan en su paso y se suben a BookStack al aceptar. Apagado por defecto (`BOOKSTACK_CHAT_IMAGES=true` para activarlo). Nunca se guarda el archivo original: el filtro vuelve a dibujar la imagen desde sus píxeles, y el servidor comprueba por su cuenta el archivo entero y lo rehace. Solo pasan PNG y JPEG, por su contenido; no pasan metadatos, datos añadidos, archivos disfrazados ni bombas de descompresión. Solo se guardan en memoria, por persona y por chat. Con otros clientes no llegan al MCP: cada una queda como una marca visible «Captura pendiente», y la persona la pega ahí en BookStack.
- La escritura se limita a los libros de `BOOKSTACK_WRITE_BOOKS` o de los estantes de `BOOKSTACK_WRITE_SHELVES`; los estantes nuevos solo con `BOOKSTACK_WRITE_ALL`. No se crea un capítulo, libro o estante que ya exista. Cada propuesta queda ligada a la persona que la pidió y no se aplica si la página ha cambiado entretanto. Si el cliente admite formularios MCP (Open WebUI sí), `apply_change` muestra a la persona un formulario con el cambio descrito por el servidor y solo se guarda si lo acepta; si no, con Open WebUI el servidor comprueba que el «sí» llega en un mensaje posterior; con agentes y stdio, la confirmación es la aprobación de herramientas del propio cliente.
- BookStack no permite guardar de forma condicional: la revisión se comprueba justo antes de guardar, y si alguien edita en ese mismo instante, se detecta después y se avisa.
- Un filtro rechaza guardar contraseñas y secretos. Es una red de seguridad: una contraseña débil sin etiqueta puede pasar.
- No se guarda código que se ejecute en el navegador (`<script>`, `javascript:`), además del filtro de BookStack. Déjalo activo: no pongas `ALLOW_CONTENT_SCRIPTS=true`.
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
