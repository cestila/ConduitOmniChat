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
- [x] **T3** (S4) | Route: inline | Plugin WhatsApp: tabla `conduit_wa_polls` en la base de sesión (persistente entre reinicios), `SendPoll` con `BuildPollCreation`, `BuildPollVote` con `isOwnJID`, emisión local de `message.poll_update` al votar, `GetPollVoters` desde la caché persistente, `ClosePoll` informa que WhatsApp no lo soporta; capability `poll_create`; tests | Commit: `e25534c` (repo WhatsApp)
- [x] **T4** (S5) | Route: inline | Plugin Telegram: `RawId = ans.Option` bytes y votos por bytes crudos, caché `PollID → Poll` persistida en `polls-<cuenta>.json` (restaurada al conectar, cubre `u.Poll` omitido), `handlePollUpdate` aplica resultados por bytes y usa `u.Peer` para el chat, `SendPoll` con `inputMediaPoll` + `messages.sendMedia`, `ClosePoll` con `messages.editMessage`, `GetPollVoters` con `messages.getPollVotes`, quiz en creación; capability `poll_create`; tests | Commit: `3a100d3` (repo Telegram)
- [x] **T5** (S6) | Route: inline | GUI: B6 (encuestas cerradas no votan; múltiple marcada; resultados ocultos), modal Crear Encuesta/Quiz (pregunta, opciones, múltiple, anónima, quiz+correcta+explicación, temporizador, retractar), modal Ver Votantes, botón Cerrar Encuesta, temporizador visible; canales `sendPoll`/`closePoll`/`getPollVoters` en shim/channels.json, dispatcher.rs y grpc.rs; tests `polls.test.js` | Commit: `1521754`
- [x] **T6** (S7) | Route: inline | Verificación automática: `go test ./...` verde en sdk, core y ambos plugins; `gui/test/polls.test.js` con 20 checks nuevos y `npm test` 44/44; `assess` de RDD en los 3 repos: medium, `reviewDue:false`. Pendiente lo que requiere entorno real: `cargo check/test` (toolchain ausente) y rondas reales WA/TG (dispositivos/cuentas)

## Log

- **L1** — Pedido original del usuario: "Ok ahora has el merge de los pr y continuamos" tras mergear la Fase 0; continuación natural del roadmap: `docs/FEATURE_AUDIT_AND_ROADMAP.md` §6 Fase 1.
- **L2** — Punto de partida verificado: PRs #34 y #35 (ConduitOmniChat), #13 (Telegram) y #11 (WhatsApp) mergeados a `main`; ramas locales `feat/encuestas-2` creadas desde `main` en los tres repos.

- **L3** — T1–T5 ejecutados: sdk `5c3e789`, core `27aa83b`, WhatsApp `e25534c`, Telegram `3a100d3`, GUI `1521754`. El port Rust de los 3 canales nuevos (dispatcher.rs/grpc.rs) no se pudo compilar en este entorno (`cargo`/`rustc` no están en PATH); los tests de contrato de la GUI (que leen el código Rust) pasan, pero queda pendiente `cargo check`/`cargo test` en un entorno con el toolchain (Nix).
- **L4** — Los tests de contrato de la GUI tenían conteos pineados (61 métodos / 60 canales / 38 RPC gRPC / 57 canales de método): se actualizaron a 64/63/41/60 tras agregar `sendPoll`, `closePoll` y `getPollVoters`.
- **L5** — Verificación al cierre: `go test ./...` verde en sdk, core, Telegram y WhatsApp; `cd gui && npm test` 44/44 suites; `assess` (RDD encendido) de los tres candidatos contra `main`: risk medium, `reviewDue:false` (under_budget), sin review nativo requerido. Brechas conocidas: (a) el port Rust de `sendPoll`/`closePoll`/`getPollVoters` no se compiló (sin `cargo`/`rustc` en el entorno); (b) no hubo rondas reales contra WhatsApp/Telegram (requieren cuentas y dispositivos); (c) WhatsApp no permite cerrar encuestas (ClosePoll responde error claro); (d) esta versión de gotd no expone `correct_answers`/`solution` al parsear encuestas entrantes, sólo al crearlas.
