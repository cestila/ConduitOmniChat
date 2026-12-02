# OmniChat — Acciones de admin de grupo (entrega 2)

Branch: `feat/group-admin-actions`, apilada sobre `feat/contact-group-info-parity` (PR #23). Rebase a `main` cuando #23 mergee. Sibling plugin repos `conduit-plugin-whatsapp` y `conduit-plugin-telegram` reciben sus commits en sus propias ramas `feat/group-admin`.
Test runners: `cd core && go test ./...`, `cd sdk && go test ./...`, `cd gui && npm test`, cada plugin `go test ./...`.

## Specs

**S1 — Acciones de admin disponibles desde el panel de grupo**
> "mas si soy admin del grupo poder agregar contactos al grupo etc"

Con el rol propio `owner`/`admin` **y** la capability `group_admin` del plugin, el panel de grupo ofrece: agregar miembro, quitar miembro, promover a admin, degradar a miembro y salir del grupo. Sin la capability, o con rol propio `member`/`unknown`, las acciones no se ofrecen y el panel explica el motivo; nunca se muestran habilitadas para después fallar con un error de permisos del proveedor.

**S2 — Agregar miembro desde contactos guardados y desde el directorio del proveedor**
> "Contactos guardados + directorio del proveedor"

El selector de agregar miembro busca en dos fuentes: (a) contactos ya guardados que tengan canal del mismo proveedor y la misma cuenta que el grupo, y (b) el directorio del proveedor, sólo cuando el plugin declara la capability `contact_directory`. Una consulta al directorio que falla o no está disponible deja el selector funcionando con los contactos guardados y lo dice en pantalla: la acción no se cae entera por el directorio. Los que ya son miembros del grupo no se ofrecen como candidatos.

**S3 — Confirmación sólo para lo destructivo**
> "Confirmar sólo lo destructivo"

Quitar un miembro y salir del grupo piden confirmación explícita que nombra el grupo y, cuando corresponde, la persona. Agregar un miembro, promover y degradar no piden confirmación.

**S4 — Salir del grupo conserva el hilo local**
> "Queda la conversación, marcada como salida"

Después de salir del grupo la conversación sigue en la lista, marcada como salida, con su historial legible; enviar mensajes a ese grupo queda bloqueado con motivo visible. El snapshot de participantes se vacía porque el usuario ya no pertenece al grupo.

**S5 — Un rechazo del proveedor no ensucia el estado local**
Cuando el proveedor rechaza una acción (no soy admin, usuario bloqueado, límite del grupo, sin conexión), la UI muestra el motivo y no se toca el snapshot de participantes ni la marca de salida. El snapshot se actualiza sólo después de que el proveedor confirma: mutación exitosa → refresco de `GetGroupInfo` → snapshot nuevo.

**S6 — Contrato de plugin y capacidades (aditivo)**
`PluginService.GroupAdmin` con un enum de operación (`ADD`, `REMOVE`, `PROMOTE`, `DEMOTE`, `LEAVE`) y `PluginService.SearchDirectory` con consulta y límite; capabilities `group_admin` y `contact_directory`. En `ConduitService`, un RPC por acción más la búsqueda, de modo que la GUI nunca hable con el plugin. El cambio es aditivo: no se sube `pluginsdk.ProtocolVersion`.

## Tasks

- [x] **T1** (S6) | Route: delegado (worker) | Contrato protobuf + `pluginsdk`: `GroupAdmin`, `SearchDirectory`, capabilities `group_admin`/`contact_directory`, RPCs de `ConduitService`, `make proto`, tests del SDK | Commit: `ffbfaac`
- [x] **T2** (S4) | Route: inline delegado (worker) | Storage: columna `conversations.left_at` + migración, `MarkConversationLeft`, `ClearParticipants`, tests sobre esquema legacy | Commit: `606dcc0`
- [x] **T3** (S1, S5, S6) | Route: delegado (worker) | Core RPC: gate por rol propio + capability, llamada al plugin, refresco del snapshot, bloqueo de envío en grupo abandonado, tests | Commit: `d502f22`
- [x] **T4** (S1, S2) | Route: delegado (worker) | Plugin WhatsApp: `GroupAdmin` (add/remove/promote/demote/leave) y `SearchDirectory` sobre el store local de whatsmeow | Commit: `6d45896` (repo plugin) + `2b531e6` (CHANGELOG)
- [x] **T5** (S1, S2) | Route: delegado (worker) | Plugin Telegram: `GroupAdmin` (`inviteToChannel`/`kick`/`editAdmin`/`leaveChannel`, `messages.deleteChatUser` en grupos básicos) y `SearchDirectory` (`contacts.search`) | Commit: `ee63a56` (repo plugin) + `48d57ec` (CHANGELOG)
- [x] **T6** (S1-S4) | Route: delegado (worker) | GUI: acciones en el panel de grupo gateadas por rol y capability, selector de agregar miembro con las dos fuentes, confirmaciones destructivas, marca de salida en la lista y bloqueo de envío | Commit: `3d9db67`
- [x] **T7** (S1-S6) | Route: inline | Docs (`docs/PLUGINS.md`, `README.md`), CHANGELOG, suite completa, slices de commit | Commit: `1aee6b0`

## Log

- **L1** — Pedido original del usuario: "mas si soy admin del grupo poder agregar contactos al grupo etc... un funcionanmiento completo de la informacion de contactos y grupos". En la entrega 1 quedó registrado como S3 sin contrato ("Acciones de admin de grupo (segunda entrega, no incluida acá)").
- **L2** — Arranque de la entrega 2: "Ok vamos con el PR y milestone 2". Los PR #23 (core), #7 (whatsapp) y #9 (telegram) quedaron abiertos antes de empezar; esta rama se apila sobre `feat/contact-group-info-parity` porque reusa `conversation_participants`, `GetConversationDetails` y la capability `group_info`.
- **L3** — Decisión de origen de candidatos para agregar al grupo: "Contactos guardados + directorio del proveedor". Implica que el directorio es opcional por plugin (capability `contact_directory`) y que su ausencia o fallo no anula la acción.
- **L4** — Decisión de confirmaciones: "Confirmar sólo lo destructivo" — quitar miembro y salir del grupo confirman; agregar, promover y degradar no.
- **L5** — Decisión sobre salir del grupo: "Queda la conversación, marcada como salida" — historial conservado, envío bloqueado, snapshot de participantes vacío.
- **L6** — Estado de partida verificado en el contrato: `PluginService` no tiene mutaciones de grupo (sólo `GetGroupInfo`) y el único camino de contactos del proveedor es `SyncContacts` masivo (`sdk/proto/conduit.proto:95`), así que el directorio necesita un RPC propio con consulta y límite en lugar de reusar el sync completo.
- **L7** — Ejecución por slices de ~2000 líneas, cada una un commit revisable: `ffbfaac` proto, `606dcc0` storage, `ac5415f` `left_at_unix` en el payload de conversación, `d502f22` core RPC, `6d45896`+`2b531e6` WhatsApp, `ee63a56`+`48d57ec` Telegram, `3d9db67` GUI, `1aee6b0` docs. Los tres repos viejos más el nuevo suman ~8.6k líneas contra `origin/main`, así que para publicar conviene una cadena de PRs por capa (proto/storage/rpc, GUI, cada plugin), no un PR único.
- **L8** — `left_at` se guarda como INTEGER de segundos unix, distinto de las columnas DATETIME del resto de `conversations`. La migración usa el mismo mecanismo idempotente que `description`. Si se prefiere DATETIME, es un único lugar a cambiar.
- **L9** — Dos superficies hubo que ampliar a mitad de camino, ambas por brecha del plan y no por criterio: `manifest.go` en cada plugin es la fuente autoritativa de la lista de capabilities (no `plugin.go`, como decía el brief de T4/T5), y `gui/main.js` es donde viven los `ipcMain.handle` sin los cuales la API nueva del preload rechaza en runtime. Las dos ampliaciones se autorizaron sobre la marcha.
- **L10** — Verificación final: `sdk` y `core` verdes, `gui` 33/33 suites (`npm test`, 89 checks en el archivo de info de contacto/grupo), plugins WhatsApp y Telegram verdes cada uno. Diferencial contra el base para los comandos que comparten el código tocado (render/send de la GUI): mismo conjunto de suites en verde, sólo difieren los checks nuevos. La GUI no tiene test automatizado del wiring de IPC: `main.js` es sólo Electron y el harness de jsdom sustituye `conduitAPI`; queda cubierto por inspección contra los handlers vecinos.
- **L11** — Review nativo por candidatos (seis linajes, todos `approved` con autoridad quemada): proto (`review-db3eefb498500a0b`), storage (`review-beccd82ec86941de`, escalada ítem 1), core RPC (`review-57776e544974ee79`), GUI (`review-2f122f15f3ebf305`), WhatsApp (`review-da2a22c90c6377f7`), Telegram (`review-287ed1389b4162f3`). Como el review base-diff siempre compara contra HEAD, los candidatos intermedios se revisaron en worktrees desacoplados en `/tmp` (borrados después).
- **L12** — Dos correcciones reales que salieron del review, ambas con test: `2020013` (`AddGroupMember` descartaba el `display_name` que elige el usuario; ahora se usa como respaldo cuando el snapshot del proveedor vuelve sin nombre) y `b279344` (el buscador de agregar miembro re-renderizaba el panel en cada tecla y perdía el foco; ahora lo recupera, y el harness trackea el elemento enfocado para fijar la regresión).
- **L13** — Avisos no bloqueantes que quedan como trabajo posterior, del más al menos urgente: (a) `applyGroupLeave` hace tres escrituras sin transacción, así que un fallo intermedio deja la salida marcada con participantes; (b) el guard de `SendMessage` no es fail-closed: si `ConversationLeftAt` falla, deja enviar; (c) en el plugin de WhatsApp `p.client` se lee sin `p.mu` en `groupOps`/`groupInfoSnapshot` (ruta observable bajo `-race`); (d) un reintento del caller tras un refresco de snapshot fallido puede re-aplicar una mutación que el proveedor ya aceptó; (e) una respuesta lenta del directorio puede pisar resultados más nuevos en el picker; (f) `SearchDirectory` acepta límites positivos sin tope superior; (g) `GetChannelsByServerIDs` y las rutas de error de storage no están cubiertas por tests.
- **L14** — Los tres avisos sustantivos del review quedaron corregidos antes de publicar: `8fd1f5b` (salir del grupo marca y vacía el snapshot en una sola transacción mediante `LeaveConversation`, y el guard de envío es fail-closed: si no se puede leer la marca de salida no se envía) y `1d3987a` en el plugin de WhatsApp (`groupOps` y `groupInfoSnapshot` leen `p.client` bajo `p.mu`, como el resto del plugin). Quedan como seguimiento los avisos menores: reintento que puede re-aplicar una mutación ya aceptada, respuestas viejas del directorio pisando las nuevas, límite positivo sin tope, y las rutas de lectura/error sin test.
