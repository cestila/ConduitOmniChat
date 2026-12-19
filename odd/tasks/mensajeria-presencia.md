# OmniChat — Fase 2: Paridad Esencial de Mensajería y Presencia

Branch: `feat/mensajeria-presencia` en `ConduitOmniChat` y (cuando corresponda) en `conduit-plugin-telegram` / `conduit-plugin-whatsapp` desde `main`.
Test runners: `cd sdk && go test ./...`, `cd core && go test ./...`, `cd gui && npm test`, cada plugin `go test ./...`.

## Specs

**S1 — Dependencias de contrato**
> "**Dependencias:** `sdk` con `ForwardMessage`, `SendChatAction`, `account_id` multi-cuenta (`B2`), `PluginReactionRequest.{from_me,participant_id}`, `DeleteMessageRequest.for_everyone`, `TypingEvent`/`PresenceEvent`."

**S2 — Multi-cuenta real (B2)**
> "Multi-cuenta real: propagar `account_id` en `PluginService`/`PluginEvent` y usar `session-<accountID>.db` en WhatsApp (`B2`)."

**S3 — Recibos salientes y pins en vivo en Telegram (B20)**
> "Recibos salientes y pins en vivo en Telegram (`UpdateReadHistoryOutbox`/`ChannelOutbox`, `UpdatePinnedMessages`/`ChannelMessages`, `AvatarUrl`, `B20`)."

**S4 — Reenvío nativo**
> "Reenvío nativo (`ForwardMessage`) con etiqueta `Reenviado` y soporte de reenvío para encuestas/ubicaciones/contactos."

**S5 — Reacciones completas**
> "Reacciones completas (picker de todos los emojis, popover de reactores, `CustomEmoji` TG, `from_me`/`participant_id` WA)."

**S6 — Borrado para mí / para todos + copiar y selección múltiple**
> "Borrado `\"Para mí\"` / `\"Para todos\"` + admin revoke en grupos WA; botón Copiar y selección múltiple (bulk)."

**S7 — Presencia y typing**
> "Presencia y typing (`SendChatPresence`/`MessagesSetTyping`, online/última vez)."

**S8 — Borradores**
> "Borradores locales en SQLite + `messages.saveDraft` en Telegram."

**S9 — Verificación**
> "**Verificación:** pruebas multi-cuenta simultáneas, verificación E2E de ticks salientes en TG, typing bidireccional y reenvío nativo en ambos canales."

## Tasks

- [x] **T1** (S1) | Route: inline | SDK: proto con `ForwardMessage`, `SendChatAction`, `SaveDraft`/`ClearDraft`/`ListDrafts`, `TypingEvent`/`PresenceEvent`, `account_id` en `PluginEvent` y requests de PluginService, `PluginReactionRequest.{from_me,participant_id}`, `DeleteMessageRequest.{for_everyone,participant_id}`, `PluginDeleteMessageRequest`, `PluginPinMessageRequest.duration_seconds`; capacidades `forward`/`typing`/`presence`/`drafts`; `make proto`; tests | Commit: `f71da3a`
- [x] **T2** (S8, S7) | Route: inline | Core: tabla `drafts` (`EnsureDraftTable`), RPCs `SaveDraft`/`ClearDraft`/`ListDrafts` con sincronización best-effort al plugin; `SendChatAction`; eventos de plugin `chat.typing`/`user.presence` publicados al bus y `StreamEvents` (`TypingEvent`/`PresenceEvent`) | Commit: ver L2
- [x] **T3** (S6, S4) | Route: inline | Core: `DeleteMessage` distingue Para mí (sólo local) vs Para todos (revoca y manda remitente); `ForwardMessage` con reenvío nativo por plugin y fallback local de contenido; tests RPC | Commit: ver L2
- [~] **T4** (S2, S5) | Route: inline | Plugins: WhatsApp con sesión por cuenta (`session-<cuenta>.db`), `account_id` en eventos por `StreamIncomingEvents`, reacción con `from_me`/`participant_id`, revoke con autor, `SendChatAction` (ChatPresence), typing/presence entrantes, `ForwardMessage` informa no soportado (fallback del core); Telegram con `ForwardMessage` nativo (`messages.forwardMessages`), `SendChatAction` (`messages.setTyping`), `SaveDraft`/`ClearDraft` (`messages.saveDraft`), typing/presence, `account_id` en eventos. Commits: WA `96539d3`, TG `986b19e` (rama `feat/mensajeria-presencia`)
- [~] **T5** (S2, S3, S5) | Route: inline | Telegram: recibos salientes con `UpdateReadHistoryOutbox`/`ChannelOutbox` → `messages.read_outbox` → `MarkOutgoingReadUpTo` en core; pins en vivo `UpdatePinnedMessages`/`PinnedChannelMessages`; typing y presencia. Pendiente: `AvatarUrl` de contactos/canales TG y `CustomEmoji` en reacciones. Commit core `9318363` + TG `986b19e`
- [~] **T6** (S4, S5, S6) | Route: inline | GUI: borrado Para mí/Para todos (`handleDeleteMessage(id, forEveryone)`), reenvío nativo con fallback local, typing saliente (`sendChatAction`) e indicador entrante en el subtítulo, borradores (autosave + restaurar + limpiar), canales nuevos en shim/dispatcher/grpc y mocks del harness. Pendiente: picker de reacciones completo + popover de reactores, Copiar y selección múltiple (bulk), etiqueta `Reenviado` (requiere campo `is_forwarded` en ProtoMessage). Commit: ver git log
- [ ] **T7** (S9) | Route: pendiente | Verificación: pendiente `cargo check` (sin toolchain Rust en el entorno) y pruebas E2E con servidores reales (multi-cuenta, ticks TG, typing bidireccional, reenvío)

## Log

- **L1** — Pedido original: "Continuemos" tras mergear la Fase 1 (encuestas); siguiente fase del roadmap: `docs/FEATURE_AUDIT_AND_ROADMAP.md` §6 Fase 2.
- **L2** — Core T2/T3: `pkg/storage/drafts.go`, `pkg/rpc/phase2.go`, `pkg/rpc/phase2_test.go`, eventos en `pkg/eventbus/bus.go` y `cmd/conduitd/main.go`, `DeleteMessage` con `for_everyone`.
