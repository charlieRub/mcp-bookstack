# Guía para auditar el MCP

Son unas 5.000 líneas de JavaScript sin compilar, con cuatro dependencias directas de producción y versiones exactas. Esta guía dice dónde está cada control y qué test lo demuestra.

## Mapa del código

```
cli.mjs              arranque y --config
  ├─ config.mjs          todas las opciones, en una tabla
  ├─ http-bearer.mjs     modo --http: token Bearer
  ├─ https.mjs           modo --https: certificado de cliente
  └─ mcp-handler.mjs     lo común de ambos
       └─ server.mjs         herramientas que ve el modelo, plazos y auditoría
            ├─ service.mjs       consulta y avisos de lo no documentado
            │    ├─ search-index.mjs  índice por secciones
            │    ├─ query.mjs         buscador de BookStack (respaldo)
            │    └─ images.mjs        capturas
            └─ write.mjs         proponer → confirmar → aplicar
                 ├─ proposal-store.mjs  propuestas pendientes y bloqueos
                 ├─ markdown-edit.mjs   operaciones sobre el texto
                 └─ secrets.mjs         detector de secretos
bookstack-api.mjs    única salida hacia BookStack
text.mjs, errors.mjs utilidades
```

Orden de lectura recomendado: `bookstack-api.mjs`, `write.mjs` (desde `class WriteService`), `server.mjs`, `config.mjs`.

## Controles

| Control | Código | Test |
|---|---|---|
| Solo se llama a rutas de una lista cerrada; no existe DELETE | `bookstack-api.mjs` · `READ_ROUTES`, `WRITE_ROUTES` | `write.test` «solo permite crear y actualizar» |
| TLS 1.3 verificado, sin redirecciones; no se puede desactivar | `bookstack-api.mjs` · `createDispatcher`; `config.mjs` · `loadConfig` | `tls.test`, `config.test` |
| Escritura apagada por defecto y limitada a libros concretos | `write.mjs` · `allowed` (al proponer y al aplicar) | `write.test` «Solo escribe en libros permitidos» |
| Nada se guarda sin propuesta y confirmación | `write.mjs` · `apply`, `applyChanges` | `write.test` «propone sin escribir» |
| La confirmación llega en un mensaje posterior a la propuesta (Open WebUI) | `write.mjs` · `confirmable` (`NOT_CONFIRMED`) | `write.test` «en el mismo mensaje se rechaza», «Dos páginas» |
| Cada propuesta es de una persona; sin identidad no se escribe | `server.mjs` · `wtool`; `write.mjs` · `getLiveProposal` | `write.test` «Dos páginas: … ni propuestas de otra persona» |
| No se pisan cambios ajenos, ni con varias personas a la vez | `write.mjs` · `checkFresh` (`STALE`); `proposal-store.mjs` · `lockKeysOf`, `runExclusive` | `write.test` «No pisa cambios ajenos», `concurrency.test`, `test:stress` |
| Las escrituras no se reintentan; si hay duda, se dice | `write.mjs` · `sendWrite` (`UNCERTAIN`) | `write.test` «si no se sabe si se guardó» |
| No se vacían páginas, ni se pierden filas, ni se rompen bloques de código | `markdown-edit.mjs` · `analyzeChange`; `write.mjs` · `checkCodeBlocks` | `write.test` «vacía la página», «perdiendo filas» |
| No se guardan secretos | `secrets.mjs` · `findSecret` | `write.test` «Bloquea secretos», «ningún formato habitual esquiva el detector» |
| Token Bearer comparado en tiempo constante; `Host` y `Origin` comprobados | `http-bearer.mjs` (`timingSafeEqual`); `mcp-handler.mjs` · `checkRequest` | `http-bearer.test` |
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
