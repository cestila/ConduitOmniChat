# Fase 5 — Grupos, Foros, Canales, Bots y Programación

Estado: en progreso. Alcance tomado de `docs/FEATURE_AUDIT_AND_ROADMAP.md` §6 Fase 5 y §5.1 (contratos propuestos).

## Specs

- **S1 (Grupos completos):** "Grupos completos: `CreateGroup`, `UpdateGroupInfo`, `ManageInviteLink`, permisos/ban/mute, eventos live (`GroupInfo`, `ChatParticipants`)."
- **S2 (Telegram Foros):** "Telegram Foros: CRUD de temas (`create`, `edit`, `close`, `reopen`, `pin`, `delete`) y comentarios de canal."
- **S3 (Bots y productividad):** "Bots y productividad: comandos `/`, autocompletado, bots inline (`@bot`), `ListMessage`/`InteractiveMessage` (WA), mensajes silenciosos y **mensajes programados** (`schedule_date` en TG + scheduler opcional en `conduitd`)."
- **S4 (Auth, perfil y bloqueo):** "Auth interactiva (`SubmitAuthStep` para `PHONE_CODE` y 2FA), edición de perfil propio y bloqueo de contactos (`BlockContact`)."
- **S5 (Verificación):** "Verificación: pruebas de creación/edición de grupo y tema de foro, link de invitación, bloqueo, envío programado y flujo de login por teléfono."
- **S6 (Publicación):** Los cambios se publican con PRs y merge a `main` de los tres repos, sin crear tags nuevos (los plugins fijan el SDK por pseudo-version del commit mergeado), según pedido del usuario.

## Tasks

- [x] **T1** (S1) | Route: inline | SDK + Core + Tauri + GUI + WA/TG: crear grupo, editar info, link de invitación (get/revoke/join), moderación (ban/unban/mute/unmute) y evento live de actualización de grupo.
- [x] **T2** (S2) | Route: inline | SDK + Core + Tauri + GUI + TG: CRUD de temas de foro (list/create/edit/close/reopen/pin/delete) y comentarios de publicación de canal (`GetPostComments`).
- [x] **T3** (S3) | Route: inline | SDK + Core + Tauri + GUI + plugins: autocompletado de comandos `/`, mensajes interactivos WA (`ListMessage`/`InteractiveMessage`) y teclado inline TG, mensajes silenciosos y programados con scheduler en `conduitd` (+ cancelar/listar).
- [x] **T4** (S4) | Route: inline | SDK + Core + Tauri + GUI + plugins: `SubmitAuthStep` (PHONE_CODE y 2FA) con eventos de paso requerido, `UpdateOwnProfile` y `BlockContact`.
- [~] **T5** (S5) | Route: inline | Tests Go/JS/Rust, `go vet`, verificación completa y publicación (PR/merge sin tags).

## Log

L1 (2026-12-20, usuario): "ok pasemos a la proxima fase"
L2 (2026-12-20, agente): Fase 5 arrancada según `docs/FEATURE_AUDIT_AND_ROADMAP.md` §6 Fase 5 y §5.1; sin tags nuevos.
