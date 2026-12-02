# OmniChat — Normalización de ids de Telegram en el core

Branch: `feat/telegram-id-normalization`, apilada sobre `feat/group-admin-actions` (PR #25).

## Specs

**S1 — Un id de Telegram no se guarda como teléfono**
> "ok normalicemos los ids de telegram"

Cuando el canal de una conversación es de Telegram, el core guarda el identificador tal como lo emite el proveedor (`u<id>` para una persona, `g<id>` para un chat básico, `c<id>` para un canal/supergrupo, y `<padre>_topic_<n>` para un tema). No se le aplica `identity.NormalizeIdentifier`, que convierte cualquier cadena con dígitos en `"+"+dígitos`. El prefijo lo aporta el plugin y perderlo rompe la resolución.

**S2 — La búsqueda por identidad escrita sigue igual**
Cuando el usuario escribe un teléfono o un email para buscar o vincular un contacto, se sigue normalizando como hasta ahora: esa cadena es una identidad declarada por la persona, no un id de proveedor. Normalizar ahí es correcto y no cambia.

**S3 — Reparación de lo ya guardado**
Las filas de `contact_channels` de Telegram cuyo `remote_id` quedó en la forma `+<dígitos>` por el bug se reparan una sola vez a `u<dígitos>`, que es de donde vinieron: el ingest 1:1 es el único camino que aplicaba la normalización. La reparación es idempotente y no toca:
- filas que ya están en la forma canónica;
- otros proveedores;
- una fila `+<dígitos>` cuando ya existe la fila canónica equivalente (colisión de la única `(provider, account_id, remote_id)`): se deja como está y se registra una línea, porque elegir cuál borrar es una decisión de datos que no corresponde tomar sola.

**S4 — Sin cambios de comportamiento visibles más allá del id**
Las conversaciones, los mensajes y los contadores no se tocan: sólo cambia el `remote_id` del canal. Marcar leído, enviar e iniciar chat desde la información dejan de depender del índice por dígitos del plugin de Telegram.

## Tasks

- [ ] **T1** (S1, S2) | Route: worker | `identity`/ingest: dejar de normalizar el id de canal de Telegram, con test que falla con el comportamiento anterior y prueba de que el 1:1 de WhatsApp sigue normalizando | Commit: —
- [ ] **T2** (S3, S4) | Route: worker | Migración idempotente `+<dígitos>` → `u<dígitos>` para `provider='telegram'`, contando y salteando colisiones, con tests sobre base legacy | Commit: —
- [ ] **T3** (S1-S4) | Route: inline | Docs/CHANGELOG, suite completa de los cinco módulos, review nativo | Commit: —

## Log

- **L1** — Pedido del usuario: "ok normalicemos los ids de telegram". Viene del diagnóstico de read-sync: el core guardaba `+1825028508` donde el plugin emite `u1825028508`, y la lectura sólo funcionaba por el índice por dígitos del plugin.
- **L2** — Evidencia del ingest: los mensajes 1:1 pasan por `graph.ResolveOrLinkChannel` (`core/cmd/conduitd/main.go:483`), que aplica `NormalizeIdentifier` (`core/pkg/identity/graph.go:42`, `normalizer.go:28-31`); los mensajes de grupo/canal usan el `chatTarget` crudo, y por eso los supergrupos conservan `c<id>`. La asimetría explica que sólo los 1:1 quedaran en formato teléfono.
- **L3** — Alcance elegido: arreglar el ingest y reparar los datos existentes, sin tocar la búsqueda por identidad escrita (S2), que sí debe normalizar.
- **L4** — Implementado: `afbfa6c` (S1/S2, `identity.ChannelRemoteID` decide por proveedor en la entrada del grafo, que es el único punto que conoce el proveedor y cubre los tres caminos que escriben canales) y `a126902` (S3/S4, migración idempotente con omisión por colisión). Verificación independiente (`gentle-ai-verify`): S1, S2, S3 y S4 **PASS**, sin bloqueantes; auditó los cinco escritores de canales y probó que ninguno puede producir una fila `+<dígitos>` de Telegram, y que un volcado completo de las demás tablas queda byte-idéntico tras la migración. Avisos suyos no bloqueantes: (a) buscar un contacto tipeando el id numérico pelado ya no lo encuentra (consecuencia de la reparación, fuera de S2); (b) el error de la migración se imprime y se traga, igual que el resto del archivo; (c) las omisiones por colisión se re-loguean en cada arranque.
- **L5** — Review nativo: el refuter marcó dos hallazgos y el validador dirigido **rechazó** la corrección y paró el linaje (`state: escalated`, `review-a5688d889494a1e9`). Los dos hallazgos no se sostienen contra el código: `identity.Hints` declara `Phone` y `Email` desde antes de este cambio (el paquete compila y sus tests pasan, y el test agregado en `b7b8384` lo fija), y `contact_channels.account_id` es `NOT NULL` en el esquema, así que una fila canónica con cuenta NULL no puede existir (lo fija `TestContactChannelAccountIDIsNotNull`). El candidato queda **sin aprobación nativa**; entregarlo o volver a revisarlo es decisión del usuario.
- **L6** — CI de GitHub: los cuatro PRs del core fallaban el job `go` por `gofmt` en `core/pkg/domain/models.go`, un archivo que ya venía desformateado desde antes de esta rama (por eso #23 también fallaba). Se formateó y se replicó el commit en las cuatro ramas. Los plugins fallaban en `go vet` con `missing go.sum entry` y luego con `PluginSearchDirectoryRequest undefined`: el tag `sdk/v0.3.0` apuntaba a un commit anterior al contrato de admin. Se publicó **`sdk/v0.4.0`** en la punta de `feat/group-admin-actions` (`632ec8f`) y los plugins subieron a esa versión. Todos los PRs quedaron en verde.
- **L7** — Review nativo: el linaje sigue abierto en `review-f6be8da069091c2e` (sucesor de `review-0243381b959abfed`, que a su vez sucedió a `review-b0e7e3a79d3520fa` por `scope_changed`). Cada commit nuevo invalida el alcance congelado y exige `recover`; los cambios de CI (`gofmt`, versión del sdk) provocaron dos recuperaciones. Pendiente: capturar las dos lentes del candidato actual y cerrar.
