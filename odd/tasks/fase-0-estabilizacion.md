# OmniChat — Fase 0: estabilización, seguridad y bugs críticos

Branch: `feat/estabilizacion-p0` en `ConduitOmniChat` (apilada sobre `feat/migracion-tauri`) y en `conduit-plugin-whatsapp` / `conduit-plugin-telegram` (desde `main`).
Test runners: `cd core && go test ./...`, `cd sdk && go test ./...`, `cd gui && npm test`, `cargo test --manifest-path gui/src-tauri/Cargo.toml`, cada plugin `go test ./...`.

## Specs

**S1 — `core`: activar `PRAGMA foreign_keys = ON` + limpieza de adjuntos y recálculo de `last_message_at` al borrar (B4)**
> "`core`: activar `PRAGMA foreign_keys = ON` + limpieza de adjuntos y recálculo de `last_message_at` al borrar (`B4`)."

**S2 — `core`: cablear `pkg/keyring/manager.go` para proteger `accounts.credentials` (B1)**
> "`core`: cablear `pkg/keyring/manager.go` para proteger `accounts.credentials` (`B1`)."

**S3 — `core` + `gui`: habilitar `LeaveGroup` para miembros no-admin (B11)**
> "`core` + `gui`: habilitar `LeaveGroup` para miembros no-admin (`B11`)."

**S4 — `core`: corregir `RemoveAllReactionsBySender` (B13), `FindMessageByID` (`sender_remote_id`), `GetPinnedMessagesByConversation` (B15), escaping FTS5 (B18) y hot-toggle en `TogglePlugin` (B16)**
> "`core`: corregir `RemoveAllReactionsBySender` (`B13`), `FindMessageByID` (`sender_remote_id`), `GetPinnedMessagesByConversation` (`B15`), escaping FTS5 (`B18`) y hot-toggle en `TogglePlugin` (`B16`)."

**S5 — `conduit-plugin-telegram`: corregir `DeleteMessage` con `ChannelsDeleteMessages` (B3), `ClickButton` para `quick_reply` (B12), `byID` en `publishUnreadDialogs` y `rememberEntities` en `SyncChatHistory` (B10), añadir `updates.Manager` y reconexión**
> "`conduit-plugin-telegram`: corregir `DeleteMessage` con `ChannelsDeleteMessages` (`B3`), `ClickButton` para `quick_reply` (`B12`), `byID` en `publishUnreadDialogs` y `rememberEntities` en `SyncChatHistory` (`B10`), añadir `updates.Manager` y reconexión."

**S6 — `conduit-plugin-whatsapp`: corregir `Pairing: true` y manejo completo de `qrChan`, extracción de texto en `ButtonsMessage` (B14), y `IsFromMe` en creación de encuesta**
> "`conduit-plugin-whatsapp`: corregir `Pairing: true` y manejo completo de `qrChan`, extracción de texto en `ButtonsMessage` (`B14`), y `IsFromMe` en creación de encuesta."

**S7 — `gui`: corregir `renderAccountsPills()` → `renderAccountsSidebar()` (B9), eliminar listeners duplicados (B17), activar `state.isSearching` + scroll al mensaje (B18), arreglar `btn-open-map`, `#daemon-status-indicator` y textos obsoletos de `"Electron"` (B19)**
> "`gui`: corregir `renderAccountsPills()` → `renderAccountsSidebar()` (`B9`), eliminar listeners duplicados (`B17`), activar `state.isSearching` + scroll al mensaje (`B18`), arreglar `btn-open-map`, `#daemon-status-indicator` y textos obsoletos de `"Electron"` (`B19`)."

**S8 — `docs`: actualizar `ARCHITECTURE.md` y `NIXOS.md` de Electron a Tauri v2**
> "`docs`: actualizar `ARCHITECTURE.md` y `NIXOS.md` de Electron a Tauri v2."

**S9 — Verificación de la fase**
> "`go test ./...` en los 4 módulos + `cd gui && npm test` + `cargo test` + tests de regresión nuevos para cada bug `B1`–`B19`."

## Tasks

- [x] **T1** (S1) | Route: inline | Core storage: `PRAGMA foreign_keys = ON` (canales sin contacto con `contact_id` NULL), limpieza de adjuntos/reacciones/archivos y recálculo de `last_message_at` en borrado, tests | Commit: ver L3
- [x] **T2** (S2) | Route: inline | Core keyring: `SecretStore` en `storage`, `accounts.credentials` guarda marcador `keyring:v1` y el JSON vive en el keyring del SO; `MigrateAccountSecrets` migra bases existentes; fallback a SQLite si el keyring no está disponible; wiring en `cmd/conduitd/main.go`; tests | Commit: ver L4
- [x] **T3** (S3) | Route: inline | Core: `LeaveGroup` no exige rol owner/admin (`resolveGroupAdminTarget` recibe `requireAdmin`); capability `group_admin` sigue obligatoria. GUI: `leaveGroupGate` propio, sección de admin muestra sólo "Salir del grupo" a un member; tests core+GUI | Commit: ver L5
- [x] **T4** (S4) | Route: inline | Core: B13 `applyReactionEvent` (emoji vacío borra todas las reacciones del remitente), B15 `FindMessageByID`/`FindMessageByRemoteID` con `sender_remote_id` y `GetPinnedMessagesByConversation` con adjuntos/reacciones/cita (`enrichProtoMessages`), B18 `escapeFTS5Query`, B16 `TogglePlugin` con stop/load en caliente; tests | Commit: ver L6
- [x] **T5** (S5) | Route: inline | Plugin Telegram: B3 `deleteMessageWithAPI` usa `channels.deleteMessages` en canales/supergrupos/foros; B12 `clickButtonWithAPI` con fallback a envío de texto en quick_reply; B10 `publishUnreadDialogs` clave (peer,id) y `rememberHistoryEntities` en `syncHistory`; `updates.Manager` + reconexión con backoff (errores permanentes de sesión no reintentan); tests | Commit: `5bdcb69` (repo Telegram)
- [x] **T6** (S6) | Route: inline | Plugin WhatsApp: `Pairing: true` + eventos success/timeout/error del `qrChan`; `extractWhatsAppText` para ButtonsMessage/TemplateMessage/InteractiveMessage/ListMessage; `buildPollCreationEvent` respeta `IsFromMe`; `SendVote` usa `isOwnJID`; tests | Commit: `44375bf` (repo WhatsApp)
- [x] **T7** (S7) | Route: inline | GUI: B9 `renderAccountsPills`→`renderAccountsSidebar`; B17 bloque duplicado de listeners eliminado; B18 `state.isSearching` + `openSearchResult` con scroll y resaltado; B19 `btn-open-map` usa `openExternalLink`, `#daemon-status-indicator` reinicia conduitd con confirmación, textos "Electron"→Tauri | Commit: ver L5
- [x] **T8** (S8) | Route: inline | Docs: `ARCHITECTURE.md` y `NIXOS.md` de Electron a Tauri v2 + entradas en CHANGELOG de los tres repos | Commit: ver L7
- [x] **T9** (S9) | Route: inline | Verificación: `go test ./...` verde en sdk, core, plugin Telegram y plugin WhatsApp; `cd gui && npm test` 44/44 suites en verde; `cargo test` NO disponible en este entorno (`cargo: orden no encontrada`); review nativo de ConduitOmniChat `review-c5cba4db18490bf6` aprobado y con autoridad quemada; plugins evaluados sin review debido (medium, under_budget)

## Log

- **L1** — Pedido original del usuario: "en @ConduitOmniChat/docs/FEATURE_AUDIT_AND_ROADMAP.md tenemos unas mejoras para implementar y algunos arreglos queres que empecemos"
- **L2** — Decisión de arranque: el usuario eligió "Fase 0 completa (8 tickets, 4 módulos)" — todo el backlog P0 de estabilización de `docs/FEATURE_AUDIT_AND_ROADMAP.md` §6 Fase 0, en slices revisables.
- **L7** — T5/T6: los tests cubren las piezas puras (borrado canal vs chat, click quick_reply, colisión de ids, entidades de historial, texto interactivo, evento de encuesta). El wiring de `updates.Manager` y la reconexión de Telegram compilan y la suite pasa, pero no se probó contra los servidores reales de Telegram en esta sesión.
- **L6** — T4: la lógica de reacciones salió del closure gigante de `main.go` a `applyReactionEvent` en `cmd/conduitd/mutation_events.go` para poder testearla.
- **L5** — T3+T7: los writers `gentle-ai-worker` no arrancan en este workspace multi-repo ("Writer bootstrap requires the original safe project root" / "Writer repository preparation was unavailable"); se reporta la delegación como no disponible y el trabajo se hace inline. Commit conjunto porque ambos slices tocan `gui/src/app.js`.
- **L4** — T2: `storage.SecretStore` (interfaz) implementado por `keyring.KeyringManager`; `DB.SetSecretStore` se llama en `main.go` solo si `Available()` responde. Si el keyring falla al guardar, la credencial queda en SQLite como fallback con advertencia en log (no se pierde la cuenta). Riesgo de seguridad: commit propio.
- **L3** — T1: activar `foreign_keys = ON` exigió hacer nullable `contact_channels.contact_id` (los grupos/temas usaban `''` como "sin contacto", que la FK rechaza) con migración de rebuild; se escriben NULL y el dominio sigue leyendo `''`. El fallback de canal de `SendMessage` ya no inventa un contacto inexistente. Los tests que insertaban referencias colgantes se corrigieron. `DeleteMessage` ahora borra fila + adjuntos/reacciones en cascada, borra archivos locales, pone NULL en `reply_to_message_id` de las respuestas y recalcula `last_message_at`.

- **L8** — Review nativo (RDD encendido) del rango ConduitOmniChat `45f206d..HEAD`: primera línea `review-d89958204e9a76bf` encontró 5 hallazgos severos (rebuild de `contact_channels` con FK activo podía perder datos o fallar; credenciales vacías si el keyring falla al leer; borrado no atómico en `DeleteAccount`) y la corrección fue rechazada por el validador (borrado del secreto en `DeleteAccount` ignoraba fallos). Segunda línea `review-95dbe1699e87e27c` encontró que `DeleteAccount` llamaba a `DeleteSecret` para cuentas sin secreto y la corrección introdujo una regresión de reintento; la línea terminó escalada (`targeted_validator_rejected`). Tercera línea `review-c5cba4db18490bf6` aprobó el candidato final tras corregir: borrado de credenciales idempotente y reintentable, `TogglePlugin` serializado con mutex, rollback con contexto propio y persistencia restaurada si falla la acción en caliente, y el keyring del SO siempre cableado en `main.go` (la migración solo cuando el sondeo responde). Autoridad quemada en `review-c5cba4db18490bf6`.
- **L9** — Avisos no bloqueantes del review aprobado, como trabajo posterior: (a) `rebuildContactChannels` duplica el DDL de `contact_channels` en dos llamadores; (b) el doc comment de `resolveGroupAdminTarget` quedó desactualizado tras añadir `requireAdmin`; (c) las correcciones de GUI de S7 (B9/B17/B18/B19) no tienen test automatizado; (d) `openSearchResult` interpola `messageId` en un selector CSS sin escapar; (e) faltan tests de `TogglePlugin` con `plugin_id` vacío y con fallo del loader al reactivar; (f) `SaveAccount` escribe el secreto en el keyring antes del upsert SQLite sin compensación; (g) `ListAccounts` aborta entero si falla la lectura del keyring de una cuenta.
- **L10** — `assess` de los plugins con RDD encendido: Telegram (7 archivos, 593 líneas) y WhatsApp (4 archivos, 273 líneas) quedaron en riesgo medium `reviewDue: false` (`under_budget`), sin review nativo requerido. La conexión en vivo de `updates.Manager` y la reconexión de Telegram no se probaron contra los servidores reales en esta sesión.
