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
- [ ] **T2** (S2) | Route: delegated | Storage: `conversation_participants` table + `conversations.description` migration + CRUD | Commit: —
- [ ] **T3** (S1, S2, S4, S5) | Route: delegated | Core RPC + wiring: refresh via plugin, upsert participants, resolve participant→contact channels for start-chat | Commit: —
- [ ] **T4** (S2, S5) | Route: delegated | WhatsApp plugin: `GetGroupInfo` (title, topic, participants + admin flags) + manifest capability | Commit: —
- [ ] **T5** (S2, S5) | Route: delegated | Telegram plugin: `GetGroupInfo` (full channel, participants, admin rights) + manifest capability | Commit: —
- [ ] **T6** (S1, S2, S4) | Route: delegated | GUI: info drawer (contact + group), header wiring, contact-list entry, start chat from info, capability gating | Commit: —
- [ ] **T7** (S1-S5) | Route: inline | Docs (`docs/PLUGINS.md`, README feature list, CHANGELOG), full test run, work-unit commits | Commit: —

## Log

- **L5** — T1 cerrada en `8953001`. Nota de slice: el contador reporta 1.079 líneas porque `sdk/conduitv1/*.pb.go` es generado (772 líneas de diffs mecánicos de descriptores); el diff que un humano revisa es de ~137 líneas (`.proto`, `pluginsdk`, docs y test). Los mensajes nuevos se movieron al final del `.proto` para que la regeneración no reordene los índices internos de los mensajes existentes. Verificado: `make proto` exit 0, `cd sdk && go build ./... && go test ./...` OK, `cd core && go build ./...` OK.

- **L1** — Pedido original del usuario: "quisiera que trabajemos en la informacion de los contactos en los chats, en los grupos y tambien en la lista de contactos, necesitamos que funcionen como en whatsapp web y telegram web, en los grupos con toda la informacion del grupo, mas si soy admin del grupo poder agregar contactos al grupo etc... un funcionanmiento completo de la informacion de contactos y grupos, tambien poder iniciar un chat desde la informacion todo como en whatsapp web y telegram web."
- **L2** — Decisión de alcance (respuesta del usuario a la pregunta de corte): primera entrega de **solo lectura** — paneles de info de contacto y de grupo con miembros y roles, e iniciar chat desde la info; las acciones de admin (agregar/quitar/promover/salir) quedan para una segunda entrega. Registrado como S3.
- **L3** — Decisión de proveedores (respuesta del usuario): **WhatsApp y Telegram juntos**, con contrato de plugin genérico desde el inicio en lugar de WhatsApp primero.
- **L4** — Evidencia de exploración que fija el punto de partida: no existe tabla de participantes ni modelo de roles (`core/pkg/storage/sqlite.go:79-115`); ningún RPC de grupo ni `GetConversation` (`sdk/proto/conduit.proto:8-101`); `#btn-chat-info` existe en `gui/src/index.html:120` sin handler; WhatsApp ya llama `GetGroupInfo` sólo para leer el nombre (`../conduit-plugin-whatsapp/plugin.go:388`); Telegram no pide info de grupo; `capabilities` es una lista de strings libres (`sdk/proto/conduit.proto:149`, `sdk/pluginsdk/manifest.go:16-50`).
