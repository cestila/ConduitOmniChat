# OmniChat — Contact & Group Info Parity (WhatsApp Web / Telegram Web)

Branch: `feat/contact-group-info-parity`. Sibling plugin repos `conduit-plugin-whatsapp` and `conduit-plugin-telegram` get their own commits on their own branches.

## Specs

**S1 — Info de contacto en el chat y en la lista de contactos**
> "quisiera que trabajemos en la informacion de los contactos en los chats, en los grupos y tambien en la lista de contactos"
> "necesitamos que funcionen como en whatsapp web y telegram web"
> "tambien poder iniciar un chat desde la informacion todo como en whatsapp web y telegram web"

Un panel de información de contacto se abre desde el header del chat activo (`#btn-chat-info`, hoy sin handler) y desde la lista de contactos. Muestra: avatar, nombre (con el nombre bloqueado respetado), teléfono, email, y todas las cuentas/proveedores vinculadas al contacto, marcando cuál es la preferida. Desde cada cuenta se puede iniciar un chat 1:1.

**S2 — Info de grupo completa (miembros y roles)**
> "en los grupos con toda la informacion del grupo"

Un panel de información de grupo se abre desde el header cuando la conversación es un grupo. Muestra: avatar, título, descripción, cantidad de miembros, y la lista de miembros con su rol (`owner`/`admin`/`member`), marcando al propio usuario. La lista se sirve desde la base local y se refresca contra el proveedor al abrir el panel; si el refresco falla se muestran los datos persistidos y el motivo del fallo, nunca una lista vacía por error de red.

**S3 — Acciones de admin de grupo (segunda entrega, no incluida acá)**
> "mas si soy admin del grupo poder agregar contactos al grupo etc"

Agregar contactos al grupo, quitar miembros, promover/degradar admin y salir del grupo se habilitan sólo cuando el rol propio en el grupo es `owner`/`admin` y el plugin declara la capacidad correspondiente. Fuera del alcance de esta entrega: acá sólo se registra el contrato y el rol ya se persiste para poder gatearlo después.

**S4 — Iniciar chat desde la información**
> "tambien poder iniciar un chat desde la informacion todo como en whatsapp web y telegram web"

Desde el panel de contacto se inicia chat con cualquiera de sus cuentas. Desde el panel de grupo se inicia chat 1:1 con un miembro, usando su canal resuelto en la base local; si el miembro no tiene canal resoluble, la acción se muestra deshabilitada con el motivo visible en lugar de fallar en silencio.

**S5 — Mismo comportamiento en WhatsApp y Telegram**
> "necesitamos que funcionen como en whatsapp web y telegram web"
> "todo como en whatsapp web y telegram web"

El contrato de plugin es genérico: el core y la GUI no tienen código por proveedor. Cada plugin declara la capacidad `group_info` en su manifest; un plugin que no la declara omite la sección de miembros con un aviso explícito, sin romper el resto del panel.

## Tasks

- [x] **T1** (S2, S5) | Route: delegated → inline (writer gate refused: unit smaller than a writer start) | Protobuf contract: `PluginService.GetGroupInfo`, `ConduitService.GetConversationDetails`, `GroupParticipant`, capability key `group_info` | Commit: `8953001`
- [x] **T2** (S2) | Route: inline (writer gate refused) | Storage: `conversation_participants` table + `conversations.description` migration + CRUD | Commit: `2b3649e`
- [x] **T3** (S1, S2, S4, S5) | Route: inline | Core RPC + wiring: refresh via plugin, upsert participants, resolve participant→contact channels for start-chat | Commit: `109c5cc`
- [x] **T4** (S2, S5) | Route: inline | WhatsApp plugin: `GetGroupInfo` (title, topic, participants + admin flags) + manifest capability | Commit: `686b4ab` + `fb5376a` (`conduit-plugin-whatsapp`, branch `feat/group-info`)
- [x] **T5** (S2, S5) | Route: delegated (worker) | Telegram plugin: `GetGroupInfo` (full channel, participants, admin rights) + manifest capability | Commit: `cd0e183` + `37f0453` (`conduit-plugin-telegram`, branch `feat/group-info`)
- [x] **T6** (S1, S2, S4) | Route: delegated (worker) | GUI: info drawer (contact + group), header wiring, contact-list entry, start chat from info, capability gating | Commit: `c3b6571`
- [x] **T7** (S1-S5) | Route: inline | Docs (`docs/PLUGINS.md`, README feature list, CHANGELOG), sdk tag, full test run, work-unit commits | Commit: `9fc965b`

## Log

- **L5** — T1 cerrada en `8953001`. Nota de slice: el contador reporta 1.079 líneas porque `sdk/conduitv1/*.pb.go` es generado (772 líneas de diffs mecánicos de descriptores); el diff que un humano revisa es de ~137 líneas (`.proto`, `pluginsdk`, docs y test). Los mensajes nuevos se movieron al final del `.proto` para que la regeneración no reordene los índices internos de los mensajes existentes. Verificado: `make proto` exit 0, `cd sdk && go build ./... && go test ./...` OK, `cd core && go build ./...` OK.

- **L1** — Pedido original del usuario: "quisiera que trabajemos en la informacion de los contactos en los chats, en los grupos y tambien en la lista de contactos, necesitamos que funcionen como en whatsapp web y telegram web, en los grupos con toda la informacion del grupo, mas si soy admin del grupo poder agregar contactos al grupo etc... un funcionanmiento completo de la informacion de contactos y grupos, tambien poder iniciar un chat desde la informacion todo como en whatsapp web y telegram web."
- **L2** — Decisión de alcance (respuesta del usuario a la pregunta de corte): primera entrega de **solo lectura** — paneles de info de contacto y de grupo con miembros y roles, e iniciar chat desde la info; las acciones de admin (agregar/quitar/promover/salir) quedan para una segunda entrega. Registrado como S3.
- **L3** — Decisión de proveedores (respuesta del usuario): **WhatsApp y Telegram juntos**, con contrato de plugin genérico desde el inicio en lugar de WhatsApp primero.
- **L4** — Evidencia de exploración que fija el punto de partida: no existe tabla de participantes ni modelo de roles (`core/pkg/storage/sqlite.go:79-115`); ningún RPC de grupo ni `GetConversation` (`sdk/proto/conduit.proto:8-101`); `#btn-chat-info` existe en `gui/src/index.html:120` sin handler; WhatsApp ya llama `GetGroupInfo` sólo para leer el nombre (`../conduit-plugin-whatsapp/plugin.go:388`); Telegram no pide info de grupo; `capabilities` es una lista de strings libres (`sdk/proto/conduit.proto:149`, `sdk/pluginsdk/manifest.go:16-50`).

- **L6** — T2 storage en `2b3649e`: el proyecto no usa foreign keys de SQLite, así que las rutas de borrado/consolidación de conversaciones mueven o borran participantes explícitamente (`DeleteConversation`, reconciliación de temas, limpieza LID, reparación de temas, consolidación de hilos 1:1). Test de migración sobre esquema legacy incluido.
- **L7** — T3 RPC en `109c5cc`. Decisión de diseño: un miembro del grupo **no** crea contacto. Sólo se resuelve contra contactos/canales ya existentes (`GetChannelByProviderAccountAndRemoteID`), y si no hay canal la acción de iniciar chat se deshabilita con motivo visible (S4). Esto evita llenar la lista de contactos con números que el usuario nunca guardó; crear contacto desde un miembro queda como candidato para la entrega 2 junto con las acciones de admin.
- **L8** — T4 WhatsApp en `686b4ab` y T5 Telegram en `cd0e183` (cada plugin en su repo, rama `feat/group-info`). WhatsApp usa la convención `remote_id` de `SyncContacts` (JID canónico) y resuelve participantes `@lid` por teléfono. Telegram pagina `channels.getParticipants` (200 por página, tope 2000) y excluye miembros que se fueron (`Banned`/`Left`); los grupos básicos se leen con `messages.getFullChat`.
- **L9** — Gate de publicación del SDK: los plugins dependían de `sdk v0.2.0`, que no tiene el contrato. Se creó el tag local `sdk/v0.3.0` en este repo y ambos `go.mod` subieron a `v0.3.0`. **El tag no está pusheado**: hasta que se publique, los repos de plugins sólo compilan dentro del workspace local (`go.work` en `ConduitOmniChat/..`). Pushear el tag es decisión del usuario.
- **L10** — T6 GUI en `c3b6571`: drawer lateral derecho, `#btn-chat-info` cableado, affordance de info por fila de contacto (el click en la fila sigue iniciando chat), panel de grupo con refresco al abrir, aviso no bloqueante si el refresco falla, aviso explícito sin capacidad `group_info`, e iniciar chat por cuenta/miembro con ids nunca vacíos. Suite GUI: 33/33 en verde (el fallo de `daemon-manager.test.js` era ambiental: falta `bin/conduitd`; con el binario compilado pasa).
- **L11** — Verificación final: `core go build + go test ./...` OK, `sdk go test ./...` OK, ambos plugins `go test ./...` OK, GUI 33/33 OK, `make proto` regenerado. Nota de slices: el contador suma ~3.3k líneas sobre todo por `sdk/conduitv1/*.pb.go` (generado) y el drawer con su test; las unidades humanas son T1 ~137, T2 ~570, T3 ~490, T6 ~700 más tests. Para publicar, conviene cadena de PRs: (1) sdk/proto, (2) storage+rpc, (3) GUI, (4) cada plugin en su repo.

- **L12** — Verificación independiente (`gentle-ai-verify`, plan `independentVerifier` por escalada de ítem 1) sobre `main..HEAD`: 7/7 claims evaluadas, 5 PASS y 1 FAIL accionable. **D1**: `MoveParticipants` usaba `UPDATE OR IGNORE`, así que un miembro ya presente en el destino se salteaba y quedaba apuntando a la conversación borrada (huérfanos en la purga de temas y en la fusión LID, en cada arranque). **D2**: un proveedor que repite un miembro abortaba el refresco completo y dejaba el panel viejo para siempre. Ambos corregidos en `853678b` con tests que fallan sobre el comportamiento anterior (RED observado: fila huérfana `telegram_topic_conv/u1` y `UNIQUE constraint failed`). D3 (member_count del plugin) se documenta en `docs/PLUGINS.md`: `member_count` debe ser la cantidad devuelta. D4 (tema reubicado) ahora mueve el snapshot a General.
- **L13** — Review nativo (RDD) **no ejecutado**: `gentle_review assess` marca `reviewDue: high_risk` y el plan exige verificador independiente (hecho), pero `START` falla tres veces con `native-operation-failed` / `provider-unavailable`. `lineage_created: false`, `mutation_performed: none`: no se consumió autoridad ni existe linaje. Reintentar la revisión nativa cuando el proveedor vuelva es decisión pendiente del usuario; la entrega no puede declararse revisada.
- **L14** — Review nativo **ejecutado por candidatos**. Causa real del bloqueo de L13: el candidato completo (`e98d457..HEAD`, 3575 líneas, 28 paths) excede el presupuesto de contexto del revisor (`lens_context_budget_exceeded`), no una caída del proveedor; el review base-diff siempre compara `base-ref` contra HEAD, así que hay que partir por commit base. Tres candidatos, todos `approved` con autoridad quemada:
  - **A** (`853678b`+`e556576`, base `9fc965b`): lineage `review-96ca4a4080ff7426`, lentes risk+reliability, escalada ítem 1, sin hallazgos.
  - **B** (`8953001..HEAD`, base `8953001`, 2512 líneas): lineage `review-58866c5fd2a94c81`, aprobado tras **una corrección acotada**. Hallazgo CRITICAL determinista `R3-stale-conversation-after-refresh`: `GetConversationDetails` armaba `resp.Conversation` antes del refresco, así que el título/avatar nuevos que `UpdateGroupMetadata` escribía nunca llegaban al panel. Corregido en `c5ac02b` con test (RED observado: `el título de la respuesta quedó viejo: "Nombre viejo"`); plan declarado 40 líneas de diff, ejecutadas 35. Advisory no bloqueante `R3-self-role-unknown-suppresses-fallback`: un `self_role` vacío o desconocido del plugin deja `resp.SelfRole` en `unknown` y anula el fallback al participante propio.
  - **C** (`8953001` solo, worktree temporal desacoplado en `/tmp` porque el rango siempre termina en HEAD): lineage `review-109c4cd486013a35`, lentes readability+reliability, tier medium, sin correcciones. Advisory no bloqueante `R3-001`: ningún test afirma el registro de los métodos nuevos en `*_ServiceDesc` ni el round-trip de los mensajes nuevos del contrato.

  Los dos advisory quedan como trabajo posterior, no bloquean esta entrega. Push, tag `sdk/v0.3.0`, PR y merge siguen siendo decisión del usuario.
