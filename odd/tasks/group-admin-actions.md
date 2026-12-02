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

- [ ] **T1** (S6) | Route: delegado (worker) | Contrato protobuf + `pluginsdk`: `GroupAdmin`, `SearchDirectory`, capabilities `group_admin`/`contact_directory`, RPCs de `ConduitService`, `make proto`, tests del SDK | Commit: —
- [ ] **T2** (S4) | Route: inline | Storage: columna `conversations.left_at` + migración, `MarkConversationLeft`, `ClearParticipants`, tests sobre esquema legacy | Commit: —
- [ ] **T3** (S1, S5, S6) | Route: delegado (worker) | Core RPC: gate por rol propio + capability, llamada al plugin, refresco del snapshot, bloqueo de envío en grupo abandonado, tests | Commit: —
- [ ] **T4** (S1, S2) | Route: delegado (worker) | Plugin WhatsApp: `GroupAdmin` (add/remove/promote/demote/leave) y `SearchDirectory` sobre el store local de whatsmeow | Commit: —
- [ ] **T5** (S1, S2) | Route: delegado (worker) | Plugin Telegram: `GroupAdmin` (`inviteToChannel`/`kick`/`editAdmin`/`leaveChannel`) y `SearchDirectory` (`contacts.search`) | Commit: —
- [ ] **T6** (S1-S4) | Route: delegado (worker) | GUI: acciones en el panel de grupo gateadas por rol y capability, selector de agregar miembro con las dos fuentes, confirmaciones destructivas, marca de salida en la lista y bloqueo de envío | Commit: —
- [ ] **T7** (S1-S6) | Route: inline | Docs (`docs/PLUGINS.md`, `README.md`), CHANGELOG, suite completa, slices de commit | Commit: —

## Log

- **L1** — Pedido original del usuario: "mas si soy admin del grupo poder agregar contactos al grupo etc... un funcionanmiento completo de la informacion de contactos y grupos". En la entrega 1 quedó registrado como S3 sin contrato ("Acciones de admin de grupo (segunda entrega, no incluida acá)").
- **L2** — Arranque de la entrega 2: "Ok vamos con el PR y milestone 2". Los PR #23 (core), #7 (whatsapp) y #9 (telegram) quedaron abiertos antes de empezar; esta rama se apila sobre `feat/contact-group-info-parity` porque reusa `conversation_participants`, `GetConversationDetails` y la capability `group_info`.
- **L3** — Decisión de origen de candidatos para agregar al grupo: "Contactos guardados + directorio del proveedor". Implica que el directorio es opcional por plugin (capability `contact_directory`) y que su ausencia o fallo no anula la acción.
- **L4** — Decisión de confirmaciones: "Confirmar sólo lo destructivo" — quitar miembro y salir del grupo confirman; agregar, promover y degradar no.
- **L5** — Decisión sobre salir del grupo: "Queda la conversación, marcada como salida" — historial conservado, envío bloqueado, snapshot de participantes vacío.
- **L6** — Estado de partida verificado en el contrato: `PluginService` no tiene mutaciones de grupo (sólo `GetGroupInfo`) y el único camino de contactos del proveedor es `SyncContacts` masivo (`sdk/proto/conduit.proto:95`), así que el directorio necesita un RPC propio con consulta y límite en lugar de reusar el sync completo.
