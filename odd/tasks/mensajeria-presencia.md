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
- [ ] **T4** (S2, S5) | Route: pendiente | Plugins: `account_id` en requests/eventos y sesión WhatsApp por cuenta (`session-<accountID>.db`); reacciones con `from_me`/`participant_id`; ForwardMessage, SendChatAction, SaveDraft/ClearDraft, typing/presence en WA y TG
- [ ] **T5** (S2, S3, S5) | Route: pendiente | Telegram: recibos salientes (`UpdateReadHistoryOutbox`/`ChannelOutbox`), pins en vivo (`UpdatePinnedMessages`/`ChannelMessages`), `AvatarUrl`, `CustomEmoji`
- [ ] **T6** (S4, S5, S6) | Route: pendiente | GUI: reenvío nativo con etiqueta Reenviado, picker de reacciones completo + popover de reactores, borrado Para mí/Para todos, Copiar y selección múltiple, borradores y typing
- [ ] **T7** (S9) | Route: pendiente | Verificación completa, RDD y slices de commit

## Log

- **L1** — Pedido original: "Continuemos" tras mergear la Fase 1 (encuestas); siguiente fase del roadmap: `docs/FEATURE_AUDIT_AND_ROADMAP.md` §6 Fase 2.
- **L2** — Core T2/T3: `pkg/storage/drafts.go`, `pkg/rpc/phase2.go`, `pkg/rpc/phase2_test.go`, eventos en `pkg/eventbus/bus.go` y `cmd/conduitd/main.go`, `DeleteMessage` con `for_everyone`.
