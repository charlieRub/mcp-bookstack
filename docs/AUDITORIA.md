# Guía para auditar el MCP

Son unas 10.000 líneas de JavaScript sin compilar, con cuatro dependencias directas de producción y versiones exactas. Esta guía dice dónde está cada control y qué test lo demuestra.

## Mapa del código

```
cli.mjs              arranque y --config
  ├─ tokens-cli.mjs      orden «tokens»: altas, bajas y comprobación
  ├─ config.mjs          todas las opciones, en una tabla
  ├─ http-bearer.mjs     modo --http: token Bearer
  ├─ https.mjs           modo --https: certificado de cliente
  └─ mcp-handler.mjs     lo común de ambos
       ├─ identity.mjs       quién pregunta: JWT de Open WebUI o cabecera
       ├─ user-tokens.mjs    con qué cuenta de BookStack se le atiende
       │    ├─ tokens-file.mjs   lee y sustituye el archivo de tokens
       │    └─ user-index.mjs    índice con solo sus páginas
       └─ server.mjs         herramientas que ve el modelo, plazos y auditoría
            ├─ service.mjs       consulta y avisos de lo no documentado
            │    ├─ search-index.mjs  índice por secciones
            │    ├─ query.mjs         buscador de BookStack (respaldo)
            │    └─ images.mjs        capturas
            └─ write.mjs         proponer → confirmar → aplicar
                 ├─ proposal-store.mjs  propuestas pendientes y bloqueos
                 ├─ attachments.mjs     capturas adjuntas en el chat
                 ├─ clean-image.mjs     comprueba y rehace cada captura
                 ├─ markdown-edit.mjs   operaciones sobre el texto
                 └─ secrets.mjs         detector de secretos
bookstack-api.mjs    única salida hacia BookStack
text.mjs, errors.mjs utilidades
```

Orden de lectura recomendado: `bookstack-api.mjs`, `write.mjs` (desde `class WriteService`), `server.mjs`, `config.mjs`.

## Controles

| Control | Código | Test |
|---|---|---|
| Solo se llama a rutas de una lista cerrada; DELETE solo sobre `pages/:id` si `BOOKSTACK_ALLOW_DELETE=true` (apagado por defecto; envía a la papelera) | `bookstack-api.mjs` · `READ_ROUTES`, `WRITE_ROUTES` | `write.test`, `auditoria.test` |
| TLS 1.3 verificado, sin redirecciones; no se puede desactivar | `bookstack-api.mjs` · `createDispatcher`; `config.mjs` · `loadConfig` | `tls.test`, `config.test` |
| Escritura apagada por defecto y limitada a libros concretos | `write.mjs` · `allowed` (al proponer y al aplicar) | `write.test` «Solo escribe en libros permitidos» |
| Solo lo usan las personas de la lista; solo escriben las autorizadas | `config.mjs` · `inList`; `server.mjs` · `operation`, `wtool` | `http-bearer.test` «Quién puede usarlo» |
| Con `require_form`, nada se guarda sin aceptar el formulario | `server.mjs` · `wtool` (`FORM_REQUIRED`) | `http-bearer.test` «Quién puede usarlo» |
| De una captura solo se guarda la imagen: PNG o JPEG comprobados y rehechos, sin metadatos ni datos añadidos | `clean-image.mjs` | `attachments.test` «Limpieza» |
| Las capturas del chat son de una persona y un chat, y solo se suben al aceptar | `attachments.mjs`; `mcp-handler.mjs` · `receiveAttachment`; `write.mjs` · `uploadImages` | `attachments.test`, `http-bearer.test` «/adjuntos» |
| Nada se guarda sin propuesta y confirmación | `write.mjs` · `apply`, `applyChanges` | `write.test` «propone sin escribir» |
| La confirmación llega en un mensaje posterior a la propuesta (Open WebUI) | `write.mjs` · `confirmable` (`NOT_CONFIRMED`) | `write.test` «en el mismo mensaje se rechaza», «Dos páginas» |
| Cada propuesta es de una persona; sin identidad no se escribe | `server.mjs` · `wtool`; `write.mjs` · `getLiveProposal` | `write.test` «Dos páginas: … ni propuestas de otra persona» |
| No se pisan cambios ajenos, ni con varias personas a la vez | `write.mjs` · `checkFresh` (`STALE`); `proposal-store.mjs` · `lockKeysOf`, `runExclusive` | `write.test` «No pisa cambios ajenos», `concurrency.test`, `test:stress` |
| Las escrituras no se reintentan; si hay duda, se dice | `write.mjs` · `sendWrite` (`UNCERTAIN`) | `write.test` «si no se sabe si se guardó» |
| No se vacían páginas, ni se pierden filas, ni se rompen bloques de código | `markdown-edit.mjs` · `analyzeChange`; `write.mjs` · `checkCodeBlocks` | `write.test` «vacía la página», «perdiendo filas» |
| No se guarda código que se ejecute en el navegador (`<script>`, `on…=`, `javascript:`), salvo como ejemplo | `write.mjs` · `checkActiveHtml`; `text.mjs` · `activeHtml` | `write.test` «Contenido activo» |
| Cerrar el formulario de confirmación no guarda nada ni se cuenta como un rechazo | `server.mjs` · `apply_change` | `http-bearer.test` «Formulario de confirmación» |
| No se guardan secretos | `secrets.mjs` · `findSecret` | `write.test` «Bloquea secretos», «ningún formato habitual esquiva el detector» |
| Token Bearer comparado en tiempo constante; `Host` y `Origin` comprobados | `http-bearer.mjs` (`timingSafeEqual`); `mcp-handler.mjs` · `checkRequest` | `http-bearer.test` |
| Con archivo de tokens, quien no está en él no usa el token común | `config.mjs` · `validateConfig`; `user-tokens.mjs` · `tokenFor` | `user-tokens.test` «Modo estricto» |
| Cada persona busca, lee y ve capturas solo de lo que BookStack le enseña | `user-tokens.mjs` · `UserSession`; `user-index.mjs` | `user-tokens.test` «Aislamiento con índice», «recent_changes y get_image» |
| Con `MCP_USER_JWT_SECRET`, la identidad sale solo de un JWT HS256 válido | `identity.mjs` · `verifyUserJwt` | `user-tokens.test` «JWT de Open WebUI», «la identidad sale solo del JWT» |
| Una propuesta o un «deshacer» no se usa con otra cuenta de BookStack | `write.mjs` · `getLiveProposal`, `proposeUndo` (`credential`) | `user-tokens.test` «si el token cambia», «Deshacer» |
| El archivo de tokens se sustituye entero, con permisos 600, y ninguna orden enseña un secreto | `tokens-file.mjs` · `replaceTokensFile`; `tokens-cli.mjs` | `user-tokens.test` «CLI tokens», «Sustituir el archivo» |
| Si el token se revoca, el índice se vacía | `search-index.mjs` · `clearAll` | `search-index.test` «vacía memoria» |
| Las personas tienen prioridad y cupo frente al indexado | `bookstack-api.mjs` · `Limiter`, `RateLimitBudget` | `concurrency.test` |
| Ningún texto puede bloquear el servidor | `secrets.mjs`, `text.mjs`, `images.mjs` (repeticiones con tope) | `test/hostile.mjs` |
| Plazos, colas y tamaños acotados | `bookstack-api.mjs`, grupo «Límites» de [OPCIONES](OPCIONES.md) | `bookstack-api.test`, `protocol.test` |
| Los errores no muestran datos internos | `errors.mjs` · `publicError` | `config.test` |
| El servidor da datos, no órdenes: lo no documentado llega como dato (`cobertura`) y la respuesta la decide el agente | `service.mjs` · `searchIndex` (`cobertura`); `server.mjs` · `rememberGaps`, `stopRepeatedMisses` | `service.test` «dato neutro», `search-index.test` |

## Leer y guardar a la vez

- **Leer** nunca espera a una escritura.
- **Guardar** bloquea solo esa página; crear bloquea el libro, para no duplicar nombres. Dentro del turno se vuelve a comprobar la revisión y después se guarda. Así, dos cambios del asistente sobre la misma página nunca se pisan: el segundo recibe `STALE` y se propone de nuevo.
- **Indexar** deja siempre una petición libre para las personas y se detiene cuando queda menos de un tercio del cupo por minuto de BookStack.
- Los bloqueos viven en la memoria del proceso: **ejecuta un solo contenedor del MCP por BookStack** si hay escritura.

## Registro

Una línea JSON por evento, en stderr (`docker logs mcp-bookstack`). Sin consultas, documentos ni secretos.

| Evento | Significado | Campos útiles |
|---|---|---|
| `mcp_operation` | Uso de una herramienta | `tool`, `status`, `usuario`, `duration_ms`, `change_id` |
| `bookstack_write` | Algo se guardó en BookStack | `change_id`, `usuario`, `kind`, `page_id` o `chapter_id`, `revision`, `confirmacion` |
| `bookstack_write` con `resultado: "incierto"` | No se sabe si se guardó: hay que revisarlo | `ruta`, `error` |
| `index_refresh`, `index_error`, `index_revoked` | Estado del índice | `pages`, `failed`, `message` |
| `user_tokens_error`, `user_view_stale`, `user_view_degraded` | Archivo de tokens que no vale; búsqueda con lista anterior o sin índice | `motivo`, `message` |
| `hueco_documentacion` | Tema no documentado | `tema`, `motivo` |

Seguir un cambio, de la propuesta a lo guardado:

```bash
docker logs mcp-bookstack 2>&1 | grep '"change_id":"<id>"'
```

Dos excepciones que conviene conocer: `hueco_documentacion` contiene el tema escrito por el modelo (se quitan los correos y se rechazan los secretos), y `BOOKSTACK_DEBUG_QUERIES=true` escribe las consultas.

## Comprobarlo

En una copia del código con permiso de escritura (no dentro del contenedor, que es de solo lectura): `npm run deps:check` deja su informe en `evidence/`.

```bash
npm ci --ignore-scripts
npm run security:gate        # vulnerabilidades y tests
npm run test:stress          # datos aleatorios, fallos, ataques y carga (sin laboratorio, 1 minuto)
sha256sum -c SHA256SUMS      # los archivos son los entregados
node src/cli.mjs --config    # configuración efectiva, sin secretos
```

## Límites conocidos

- **Permisos compartidos.** Todas las personas leen lo que ve el token del MCP, no lo que vería cada una en BookStack. El token debe tener solo los permisos que pueda ver todo el grupo.
- **Retraso al retirar permisos.** Si se le quita una página al token, deja de aparecer en la búsqueda en el siguiente refresco (1 minuto por defecto). `read_page` lo respeta al instante.
- **La identidad la da Open WebUI.** El MCP confía en la cabecera de usuario de quien presenta el token Bearer. Quien tenga ese token puede hacerse pasar por cualquiera: no lo compartas.
- **La confirmación la interpreta el modelo.** Con Open WebUI se garantiza que la persona ha contestado después de la propuesta, pero es el modelo quien entiende que ha dicho «sí». Con otros clientes ni siquiera eso se puede comprobar: en el registro aparece `confirmacion: "declarada por el modelo"`. Por eso la escritura se limita por libro, no borra y deja revisión en BookStack.
- **Edición directa en BookStack.** Su API no permite «guardar solo si nadie ha cambiado la página». Si alguien guarda desde el navegador en los milisegundos entre la comprobación y el guardado del MCP, su cambio quedaría tapado, aunque recuperable en el historial de revisiones.
- **La detección de secretos es por patrones.** Cubre 33 formatos habituales, sin falsas alarmas en las 417 páginas de prueba. Una contraseña sin etiqueta solo se reconoce si mezcla minúsculas, mayúsculas, cifras y símbolos: «verano2026» en una celda cualquiera puede pasar.
