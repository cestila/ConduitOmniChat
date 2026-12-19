# OmniChat — Fase 1: Encuestas Completas (Polls 2.0) End-to-End

Branch: `feat/encuestas-2` en `ConduitOmniChat`, `conduit-plugin-whatsapp` y `conduit-plugin-telegram` (desde `main`).
Test runners: `cd sdk && go test ./...`, `cd core && go test ./...`, `cd gui && npm test`, cada plugin `go test ./...`.

## Specs

**S1 — Dependencias: bump de `sdk` v0.5.0 con `SendPoll`, `ClosePoll`, `GetPollVoters` y campos extendidos**
> "**Dependencias:** bump de `sdk` (`v0.5.0`) con `SendPoll`, `ClosePoll`, `GetPollVoters` y campos extendidos de `ProtoPoll`/`ProtoPollOption`."

**S2 — `sdk`: proto + constante `CapabilityPollCreate`, regen stubs Go/Rust**
> "`sdk`: proto + constantes `CapabilityPollCreate`, regen stubs Go/Rust."

**S3 — `core`: tablas normalizadas `polls`, `poll_options`, `poll_votes` (fin del clobbering `B5`); RPCs `SendPoll`, `ClosePoll`, `GetPollVoters`**
> "`core`: tablas normalizadas `polls`, `poll_options`, `poll_votes` (fin del clobbering `B5`); RPCs `SendPoll`, `ClosePoll`, `GetPollVoters`."

**S4 — `conduit-plugin-whatsapp`: tabla persistente `conduit_wa_polls`, `BuildPollCreation`, fix `IsFromMe` en `BuildPollVote`, `message.poll_update` local y votantes**
> "`conduit-plugin-whatsapp`: tabla persistente `conduit_wa_polls` en SQLite de sesión (`B7`), `BuildPollCreation`, fix `IsFromMe` en `BuildPollVote`, emisión de `message.poll_update` local y población de votantes."

**S5 — `conduit-plugin-telegram`: `raw_id = ans.Option` bytes, caché persistente `PollID → Poll`, `u.Peer`/`u.TopMsgID`, `inputMediaPoll` + `messages.sendMedia`, `messages.editMessage` (cierre), `messages.getPollVotes`, campos quiz**
> "`conduit-plugin-telegram`: `raw_id = ans.Option` bytes, caché persistente `PollID → Poll` (`B8`), `u.Peer`/`u.TopMsgID`, `inputMediaPoll` + `messages.sendMedia`, `messages.editMessage` (cierre), `messages.getPollVotes`, campos quiz (`correct_option`, `explanation`, `close_at`)."

**S6 — `gui`: fix opción múltiple y bloqueo de cerradas (`B6`), modal Crear Encuesta/Quiz, modal Ver Votantes, botón Cerrar Encuesta, retractar y temporizador**
> "`gui`: fix opción múltiple y bloqueo de encuestas cerradas (`B6`), modal **Crear Encuesta/Quiz**, modal **Ver Votantes**, botón **Cerrar Encuesta**, soporte de retractar voto y temporizador."

**S7 — Verificación de la fase**
> "**Verificación:** tests unitarios de migración SQLite + rondas reales de crear/votar múltiple/retractar/ver votantes/cerrar en WA y TG + tests DOM `gui/test/polls.test.js`."

## Tasks

- [ ] **T1** (S1, S2) | Route: inline | SDK: proto con `SendPoll`/`ClosePoll`/`GetPollVoters` (Conduit + Plugin), campos extendidos de `ProtoPoll`/`ProtoPollOption`, `CapabilityPollCreate`; `make proto`; tests del SDK
- [x] **T2** (S3) | Route: inline | Core: tablas `polls`/`poll_options`/`poll_votes` + migración legacy desde metadata; `SendPoll`/`ClosePoll`/`GetPollVoters`; `SendVote` sobre tablas (múltiple con toggle, cierre bloqueado); metadata ya no guarda ni pisa la encuesta (B5); tests de storage y RPC | Commit: `27aa83b`
- [ ] **T3** (S4) | Route: pendiente | Plugin WhatsApp: `conduit_wa_polls` persistente, `BuildPollCreation`, `IsFromMe` en `BuildPollVote`, `message.poll_update` local, votantes
- [ ] **T4** (S5) | Route: pendiente | Plugin Telegram: `raw_id = ans.Option` bytes, caché persistente `PollID → Poll`, `u.Peer`/`u.TopMsgID`, `inputMediaPoll` + `messages.sendMedia`, `messages.editMessage` (cierre), `messages.getPollVotes`, quiz
- [ ] **T5** (S6) | Route: pendiente | GUI: B6 (múltiple + cerradas), modal Crear Encuesta/Quiz, modal Ver Votantes, botón Cerrar Encuesta, retractar voto, temporizador
- [ ] **T6** (S7) | Route: pendiente | Verificación: tests de migración SQLite, `gui/test/polls.test.js`, suite completa, review nativo y slices de commit

## Log

- **L1** — Pedido original del usuario: "Ok ahora has el merge de los pr y continuamos" tras mergear la Fase 0; continuación natural del roadmap: `docs/FEATURE_AUDIT_AND_ROADMAP.md` §6 Fase 1.
- **L2** — Punto de partida verificado: PRs #34 y #35 (ConduitOmniChat), #13 (Telegram) y #11 (WhatsApp) mergeados a `main`; ramas locales `feat/encuestas-2` creadas desde `main` en los tres repos.
