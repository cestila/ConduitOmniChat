# Fase 3 — Organización de Chats, Búsqueda Avanzada y Desktop Polish

Spec: `docs/FEATURE_AUDIT_AND_ROADMAP.md` §6 Fase 3 (P1/P2). Ramas `feat/organizacion-busqueda` en ConduitOmniChat y ambos plugins.

## Specs

- S1: `sdk` + `core`: `UpdateConversationState` (`archived`, `muted_until`, `pinned`, `unread_marked`, `disappearing_ttl`), `DeleteConversation`/`ClearConversation`, `ListFolders`/`UpdateFolder` (`DialogFilters` TG), búsqueda global filtrada.
- S2: Plugins: `AppState` WA (`Archive`, `Mute`, `Pin`, `MarkChatAsRead`, `Star`, `DeleteChat`, `ClearChat`, `DisappearingTimer`) y TG (`DialogFilters`, `NotifySettings`, `UpdateDialogPinned`, `MarkDialogUnread`, `deleteHistory`, `setHistoryTTL`).
- S3: `gui`: menú contextual de chat, filtros rápidos, carpetas TG, búsqueda **dentro del chat** (`Ctrl+F`), modularización inicial de `app.js` en `gui/src/js/`.
- S4: Tauri (`src-tauri`): System Tray (`minimize_to_tray`), `show_unread_badge`, `start_minimized`, `hardware_acceleration`, cableado de `language` (i18n) y `timezone`, atajos de teclado (`Ctrl+K`, `Ctrl+1..9`, `Alt+↑/↓`).
- S5: Verificación: pruebas de persistencia/sync bidireccional de archive/mute/pin/carpetas + tests de shortcuts y smoke test Tauri.

## Tasks

- [x] **T1** (S1) | Route: inline | SDK: proto `UpdateConversationState`, `DeleteConversation`, `ClearConversation`, `ListFolders`/`UpdateFolder`/`DeleteFolder`, `ProtoConversation.{archived,muted_until_unix,pinned,unread_marked,disappearing_ttl_seconds}`, filtros de `SearchMessagesRequest`, RPCs de plugin y capabilities `chat_management`/`folders`. Commit `b491d70`
- [x] **T2** (S1) | Route: inline | Core: columnas de estado en `conversations` (+`messages.is_starred`), tabla `folders`, RPCs `UpdateConversationState`/`DeleteConversation`/`ClearConversation`/`ListFolders`/`UpdateFolder`/`DeleteFolder`, sync con plugins, búsqueda global filtrada (`conversation_id`, `provider`, `sender`, `since`, `until`, `has_media`) y sanitizada. Tests en `pkg/storage/conversation_org_test.go` y `pkg/rpc/organizacion_test.go`
- [x] **T3** (S2) | Route: inline | WhatsApp: `AppState` vía `UpdateConversationState`/`DeleteConversation` (`conversation_state.go`: Archive, MuteAbs en ms, Pin, MarkChatAsRead, DeleteChat; TTL informado como no soportado). Commit WA `89ee55a`
- [x] **T4** (S2) | Route: inline | Telegram (`organization.go`): `FoldersEditPeerFolders` (archivar), `MessagesToggleDialogPin`, `AccountUpdateNotifySettings`, `MessagesMarkDialogUnread`, `MessagesDeleteHistory`, `MessagesSetHistoryTTL`, `MessagesGetDialogFilters`/`MessagesUpdateDialogFilter` con `filter_json`. Tests en `organization_test.go`
- [x] **T5** (S3) | Route: inline | GUI (`6a1aaa1` + módulo): menú contextual de chat (archivar/silenciar 8h/1sem/siempre/fijar/no leído/vaciar/eliminar), filtros rápidos (Todos/No leídos/Fijados/Archivados), barra de carpetas con `listFolders`/`filter_json`, búsqueda dentro del chat (`Ctrl+F` con contador y navegación), atajos `Ctrl+K`, `Ctrl+1..9`, `Alt+↑/↓`, extracción inicial a `gui/src/js/chat-organization.js` (helpers puros con fallback y carga previa en index.html/harness), canales Tauri nuevos y contrato actualizado (77/76, 73, 52 gRPC). Tests `phase3-organization.test.js`; `npm test` 46/46.
- [x] **T6** (S4) | Route: inline | Tauri (`tray.rs` + `main.rs` + `dispatcher.rs` + `Cargo.toml`): icono de bandeja con click para mostrar/enfocar, `minimize_to_tray` (cerrar oculta), `start_minimized` y `hardware_acceleration` persistidos en `shell-settings.json` y aplicados en el arranque, `show_unread_badge` + `setUnreadBadge` (tooltip/título), `language`/`timezone` aplicados en la GUI (`<html lang>`, `formatClockTime`), atajos de teclado en la GUI. Canales `applyShellSettings`/`setUnreadBadge` (contrato 77/76/73). Compilado y probado con `nix-shell gui/src-tauri/shell.nix --run 'cargo test --manifest-path gui/src-tauri/Cargo.toml'`: **137 passed, 0 failed**. Parity-smoke real con ventana Tauri y `conduitd` actual (aislado): **ok:true, failed:[]**. La bandeja degrada sin panic si Linux no tiene libappindicator (y `shell.nix` la aporta).
- [ ] **T7** (S5) | Route: inline | Verificación completa: `go test ./...` en sdk/core/plugins, `npm test` en gui, y publicación con PRs/merge (sin tag salvo pedido).

## Log

- L1 (usuario): «continuemos entonces» (tras merge de Fase 2: continuar con Fase 3 del roadmap).
