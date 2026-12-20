# Fase 4 — Formato Enriquecido y Multimedia Avanzada

Spec: `docs/FEATURE_AUDIT_AND_ROADMAP.md` §6 Fase 4 (P1/P2). Ramas `feat/formato-multimedia` en ConduitOmniChat y ambos plugins.

## Specs

- S1: `sdk` + `core`: `ProtoTextEntity`, metadatos ricos en `ProtoAttachment`, `album_id`, `view_once`, `spoiler`, rutina de limpieza de caché (`expires_at`).
- S2: Tauri: `HTTP Range` y streaming en `local_media.rs` (eliminar tope de 64 MiB).
- S3: Plugins + GUI: parser/renderizador Markdown + `Entities` TG (bold, italic, underline, strike, code, pre, blockquote expandible, spoiler, `@menciones`), barra de formato del compositor.
- S4: Álbumes (`MessagesSendMultiMedia` / `GroupedID` / `AlbumMessage` + grid en burbuja).
- S5: Notas de voz con forma de onda y duración real (`played` receipt), stickers (envío + `.tgs`/`.webm`), GIF picker + envío nativo, video notas circulares, View-Once/TTL y spoiler multimedia.
- S6: Ubicaciones salientes (estática/live) y tarjetas de contacto salientes + acciones en tarjetas recibidas.
- S7: Verificación: round-trip de formato/menciones/spoilers, álbum de 4 fotos, nota de voz con waveform real, reproducción de video >64 MiB con seek.

## Tasks

- [x] **T1** (S1) | Route: inline | SDK: `ProtoTextEntity` + `text_entities`/`album_id`/`view_once`/`has_spoiler`/`expires_at_unix` en `ProtoMessage` y `PluginEvent`; metadatos ricos en `ProtoAttachment`/`OutgoingAttachment` (dimensiones, duración, waveform, voz, animado, thumbnail, view-once, spoiler, expiración).
- [x] **T2** (S1) | Route: inline | Core: persistencia de entidades/álbum/view-once/spoiler/expiración en `messages` y `attachments`, mapeo dominio↔proto, álbum automático al enviar varios adjuntos, limpieza periódica de caché por `expires_at`.
- [x] **T3** (S2) | Route: inline | Tauri (`local_media.rs`): `parse_byte_range` (start-end, start-, -suffix, clamp, 416), respuestas `206 Partial Content` con `Accept-Ranges`/`Content-Range` y lectura sólo del rango pedido; política por defecto sin cota (`max_bytes=0`) para servir archivos >64 MiB; `grpc.rs` mapea la metadata rica de `OutgoingAttachment`. Tests `range_requests_return_partial_content_and_416`, `default_policy_serves_files_larger_than_64_mib_by_range`, `default_policy_serves_full_files_above_64_mib` (23 local_media ok).
- [x] **T4** (S3) | Route: inline | GUI: módulo `gui/src/js/rich-text.js` (entidades con offsets UTF-16 y anidamiento, `text_link`/`url`, menciones, spoiler clickeable, `<details>` para citas, `pre`/`code`, Markdown seguro con linkificado y escape de HTML), `renderMessageBodyHTML` en render/edición de mensajes, barra de formato del compositor (`applyComposerFormat` bold/italic/underline/strike/code/pre/quote/spoiler) y estilos. Tests `rich-text.test.js`; `npm test` 47/47.
- [x] **T5** (S3, S4) | Route: inline | Telegram (`entities.go`, `media.go`, `sync.go`): entidades entrantes (`bold/italic/underline/strike/code/pre+language/blockquote/spoiler/text_link/url/mention/text_mention/hashtag`), parser Markdown→entidades nativas al enviar texto, álbumes nativos con `MessagesSendMultiMedia` y `AlbumId` desde `GroupedID`, TTL/expiración, spoiler de media y metadata rica (dimensiones, duración, waveform normalizado 0..100, voz, animado/sticker). Tests `entities_test.go`; `go test ./...` verde.
- [x] **T6** (S4, S5) | Route: inline | GUI: fusión de mensajes por `album_id` en una burbuja con grid (`msg-album-grid`), waveform real/duration/etiqueta de nota de voz, stickers webp/tgs, GIF/video animado en loop, video notas, guards view-once/spoiler clickeables. WhatsApp: metadata rica entrante (dimensiones/duración/waveform 0..100/PTT/voz/GIF/sticker/view-once) y saliente (`buildMediaMessage` con att: dimensiones, segundos, PTT, GIF, view-once envuelto en ViewOnceMessageV2). TG: `AlbumId` desde GroupedID. Tests `phase4-media.test.js` (npm test 48/48) y `phase4_media_test.go`.
- [x] **T7** (S6) | Route: inline | SDK: `location`/`shared_contact` en `SendMessageRequest` y `OutgoingMessageRequest`; Core: validación, content_type location/contact, persistencia y dispatch a plugins; Tauri: canales `sendLocation`/`sendSharedContact` (contrato 79/78/75/54); GUI: `sendLocationMessage`/`sendSharedContactMessage`, botones de compositor (ubicación/contacto), tarjeta de contacto recibida con Copiar número y `shareActiveContact`; WhatsApp: `LocationMessage`/`ContactMessage` salientes + teléfono desde vCard; Telegram: `InputMediaGeoPoint`/`InputMediaContact` salientes. Tests core `TestSendMessageLocationAndContact`, `phase4-media.test.js`, plugins.
- [~] **T8** (S7) | Route: inline | Verificación local completa (go test sdk/core/TG/WA, npm test 48/48, cargo test 140) hecha; publicación en curso (push/PR/merge sin tags).

## Log

- L1 (usuario): «arranquemos» (arrancar Fase 4 del roadmap).
