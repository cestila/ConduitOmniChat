# Fase 6 — Ecosistema Extendido

Estado: en progreso. Alcance tomado de `docs/FEATURE_AUDIT_AND_ROADMAP.md` §6 Fase 6.

## Specs

- **S1 (WA Newsletters y Comunidades):** "WhatsApp Newsletters/Channels (`@newsletter`) y jerarquía de Comunidades."
- **S2 (WA Group Events y RSVP):** "WhatsApp Group Events y RSVPs (`EventMessage`)."
- **S3 (Llamadas):** "Registro de llamadas entrantes/perdidas (`*events.Call*` WA, `MessageActionPhoneCall` TG)."
- **S4 (Estados/Historias):** "Estados / Historias (`Status` WA experimental, `stories.*` TG) en vista separada."
- **S5 (Mini Apps):** "Evaluación de Telegram Mini Apps (`WebView`) dentro de Tauri con aislamiento `subframe-media-guard`."
- **S6 (Verificación y publicación):** tests Go/JS/Rust, commits, PR y merge en los tres repos sin crear tags nuevos (plugins pinneados por pseudo-version del SDK mergeado).

## Tasks

- [x] **T1** (S1) | Route: inline | SDK/Core/WA/GUI: conversaciones de canal `@newsletter`, jerarquía de comunidad (parent), envío y render en vista de canal.
- [x] **T2** (S2) | Route: inline | SDK/Core/WA/GUI: eventos de grupo entrantes (`EventMessage` con nombre/hora/ubicación) y RSVP saliente.
- [x] **T3** (S3) | Route: inline | SDK/Core/WA/TG/GUI: registro de llamadas como mensajes `content_type=call` con resumen y estado.
- [x] **T4** (S4) | Route: inline | SDK/Core/TG/WA/GUI: vista separada de Estados/Historias (solo lectura) con `ListStories` y estados persistidos.
- [x] **T5** (S5) | Route: inline | GUI/Tauri: apertura aislada de Mini Apps en iframe sandbox con `subframe-media-guard`, validación de URL y documento de evaluación.
- [~] **T6** (S6) | Route: inline | Verificación completa y publicación (PR/merge sin tags).

## Log

L1 (2026-12-20, usuario): "arranquemos"
L2 (2026-12-20, agente): Fase 6 arrancada según `docs/FEATURE_AUDIT_AND_ROADMAP.md` §6 Fase 6; sin tags nuevos.
L3 (2026-12-20, agente): Límite conocido: publicación/publicación de historias y envío de eventos WA no se cubren si la librería no lo expone; se implementa lectura/registro/RSVP y se documenta.

## Evaluación Mini Apps (T5)

- `openMiniApp(url)` en `gui/src/js/phase6.js` valida: solo HTTPS, sin credenciales, rechaza `javascript:`/`data:`/`file:` e URLs inválidas.
- Se abre en un `<iframe sandbox="allow-scripts allow-forms" allow="" referrerpolicy="no-referrer">`: origen opaco (sin `allow-same-origin`), sin popups ni navegación del top, sin permisos de cámara/micrófono; `subframe-media-guard` sigue cubriendo iframes de embeds.
- Cierre con botón o Escape. No se abren WebViews nativas adicionales en Tauri en esta evaluación.
- Límites: WhatsApp no expone cifrado saliente de `EncEventResponseMessage` para RSVP (se informa error y el evento queda en modo lectura); WhatsApp Status se captura de `status@broadcast` en memoria y se persiste vía `status.update`; Telegram Stories se consulta con `stories.getAllStories` en solo lectura; no hay publicación de historias.
