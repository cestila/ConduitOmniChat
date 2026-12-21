# ConduitOmniChat — Auditoría Técnica Integral y Roadmap de Paridad (WhatsApp Web & Telegram Web)

> **Fecha de auditoría:** 2026-12-18  
> **Alcance:** `ConduitOmniChat` (`sdk`, `core`, `gui`), `conduit-plugin-whatsapp` y `conduit-plugin-telegram`  
> **Referencias oficiales comparadas:** WhatsApp Web (multi-dispositivo) + `go.mau.fi/whatsmeow`, Telegram Web A / Web K + `github.com/gotd/td` (MTProto 2.0)

---

## 1. Resumen Ejecutivo y Arquitectura Actual del Workspace

El workspace `/home/cestila/workspace/Personales/conduit` agrupa un ecosistema multi-repositorio coordinado con `go.work`:

```text
/home/cestila/workspace/Personales/conduit/
├── go.work                        # go 1.26.8 (core, sdk, plugin-whatsapp, plugin-telegram)
├── ConduitOmniChat/
│   ├── sdk/                       # Contrato gRPC/Protobuf (conduit.v1) + helpers Go (pluginsdk)
│   ├── core/                      # Daemon conduitd (gRPC, SQLite, Identity Graph, EventBus, PluginMgr)
│   ├── gui/                       # Shell Tauri v2 (Rust) + frontend HTML/CSS/JS sin bundler
│   ├── docs/                      # Documentación de arquitectura, plugins, NixOS y releases
│   └── odd/                       # Registro de tareas y slices previos
├── conduit-plugin-whatsapp/       # Plugin standalone Go sobre go.mau.fi/whatsmeow
└── conduit-plugin-telegram/       # Plugin standalone Go sobre github.com/gotd/td
```

### Stack y versiones exactas

| Componente | Tecnología / Versión clave | Tamaño / Estado |
|---|---|---|
| **Workspace Go** | `go 1.26.8` (`go.work`) | 4 módulos Go vinculados localmente |
| **SDK** | `github.com/cestila/ConduitOmniChat/sdk v0.4.0`, `ProtocolVersion = 1`, `hashicorp/go-plugin v1.8.0`, `google.golang.org/grpc v1.84.0`, `protobuf v1.36.12` | 43 RPCs en `ConduitService`, 18 RPCs en `PluginService` |
| **Core (`conduitd`)** | `modernc.org/sqlite v1.60.1` (WAL + FTS5), `zalando/go-keyring v0.2.8` *(sin cablear)*, gRPC en `127.0.0.1:50051` | 38 archivos Go (~12,625 LOC). **Sin servidor HTTP/WS.** |
| **GUI (`conduit-shell`)** | **Tauri v2** (`v0.2.0`, Rust 2021, `tonic 0.13`, `prost 0.13`, `prost-reflect 0.15`, `reqwest 0.13`, `qrcode 0.15`) + Vanilla HTML/CSS/JS sin bundler | `index.html` (725 LOC), `app.js` (6,891 LOC), `styles.css` (3,925 LOC), 45 tests Node.js |
| **Plugin WhatsApp** | `go.mau.fi/whatsmeow v0.0.0-20261013142727-4cf8bc8e0aeb`, `libsignal v0.2.2`, `skip2/go-qrcode`, `modernc.org/sqlite v1.60.1` | `plugin.go` (1,739 LOC) + módulos de media/grupos/directorio |
| **Plugin Telegram** | `github.com/gotd/td v0.162.0` (MTProto 2.0 directo) | `sync.go` (1,257 LOC), `topic_sync.go` (658 LOC), `media.go` (497 LOC) |

### Topología de comunicación

```mermaid
flowchart LR
  subgraph Desktop["GUI (ConduitOmniChat/gui)"]
    UI["Renderer Vanilla HTML/CSS/JS\n(window.conduitAPI)"]
    Tauri["Tauri v2 Shell (Rust)\ndispatcher.rs + grpc.rs + local-media://"]
  end

  subgraph Core["conduitd (ConduitOmniChat/core)"]
    GRPC["gRPC ConduitService\n127.0.0.1:50051"]
    DB["SQLite WAL + FTS5\n~/.local/share/conduit/conduit.db"]
    ID["Identity Graph\n(unificación phone/email)"]
    BUS["EventBus en memoria\n(StreamEvents)"]
    PM["PluginManager\n(hashicorp/go-plugin)"]
  end

  subgraph Plugins["Plugins Standalone (gRPC PluginService)"]
    WA["conduit-plugin-whatsapp\n(whatsmeow)"]
    TG["conduit-plugin-telegram\n(gotd/td)"]
  end

  UI -->|"invoke('conduit')"| Tauri
  Tauri <-->|"ConduitService\n(43 RPCs + StreamEvents)"| GRPC
  UI -.->|"local-media://localhost"| Tauri
  GRPC --> DB
  GRPC --> ID
  GRPC --> BUS
  GRPC --> PM
  PM <-->|"gRPC + Magic Cookie v1"| WA
  PM <-->|"gRPC + Magic Cookie v1"| TG
```

> **Inconsistencia documental detectada:** `ConduitOmniChat/docs/ARCHITECTURE.md` (L8), `ConduitOmniChat/docs/NIXOS.md` (L11), specs antiguos en `docs/superpowers/specs/` y el texto `settingDaemonInfoText` en `gui/src/app.js:213` todavía mencionan **Electron / `electron-updater`**, aunque Electron ya fue retirado en favor de **Tauri v2** (según `README.md` L5, L139–L141).

### Precedencia de descubrimiento de plugins

1. `$CONDUIT_PLUGIN_DIR`
2. `<dataDir>/plugins` (`~/.local/share/conduit/plugins`)
3. `<conduitd directory>/plugins`
4. `<conduitd directory>`
5. `<cwd>/bin/plugins`

El primer binario `conduit-plugin-*` encontrado por `manifest.id` gana. Los plugins deshabilitados (`plugin_<id>_enabled`) se descubren pero no se lanzan al inicio.

---

## 2. Inventario Completo de lo que Existe Hoy (Capa por Capa)

### 2.1 SDK (`ConduitOmniChat/sdk`)

- **Contrato principal:** `sdk/proto/conduit.proto` (`package conduit.v1`).
- **Helpers Go:**
  - `sdk/pluginsdk/pluginsdk.go`: `PluginKey = "channel"`, `ProtocolVersion = 1`, `HandshakeConfig` (`CONDUIT_PLUGIN_MAGIC_COOKIE = "conduit-omnichat-channel-plugin-v1"`), `ChannelGRPCPlugin`, `PluginMap`, `Serve`.
  - **Constantes de capacidades definidas en Go:** solo 3 (`CapabilityGroupInfo = "group_info"`, `CapabilityGroupAdmin = "group_admin"`, `CapabilityContactDirectory = "contact_directory"`). Otras capacidades usadas en manifiestos y docs (`reactions`, `replies`, `polls`, `buttons`, `edit`, `delete`, `pin`, `read_receipts`, `media`, `voice`, `forum_topics`) **no** existen como constantes en `pluginsdk`.
  - `sdk/pluginsdk/manifest.go`: `ValidID`, `ValidateManifest`.
  - `sdk/conduitv1/credentials.go`: `Value(key)`, `NormalizeCredentials`.

#### Enums (4)

| Enum | Valores |
|---|---|
| `CredentialFieldKind` | `UNSPECIFIED`, `TEXT`, `SECRET`, `NUMBER`, `PHONE` |
| `LoginFlow` | `UNSPECIFIED`, `QR`, `PHONE_CODE`, `TOKEN` |
| `Provider` | `UNSPECIFIED`, `WHATSAPP`, `TELEGRAM`, `DISCORD`, `SLACK`, `GMAIL` *(enum cerrado: añadir red exige tag `sdk/vX.Y.Z`)* |
| `GroupAdminOp` | `UNSPECIFIED`, `ADD`, `REMOVE`, `PROMOTE`, `DEMOTE`, `LEAVE` |

#### `ConduitService` — 43 RPCs (43/43 implementados en `core`)

| Categoría | RPCs |
|---|---|
| **Mensajería y Stream (15)** | `SendMessage`, `StreamEvents` *(server-stream)*, `ListConversations`, `GetConversationDetails`, `GetMessages`, `GetPinnedMessages`, `SearchMessages`, `SendReaction`, `SendVote`, `ClickButton`, `EditMessage`, `DeleteMessage`, `PinMessage`, `MarkConversationRead`, `DownloadAttachment` |
| **Contactos e Identidad (8)** | `ListContacts`, `MergeContacts`, `SplitChannel`, `SyncContacts`, `StartChat`, `RenameContact`, `SetContactIdentity`, `FindContactsByIdentity` |
| **Grupos y Directorio (5)** | `AddGroupMember`, `RemoveGroupMember`, `SetGroupMemberRole`, `LeaveGroup`, `SearchDirectory` |
| **Multi-Cuenta (5)** | `ListAccounts`, `AddAccount`, `RemoveAccount`, `ConnectAccount`, `DisconnectAccount` |
| **Plugins y Actualizaciones (7)** | `ListPlugins`, `InstallPlugin`, `TogglePlugin`, `UninstallPlugin`, `UpdatePlugin`, `CheckUpdates`, `MarkPluginsSeen` |
| **Ajustes y Estado (3)** | `GetSettings`, `UpdateSettings`, `GetStatus` |

#### `PluginService` — 18 RPCs

| Categoría | RPCs |
|---|---|
| **Ciclo de vida (4)** | `GetManifest`, `Connect`, `Disconnect`, `StreamIncomingEvents` *(server-stream)* |
| **Mensajería y acciones (10)** | `SendOutgoingMessage`, `SyncChatHistory`, `SendReaction`, `SendVote`, `ClickButton`, `EditMessage`, `DeleteMessage`, `PinMessage`, `MarkRead`, `DownloadMedia` |
| **Contactos, grupos y directorio (4)** | `SyncContacts`, `GetGroupInfo`, `GroupAdmin`, `SearchDirectory` |

#### Estructuras de dominio clave en proto

- **`ProtoMessage`** (L295): `id`, `conversation_id`, `channel_id`, `remote_message_id`, `sender_type`, `body`, `content_type`, `status`, `sent_at_unix`, `attachments`, `reply_to_message_id`, `reply_to_sender`, `reply_to_body`, `reactions`, `poll`, `button_rows`, `is_edited`, `edited_at_unix`, `is_pinned`, `location`, `shared_contact`.
- **`ProtoPoll` / `ProtoPollOption`** (L254–269): `question`, `options` (`id`, `text`, `vote_count`, `voters`, `chosen`), `selectable_count`, `is_closed`, `total_votes`, `is_quiz`. *(Sin creación, sin cierre, sin respuesta correcta ni explicación ni anonimato.)*
- **`ProtoAttachment`** (L234): `id`, `message_id`, `file_name`, `mime_type`, `file_size`, `local_path`, `download_status`, `checksum`, `url`, `remote_ref`. *(Sin `width`, `height`, `duration`, `waveform`, `thumbnail`, `is_sticker`, `is_gif`, `is_voice_note`, `is_video_note`, `view_once`, `spoiler`, `album_id`.)*
- **`ProtoReaction`** (L247): `emoji`, `count`, `senders`, `includes_me`.
- **`ProtoButton` / `ProtoButtonRow`** (L271–280): `id`, `text`, `type` (`callback|url|quick_reply`), `url`.
- **`ProtoLocation`** (L282): `latitude`, `longitude`, `title`, `address`.
- **`ProtoSharedContact`** (L289): `display_name`, `phone_number`, `vcard`.
- **`ProtoConversation`** (L214): `id`, `contact_id`, `is_group`, `title`, `last_message_at_unix`, `active_channel_id`, `last_message_preview`, `unread_count`, `server_id`, `server_name`, `parent_channel_id`, `channel_type`, `avatar_url`, `position`, `provider`, `contact_phone`, `left_at_unix`.
- **`EventEnvelope`** (L344): `oneof payload` con `message_received`, `message_sent`, `channel_status_update`, `message_updated`, `message_deleted`, `conversation_read`, `contact_updated`, `message_status_updated`.
- **`PluginEvent`** (L572): 29 campos, **sin `account_id`** y sin campos tipados de presencia/typing, forward, entidades de texto o metadatos de recibo.

---

### 2.2 Core (`ConduitOmniChat/core`)

- **Superficie de API:** **Exclusivamente gRPC (`127.0.0.1:50051`)**. No existen endpoints HTTP ni WebSocket en `core`.
- **Subsistemas principales:**
  - `cmd/conduitd/`: arranque (`main.go`), CLI (`plugin install|list|remove|check|update`, `version`, `help`), reanudación de cuentas (`accounts.go`), catch-up concurrente (`catchup.go`, 4 workers / top 15 chats / cooldown 30s), reconciliación de temas de foro (`channel_reconcile.go`), mutaciones de borrado/edición (`mutation_events.go`) y lectura (`read_events.go`).
  - `pkg/rpc/`: implementación de los 43 RPCs de `ConduitService`, `Downloader` con deduplicación en vuelo (`download.go`), `AutoDownload` (`autodownload.go`), `FlushReadSync` (`read_sync.go`), `group_admin.go`, `conversation_details.go`, `plugins_updates.go`.
  - `pkg/identity/`: grafo de unificación de contactos por `email` (lowercase), `phone` (E.164), handle email o `remote_id`, con `name_locked` y consolidación automática de DMs duplicados.
  - `pkg/eventbus/`: pub/sub en memoria con buffers de 100 eventos por suscriptor.
  - `pkg/pluginmgr/` + `pkg/plugininstall/`: ciclo de vida `go-plugin`, registro remoto `registry.json` + API GitHub Releases (caché 15m, ETag), verificación obligatoria SHA-256 (`checksums.txt`), compatibilidad SemVer y actualización atómica en dos fases.
  - `pkg/keyring/manager.go`: wrapper de `zalando/go-keyring` **completamente sin usar (código muerto)**.
  - `pkg/storage/`: SQLite (`modernc.org/sqlite`, `WAL`, `busy_timeout=10000`, `synchronous=NORMAL`, **`PRAGMA foreign_keys` DESACTIVADO**).

#### Esquema SQLite actual (`~/.local/share/conduit/conduit.db`, 10 tablas)

| Tabla | Columnas clave | Notas / Brechas |
|---|---|---|
| `contacts` | `id`, `display_name`, `avatar_url`, `email`, `phone`, `name_locked`, `created_at`, `updated_at` | Índices únicos parciales en `email` y `phone` |
| `contact_channels` | `id`, `contact_id`, `provider`, `account_id`, `remote_id`, `handle`, `is_preferred`, `metadata` | `UNIQUE(provider, account_id, remote_id)`. Sin columnas `server_id`/`parent_channel_id`/`channel_type` (viven en `conversations`) |
| `conversations` | `id`, `contact_id`, `is_group`, `title`, `last_message_at`, `active_channel_id`, `server_id`, `server_name`, `parent_channel_id`, `channel_type`, `avatar_url`, `position`, `description`, `left_at` | **Faltan:** `archived_at`, `muted_until`, `pinned_at`, `disappearing_ttl`, `unread_marked` |
| `conversation_participants` | `conversation_id`, `remote_id`, `contact_id`, `provider`, `account_id`, `channel_id`, `display_name`, `phone`, `handle`, `avatar_url`, `role`, `is_self`, `updated_at` | PK `(conversation_id, remote_id)` |
| `messages` | `id`, `conversation_id`, `channel_id`, `remote_message_id`, `sender_type`, `body`, `content_type`, `status`, `sent_at`, `received_at`, `reply_to_message_id`, `metadata`, `sender_remote_id`, `read_sync_pending` | `metadata` JSON agrupa **polls**, `button_rows`, `is_edited`, `edited_at_unix`, `is_pinned`, `location`, `shared_contact` |
| `messages_fts` | Virtual FTS5 sobre `messages.body` con triggers `ai`/`ad`/`au` | Consulta FTS5 cruda no escapada |
| `attachments` | `id`, `message_id`, `file_name`, `mime_type`, `file_size`, `local_path`, `download_status`, `checksum`, `expires_at`, `remote_ref` | `expires_at` nunca se lee ni escribe; sin eviction de caché |
| `message_reactions` | `message_id`, `sender_id`, `emoji`, `created_at` | PK `(message_id, sender_id, emoji)` |
| `accounts` | `id`, `provider`, `label`, `identifier`, `status`, `qr_code`, `credentials`, `status_message`, `created_at`, `updated_at` | **`credentials` en texto plano (`protojson`)** |
| `app_settings` | `key`, `value` | 19 claves de `AppSettings` + `plugin_<id>_enabled` + `seen_plugins` |

**Tablas ausentes:** `polls`, `poll_options`, `poll_votes`, `drafts`, `scheduled_messages`, `folders`, `pinned_messages`, `blocked_contacts`, `archived_conversations`, `muted_conversations`, `presence`.

**Migraciones automáticas de arranque** (`pkg/storage/sqlite.go:235-279`): rebuild de `contact_channels` con `account_id`, `migrateTelegramPhoneLikeRemoteIDs`, `purgeTopicContacts`, `CleanupNonPersonContacts`, `cleanupAndMergeWhatsAppLIDs` (lee `whatsmeow_lid_map` desde `~/.local/share/conduit/whatsapp/session.db`) y `ConsolidateDuplicateDMConversations`.

#### Eventos en `EventBus` / `StreamEvents` (11 constantes)

| `EventEnvelope.type` | Payload en `oneof` | Estado / Notas |
|---|---|---|
| `message.received` | `message_received` (`*ProtoMessage`) | Activo (incluye mensaje sintético de arranque) |
| `message.sent` | `message_sent` (`*ProtoMessage`) | Activo |
| `message.updated` | `message_updated` (`*ProtoMessage`) | Reacciones, encuestas, ediciones, pins, estado de descarga |
| `message.deleted` | `message_deleted` (`string`) | ID local |
| `message.status_updated` | `message_status_updated` (`*MessageStatusEvent`) | `pending\|sent\|delivered\|read\|failed` |
| `conversation.read` | `conversation_read` (`*ConversationReadEvent`) | Sync de lectura |
| `contact.updated` | `contact_updated` (`*ContactUpdatedEvent`) | Activo |
| `channel.connected` | `channel_status_update` (`string`) | Tokens string: `qr:...`, `<plug>:connected`, `<plug>:disconnected[:reason]`, `<plug>:auth_error` |
| `sync.progress` | `channel_status_update` (`string`) | JSON `{provider, completed, total, status}` |
| `conversation.deleted` | `channel_status_update` (`string`) | JSON `{conversation_id, server_id}` |
| `channel.error` | *(NO CABLEADO)* | Constante en `bus.go:20`, nunca publicada ni suscrita |

---

### 2.3 GUI (`ConduitOmniChat/gui`)

- **Shell Tauri v2 (`gui/src-tauri/src/`):**
  - `main.rs`, `dispatcher.rs` (comando único `conduit(window, channel, args)`), `grpc.rs` (38 RPCs unarios + `StreamEvents` + SVG QR), `daemon.rs` (sidecar `conduitd`), `io.rs` (`pickFiles`, `saveTempAttachment`, `saveVoiceNote` con transcodificación `ffmpeg` → Ogg/Opus), `local_media.rs` (protocolo `local-media://`, allowlist, tope **64 MiB**, **sin Range/streaming**), `save_attachment.rs`, `link_preview.rs` (OG/Twitter/`<title>`, SSRF-safe, caché FIFO 200), `notifications.rs`, `opener.rs`, `permissions.rs` (micrófono solo origen Tauri), `updater.rs`.
  - **Shims (`gui/src-tauri/shim/`):** `channels.json` expone **57 métodos IPC**, 3 eventos y `getPathForFile` stub; `subframe-media-guard.js` bloquea `getUserMedia` en iframes de embeds.
- **Vistas (`gui/src/index.html`):**
  1. `#view-chat`: cabecera con selector de canal unificado (`#channel-select`), banner de conexión, banner de mensaje fijado, lista paginada hacia arriba, compositor con adjuntos, drag&drop, paste, selector offline de emojis (5 categorías), grabador de voz inline (`MediaRecorder`), barras de reply/edit.
  2. `#view-accounts`: formulario dinámico según `PluginManifest`, tarjetas de cuenta con QR SVG/ASCII.
  3. `#view-contacts`: directorio unificado con chips por canal para iniciar chat y botón `Sync Contacts`.
  4. `#view-plugins`: marketplace/gestor con búsqueda de updates, instalar repo custom GitHub, activar/desactivar, actualizar y desinstalar.
  5. `#view-settings`: 7 secciones, 8 temas (`dark`, `telegram`, `oled`, `nord`, `light`, `solarized-light`, `sky`, `mint`), `About & Updates`.
- **Modales y Drawers:** `#chat-info-drawer` (info contacto/grupo, miembros, admin gated), `#forward-modal`, `#media-lightbox-modal` (carrusel imágenes/videos/embeds YouTube-TikTok-Instagram), `#sync-progress-modal` y toasts efímeros.

---

### 2.4 Plugin WhatsApp (`conduit-plugin-whatsapp`)

- **Archivos:** `main.go`, `manifest.go`, `plugin.go` (1,739 LOC), `outgoing_media.go` (490 LOC), `media_download.go` (181 LOC), `group_info.go` (143 LOC), `group_admin.go` (152 LOC), `directory.go` (155 LOC).
- **Auth y almacenamiento:** QR vía `client.GetQRChannel`; escribe `~/.local/share/conduit/whatsapp/qr.png` y emite `channel.auth_qr`. SQLite **hardcodeado** en `~/.local/share/conduit/whatsapp/session.db` (ignora `req.AccountIdentifier`). Cachés en memoria `avatarCache` y `pollCache` (se pierden al reiniciar). Canal `eventCh` con buffer de 200 (envíos bloqueantes).
- **Capacidades declaradas en `manifest.go:28`:** `reactions`, `replies`, `polls`, `edit`, `delete`, `pin`, `read_receipts`, `media`, `voice`, `group_info`, `group_admin`, `contact_directory` *(falta `"buttons"` aunque `ClickButton` existe)*.

#### Estado de los 18 RPCs de `PluginService` (WhatsApp)

| RPC | Estado | Resumen técnico |
|---|---|---|
| `GetManifest`, `StreamIncomingEvents`, `SyncContacts`, `GetGroupInfo`, `GroupAdmin`, `PinMessage`, `MarkRead`, `DownloadMedia` | **Completo** | `GetGroupInfo` no rellena `AvatarUrl` de miembros; `PinMessage` no fija duración. |
| `Connect` | **Parcial** | `session.db` único; omite `Pairing: true`; ignora `timeout`/`success`/`error` de `qrChan`; sin `PairPhone`. |
| `Disconnect` | **Parcial** | Solo `client.Disconnect()`; no cierra `p.store` ni limpia cachés. |
| `SendOutgoingMessage` | **Parcial** | N adjuntos = N mensajes separados; caption perdido en audio; sin stickers/GIFs nativos/video notes/álbumes/ubicaciones/contactos/encuestas/entidades. |
| `SyncChatHistory` | **Parcial** | `BuildHistorySyncRequest` (máx 100); `HistorySync` solo extrae texto, encuestas y pins. |
| `SearchDirectory` | **Parcial** | Solo busca en SQLite local (sin `IsOnWhatsApp`). |
| `SendReaction` | **Parcial** | Sin `from_me`/`participant_id`, falla al reaccionar a mensajes propios en DM y grupos. |
| `SendVote` | **Parcial** | Depende de `pollCache` en memoria; hardcodea `IsFromMe: false`; no emite `message.poll_update` local. |
| `ClickButton` | **Parcial** | Solo `ButtonsResponseMessage` (ignora `TemplateButtonReplyMessage`, `ListResponseMessage`, `InteractiveResponseMessage`). |
| `EditMessage` | **Parcial** | Solo texto plano `Conversation` (no captions de media). |
| `DeleteMessage` | **Parcial** | Siempre `types.EmptyJID` (no permite revoke de admin en grupos). |

- **Eventos `whatsmeow` ignorados:** `ChatPresence` (typing/recording), `Presence` (online/last seen), `GroupInfo`/`JoinedGroup`, `Picture`, `Contact`/`PushName`, `Archive`/`Mute`/`Pin` (chat)/`MarkChatAsRead`/`Star`/`DeleteChat`/`ClearChat`, `Call*`, `Newsletter*`, `StreamReplaced`, `ConnectFailure`, `ClientOutdated`, `TemporaryBan`, `UndecryptableMessage`, `AppState*`, `PrivacySettings`, `Blocklist`, `status@broadcast` (excluido intencionalmente).

---

### 2.5 Plugin Telegram (`conduit-plugin-telegram`)

- **Archivos:** `main.go`, `manifest.go`, `plugin.go` (531 LOC), `client.go` (381 LOC), `sync.go` (1,257 LOC), `topic_sync.go` (658 LOC), `media.go` (497 LOC), `download.go` (171 LOC), `group_info.go` (287 LOC), `group_admin.go` (293 LOC), `directory.go` (93 LOC).
- **Auth y almacenamiento:** `api_id`, `api_hash`, `password` (2FA opcional), login QR (`tg://login?token=...`), archivos de sesión por cuenta (`session-<sanitizedAccountID>.json`), `Pairing: true` correcto. Cachés en memoria `peers`/`peersByID` y `deletedTopics`. Canal `eventCh` de 512 (no bloqueante, descarta con warning si se llena). **Sin caché de encuestas (`PollID → Poll`)** y **sin `updates.Manager`**.
- **Capacidades declaradas en `manifest.go:33`:** `reactions`, `replies`, `polls`, `buttons`, `edit`, `delete`, `pin`, `read_receipts`, `media`, `voice`, `forum_topics`, `group_info`, `group_admin`, `contact_directory`.
- **Fortaleza destacada:** soporte sólido de **Foros y Topics** (`c<id>_topic_<tid>`, `messages.getForumTopics` paginado, topic General ID 1, `channel.reconcile` de temas eliminados, `forumResyncer` con debounce 3s y resync cada 5m, detección por reflexión de `UpdateChannelPinnedTopic(s)`).

#### Estado de los 18 RPCs de `PluginService` (Telegram)

| RPC | Estado | Resumen técnico |
|---|---|---|
| `GetManifest`, `Connect`, `Disconnect`, `StreamIncomingEvents`, `GroupAdmin`, `SearchDirectory`, `PinMessage`, `MarkRead`, `DownloadMedia` | **Completo** | `GroupAdmin` (`REMOVE` en canales banea con `ViewMessages: true` permanentemente). `PinMessage` sin `Silent`/`PmOneside`. |
| `SendOutgoingMessage` | **Parcial** | Texto + media + voz Ogg/Opus + temas de foro; N adjuntos = N mensajes (sin `MessagesSendMultiMedia`); sin entidades/stickers/video notes/ubicaciones/contactos/encuestas/programados. |
| `SyncChatHistory` | **Parcial** | Falta `rememberEntities` sobre usuarios/chats devueltos; omite `MessageService` y reacciones históricas. |
| `SyncContacts` | **Completo (sin avatares)** | `AvatarUrl` siempre vacío. |
| `GetGroupInfo` | **Parcial** | `AvatarUrl` siempre vacío; máx 2000 miembros; `MemberCount` usa longitud del slice, no `ChannelFull.ParticipantsCount`. |
| `SendReaction` | **Parcial** | Solo `ReactionEmoji` estándar (sin `ReactionCustomEmoji`). |
| `SendVote` | **Parcial / Bug** | `parseTelegramPoll` (`sync.go:1052`) usa `strconv.Itoa(idx)` como `Option.Id` en lugar de `ans.Option` bytes. |
| `ClickButton` | **Parcial / Bug** | Envía `MessagesGetBotCallbackAnswer` incluso en botones `quick_reply` (`ReplyKeyboardMarkup`). |
| `EditMessage` | **Parcial** | Solo texto plano (sin entidades ni reemplazo de media). |
| `DeleteMessage` | **ROTO en canales/grupos** | `plugin.go:344-367` siempre llama `MessagesDeleteMessages`, nunca `ChannelsDeleteMessages`. |

- **Updates MTProto ignorados:** `UpdateReadHistoryOutbox`, `UpdateReadChannelOutbox`, `UpdateReadChannelDiscussion*`, `UpdatePinnedMessages`, `UpdatePinnedChannelMessages`, `UpdateMessagePollVote`, `UpdateUserTyping`, `UpdateChatUserTyping`, `UpdateChannelUserTyping`, `UpdateUserStatus`, `UpdateDraftMessage`, `UpdateFolderPeers`, `UpdateDialogFilter*`, `UpdateNotifySettings`, `UpdateDialogPinned`, `UpdateNewScheduledMessage`, `UpdateDeleteScheduledMessages`, `UpdateStory`, `UpdatePhoneCall`, `UpdateGroupCall*`, `UpdateUserName`, `UpdateUserPhone`, `UpdateChatParticipants`, `UpdateChannelParticipant`, `UpdatesTooLong`.

---

## 3. Diagnóstico de Bugs Críticos, Funcionalidad Incompleta y Deuda Técnica (Backlog Fix-First)

| # | Severidad | Capa / Archivo | Problema exacto | Impacto |
|---|---|---|---|---|
| **B1** | **Crítica** | `core/pkg/keyring/manager.go` / `core/pkg/storage/settings.go` | `KeyringManager` nunca se importa ni se usa; `accounts.credentials` se guarda como JSON en texto plano (`protojson`). | Exposición de `api_hash`, contraseñas 2FA y tokens en SQLite. |
| **B2** | **Crítica** | `sdk/proto/conduit.proto` + `conduit-plugin-whatsapp/plugin.go:454-456` | 13 RPCs de `PluginService` y `PluginEvent` no incluyen `account_id`. WhatsApp hardcodea `~/.local/share/conduit/whatsapp/session.db`. | Múltiples cuentas de WhatsApp colisionan sobre la misma sesión; enrutamiento de core depende de `provider`. |
| **B3** | **Crítica** | `conduit-plugin-telegram/plugin.go:344-367` | `DeleteMessage` ignora `req.GetRemoteChatId()` y siempre llama `MessagesDeleteMessages`, nunca `ChannelsDeleteMessages`. | **Borrar mensajes en supergrupos, canales y foros de Telegram falla.** |
| **B4** | **Crítica** | `core/pkg/storage/sqlite.go` | `PRAGMA foreign_keys` no está habilitado. `DeleteMessage` no limpia `attachments`, `message_reactions`, archivos en disco ni recalcula `last_message_at`. | Datos huérfanos en SQLite, fuga de disco y vista previa desactualizada en sidebar. |
| **B5** | **Alta** | `core/pkg/rpc/server.go:1376-1488`, `cmd/conduitd/main.go:377-396` | `UpdateMessageMetadata` reemplaza todo el JSON `messages.metadata` al votar o recibir `message.poll_update`. | **Sobrescribe y borra `is_pinned`, `is_edited`, `button_rows`** en mensajes con encuesta. |
| **B6** | **Alta** | `gui/src/app.js:1660-1738` | `handleVotePoll` siempre envía `[String(optionId)]` aunque `selectable_count > 1`; `attachPollListeners` permite clicar encuestas cuando `is_closed === true`. | Opción múltiple rota y encuestas cerradas siguen disparando RPCs. |
| **B7** | **Alta** | `conduit-plugin-whatsapp/plugin.go:40, 600-660, 1253-1327` | `pollCache` volátil en memoria; `SendVote` hardcodea `IsFromMe: false` y no emite `message.poll_update`; creación de encuesta siempre emite `message.received` aun si `IsFromMe`; `Voters`/`Chosen` vacíos. | Encuestas WA dejan de poder votarse/descifrarse tras reiniciar; falla al votar encuestas propias. |
| **B8** | **Alta** | `conduit-plugin-telegram/sync.go:1052, 1078-1091`, `plugin.go:229-266` | `Option.Id` usa `strconv.Itoa(idx)` en lugar de `ans.Option` bytes; no hay caché `PollID → Poll` (cuando Telegram omite `u.Poll` en `UpdateMessagePoll`, emite pregunta y opciones vacías); ignora `u.Peer`/`u.TopMsgID`. | **Corrompe encuestas Telegram al llegar votos en vivo** y puede fallar `SendVote`. |
| **B9** | **Alta** | `gui/src/app.js:2765` | `window.connectAccount` invoca `renderAccountsPills()`, función inexistente (la real es `renderAccountsSidebar` en L2404). | `ReferenceError` al conectar una cuenta: alerta error y salta `loadAccounts()`/`loadConversations()`. |
| **B10** | **Alta** | `conduit-plugin-telegram/client.go:154-166`, `sync.go:1197-1257` | Sin `updates.Manager` (gaps `UpdatesTooLong` perdidos sin `updates.getDifference`); si `client.Run` retorna error no reintenta; `SyncChatHistory` no llama `rememberEntities`; `publishUnreadDialogs` usa `byID[msg.ID]` (colisiones entre canales). | Pérdida de mensajes, desconexiones definitivas y remitentes `"u<id>"` tras historial. |
| **B11** | **Alta** | `core/pkg/rpc/group_admin.go:68-70, 171-173` + `gui/src/app.js:3326-3353` | `LeaveGroup` pasa por `resolveGroupAdminTarget`, que exige rol `owner`/`admin`. En GUI el botón está dentro del bloque `groupAdminGate`. | **Un miembro normal no puede salir de un grupo.** |
| **B12** | **Media** | `conduit-plugin-telegram/plugin.go:269-306` | `ClickButton` invoca `MessagesGetBotCallbackAnswer` para botones `quick_reply` (`ReplyKeyboardMarkup`). | Los teclados de respuesta rápida de bots en Telegram no funcionan. |
| **B13** | **Media** | `conduit-plugin-whatsapp/plugin.go:1215-1250` + `core/cmd/conduitd/main.go:343-375` | `PluginReactionRequest` carece de `from_me`/`participant_id` (WA hardcodea `senderJID = chatJID` en DMs). En `core`, `ev.ReactionEmoji == ""` llama `RemoveReaction(..., "")` en vez de `RemoveAllReactionsBySender`. | Reacciones salientes a mensajes propios WA fallan; borrado de reacción entrante con emoji vacío no limpia. |
| **B14** | **Media** | `conduit-plugin-whatsapp/plugin.go:756, 904-938, 954-1111` | `ButtonsMessage`/`TemplateMessage` sin `ContentText` se descartan en L756; `HistorySync` descarta media/reacciones/ediciones/borrados/replies/ubicaciones/contactos; `ConnectResponse` omite `Pairing: true` y `qrChan` ignora `timeout`/`error`. | Mensajes interactivos perdidos, historial incompleto y estado de emparejamiento WA impreciso. |
| **B15** | **Media** | `core/pkg/rpc/server.go:1645` + `core/pkg/storage/conversations.go:600-700` | `FindMessageByID` no selecciona `sender_remote_id` (`PluginPinMessageRequest.ParticipantId` queda vacío). `GetPinnedMessagesByConversation` omite `Attachments`, `Reactions` y `ReplyTo`. | Pins en grupos WA pueden fallar; lista de fijados incompleta. |
| **B16** | **Media** | `core/pkg/rpc/server.go:1263` | `TogglePlugin` solo actualiza `app_settings` sin detener/arrancar el proceso plugin en caliente. | Activar/desactivar un plugin no surte efecto hasta reiniciar `conduitd`. |
| **B17** | **Media** | `gui/src/app.js:5387-5426` vs `6817-6856` | Listeners duplicados para `btn-dismiss-connection-banner`, `btn-rename-contact`, `btn-cancel-rename-contact` y `rename-contact-form`. | **Doble RPC `renameContact`** en cada envío. |
| **B18** | **Media** | `gui/src/app.js:13, 4639, 4655, 4845` | `state.isSearching` nunca se pone en `true`; hacer clic en resultado de búsqueda solo abre el chat sin saltar al mensaje; `SearchMessages` en `core` no escapa FTS5 y omite adjuntos/reacciones/encuestas. | El polling cada 4s sobrescribe los resultados de búsqueda y queries con caracteres especiales rompen FTS5. |
| **B19** | **Baja** | `gui/src/index.html:81`, `app.js:1342-1357`, `app.js:213` | `#daemon-status-indicator` no tiene listener de clic (pese al tooltip); `btn-open-map` usa `<a target="_blank">` sin `openExternalLink`; texto `"Electron"` obsoleto; ajustes `language`, `timezone`, `enable_markdown`, `show_unread_badge`, `minimize_to_tray`, `start_minimized`, `hardware_acceleration` se guardan pero **no están cableados**. | UX engañosa y opciones de configuración inertes. |
| **B20** | **Baja** | `conduit-plugin-telegram` | `UpdateReadHistoryOutbox`/`UpdateReadChannelOutbox`, `UpdatePinnedMessages`/`UpdatePinnedChannelMessages` y avatares (`AvatarUrl`) nunca se manejan. | Sin ticks de leído/entregado en salientes TG, sin pins en tiempo real y sin fotos de perfil TG. |

---

## 4. Análisis Comparativo vs. WhatsApp Web Oficial y Telegram Web (A/K) Oficial

### Leyenda
- **Estado:** `✅ Completo` · `🟡 Parcial` · `🔴 Bug/Roto` · `⬜ Faltante` · `🚫 No soportado por protocolo/librería`
- **Prioridad:** `P0` (estabilidad/bugs/seguridad/encuestas) · `P1` (paridad core diaria) · `P2` (productividad/canales/multimedia avanzada) · `P3` (extras/futuro)
- **Complejidad:** `S` (1–2 días) · `M` (3–5 días) · `L` (1–2 semanas) · `XL` (multi-semana)

### 4.1 Matriz Maestra de Paridad Funcional

| Área / Funcionalidad | WhatsApp Web (`whatsmeow`) | Telegram Web (`gotd/td`) | SDK | Core | WA Plugin | TG Plugin | GUI | Prio | Comp. |
|---|---|---|---|---|---|---|---|---|---|
| **Encuestas — ver y votar (1 opción)** | Soportado | Soportado | ✅ | 🟡 B5 | 🔴 B7 | 🔴 B8 | ✅ | **P0** | S |
| **Encuestas — opción múltiple** | Soportado (default) | Soportado (`MultipleChoice`) | ✅ | 🟡 B5 | 🔴 B7 | 🔴 B8 | 🔴 B6 | **P0** | S |
| **Encuestas — crear y enviar** | `BuildPollCreation` (≤12 opc., 255ch) | `inputMediaPoll` + `sendMedia` | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P0** | M |
| **Encuestas — ver votantes / anonimato** | `DecryptPollVote` + hide names | `messages.getPollVotes` / `public_voters` | 🟡 | 🟡 | ⬜ | ⬜ | ⬜ | **P0** | M |
| **Encuestas — modo quiz, explicación, timer, cierre, retractar** | End time; Channels: quiz y photo polls | Quiz + `correct_option` + `explanation` + `close_period` + `editMessage` para cerrar + retractar | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P1** | L |
| **Reacciones — picker completo y lista de reactores** | `BuildReaction` / `NewsletterSendReaction` | `messages.sendReaction` + custom/animated emoji | 🟡 | 🟡 B13 | 🟡 B13 | 🟡 | 🟡 (solo 7) | **P1** | M |
| **Replies / citas parciales** | `ContextInfo` (quote snippet) | `MessageReplyHeader` (`quote_text`, `quote_offset`) | 🟡 | ✅ | 🟡 | ✅ | ✅ | **P2** | S |
| **Edición de mensajes y captions** | `BuildEdit` (ventana 15m) | `messages.editMessage` (texto, media, entidades) | 🟡 | ✅ | 🟡 | 🟡 | ✅ | **P1** | S |
| **Borrado (para mí vs todos + admin revoke)** | `BuildRevoke` (sender JID p/ admin) | `MessagesDeleteMessages` / `ChannelsDeleteMessages` | 🟡 | 🟡 B4 | 🟡 | 🔴 B3 | 🟡 | **P0** | S |
| **Reenvío nativo (con metadatos)** | `ContextInfo.IsForwarded` / `ForwardingScore` | `messages.forwardMessages` / `FwdFrom` | ⬜ | ⬜ | ⬜ | ⬜ | 🟡 (copia) | **P1** | M |
| **Mensajes fijados (multi-pin, duración, silent)** | `BuildPinInChat` (24h/7d/30d) | `UpdatePinnedMessage` (`Silent`, `PmOneside`) + `UpdatePinnedMessages` | 🟡 | 🟡 B15 | ✅ | 🟡 B20 | 🟡 (solo 1) | **P1** | M |
| **Destacados / Guardados y Tags** | `Star` (AppState) | `Saved Messages` + `#tags` | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P2** | M |
| **Copiar texto y selección múltiple (bulk)** | Nativo Web | Nativo Web | ⬜ | ⬜ | — | — | 🟡/⬜ | **P1** | S |
| **Formato enriquecido (bold/italic/code/spoiler/listas/menciones)** | `*b* _i_ ~s~` + code + listas + `@mentions` | `Entities` (incl. underline, blockquote expandible, spoiler, `@mentions`) | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ B19 | **P1** | L |
| **Álbumes / grupos de medios** | `AlbumMessage` / collage | `GroupedID` + `messages.sendMultiMedia` | ⬜ | ⬜ | ⬜ | ⬜ | 🟡 | **P2** | M |
| **Notas de voz (onda real + duración + `played`)** | `AudioMessage{PTT,Seconds,Waveform}` | `DocumentAttributeAudio{Voice,Duration,Waveform}` | 🟡 | 🟡 | 🟡 | 🟡 | 🟡 (falsa) | **P2** | M |
| **Video notas circulares** | `PtvMessage` | `DocumentAttributeVideo{RoundMessage}` | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P2** | M |
| **Stickers (enviar + animados TGS/WebM + packs)** | `StickerMessage` (WebP) | `DocumentAttributeSticker` (`.webp`/`.tgs`/`.webm`) | ⬜ | ⬜ | 🟡 | 🟡 | 🟡 (RO) | **P2** | L |
| **GIFs (picker + envío nativo)** | `VideoMessage{GifPlayback:true}` | `DocumentAttributeAnimated` | ⬜ | ⬜ | 🟡 | 🟡 | 🟡 (RO) | **P2** | M |
| **Media de una sola vez (View-Once / TTL) y spoiler** | `IsViewOnce` | `TTLSeconds`, `Spoiler` | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P2** | M |
| **Ubicaciones (enviar estática y en vivo)** | `LocationMessage` / `LiveLocationMessage` | `MessageMediaGeo` / `GeoLive` / `Venue` | 🟡 (RO) | 🟡 (RO) | 🟡 (RO) | 🟡 (RO) | 🟡 (RO) | **P2** | M |
| **Tarjetas de contacto (enviar + acciones + array)** | `ContactMessage` / `ContactsArrayMessage` | `MessageMediaContact` | 🟡 (RO) | 🟡 (RO) | 🟡 (RO) | 🟡 (RO) | 🟡 (RO) | **P2** | S |
| **Eventos de grupo y RSVPs** | `EventMessage` (WhatsApp Events) | N/A (se usan encuestas/polls) | ⬜ | ⬜ | ⬜ | — | ⬜ | **P3** | M |
| **Typing / grabando / presencia online y última vez** | `SendChatPresence`, `Presence` | `MessagesSetTyping`, `UpdateUserStatus` | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P1** | M |
| **Recibos salientes y de grupo (`delivered`/`read`/`played`)** | `events.Receipt` | `UpdateReadHistoryOutbox` / `ChannelOutbox` | 🟡 | ✅ | 🟡 | ⬜ B20 | ✅ | **P0** | S |
| **Archivar / Silenciar (duración) / Fijar chat / Marcar no leído** | `AppState` (`Archive`, `Mute`, `Pin`, `MarkChatAsRead`) | `folders`, `NotifySettings`, `UpdateDialogPinned`, `MarkDialogUnread` | ⬜ | ⬜ | ⬜ | 🟡 (solo lee 0/1/2) | ⬜ | **P1** | M |
| **Carpetas personalizadas y filtros rápidos** | Listas/filtros (No leídos, Grupos) | `DialogFilters` (`get/updateDialogFilter`) | ⬜ | ⬜ | ⬜ | ⬜ | 🟡 (provider) | **P2** | M |
| **Búsqueda dentro del chat + global filtrada y salto** | Nativo Web | Nativo Web | 🟡 | 🟡 B18 | — | — | 🔴 B18 | **P1** | M |
| **Borrar / vaciar conversación** | `AppState` (`DeleteChat`, `ClearChat`) | `messages.deleteHistory` | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P2** | S |
| **Grupos — crear, editar título/desc/avatar, enlaces invitación** | `CreateGroup`, `SetGroupName/Topic/Photo`, `GetGroupInviteLink` | `CreateChat`/`CreateChannel`, `EditTitle/Photo`, `ExportChatInvite` | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P2** | L |
| **Grupos — permisos, ban/mute y eventos live de miembros** | `events.GroupInfo`, `SetGroupAnnounce/Locked` | `UpdateChatParticipants`, `ChannelsEditBanned` | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P2** | M |
| **Foros y Topics Telegram — CRUD** | N/A | `channels.createForumTopic` / edit / close / pin / delete | ⬜ | ⬜ | — | 🟡 (sync) | 🟡 (nav) | **P2** | M |
| **Comentarios en canales TG / Newsletters & Comunidades WA** | `Newsletter*` (`@newsletter`), linked groups | Linked discussion chat (`MessagesGetReplies`) | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P3** | L |
| **Borradores (locales + nube TG)** | Solo local | `messages.saveDraft` / `UpdateDraftMessage` | ⬜ | ⬜ | — | ⬜ | ⬜ | **P1** | S |
| **Mensajes programados y silenciosos** | Solo scheduler local en Core | `schedule_date`, `silent`, `GetScheduledHistory` | ⬜ | ⬜ | — | ⬜ | ⬜ | **P2** | M |
| **Mensajes temporales (disappearing / auto-delete)** | `DisappearingTimer` (24h/7d/90d) | `messages.setHistoryTTL` | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P2** | S |
| **Bots — comandos `/`, inline bots, `InteractiveMessage`, Mini Apps** | `InteractiveMessage`, `ListMessage`, Meta AI | `/commands`, `@bot`, `WebView` Mini Apps | 🟡 | 🟡 | 🔴 B14 | 🔴 B12 | 🟡 | **P2** | L |
| **Auth interactiva (código teléfono / 2FA), perfil propio, bloqueo** | `PairPhone`, `Blocklist`, `SetStatusMessage` | `AuthSendCode`, `UpdateProfile`, `ContactsBlock` | 🟡 | 🟡 | ⬜ | ⬜ | ⬜ | **P1** | M |
| **Avatares completos (incl. Telegram y refresh live)** | `GetProfilePictureInfo` + `events.Picture` | `UsersGetFullUser` / `UploadGetFile` | ✅ | ✅ | 🟡 | ⬜ B20 | ✅ | **P1** | S |
| **Estados / Historias (Status / Stories)** | Experimental en `whatsmeow` | `stories.*` API completa en MTProto | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P3** | L |
| **Llamadas de voz / video (señalización y registro)** | `🚫` audio/video nativo · `✅` log `*events.Call*` | `🚫` VoIP nativo sin libtgvoip/ntgcalls · `✅` log `MessageActionPhoneCall` | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | **P3** | S (log) / XL (VoIP) |
| **Desktop Tauri (Tray, badge no leídos, streaming `local-media://`, i18n, TZ, shortcuts)** | Referencia Web/Desktop | Referencia Web/Desktop | — | — | — | — | 🟡 B19 | **P1** | M |

---

### 4.2 Detalle por Área Funcional (Qué Falta Exactamente)

#### 1. Encuestas y Quizzes (Polls 2.0) — *Prioridad máxima solicitada*
- **WhatsApp Web oficial (`whatsmeow`):** soporta encuestas de 1 o múltiples opciones (por defecto múltiple, hasta 12 opciones de 100 chars, pregunta hasta 255 chars), `View votes` con nombres, `Hide voter names`, fecha/hora de cierre, edición de la pregunta (15 min) y en Canales: **photo polls** y **quizzes**. `whatsmeow` provee `BuildPollCreation`, `BuildPollVote` y `DecryptPollVote` + `HashPollOptions`.
- **Telegram Web oficial (`gotd/td`):** soporta encuestas anónimas o con votos visibles, opción múltiple, **modo quiz** (`correct_option`, `explanation`/`solution` + entidades), **retractar voto** / deshabilitar cambio de voto, **cerrar encuesta** (`editMessage`), **temporizador** (`close_period`/`close_date`), ocultar resultados hasta el cierre, mezclar opciones y (2026) opciones sugeridas/media adjunta. `gotd/td` expone `inputMediaPoll`, `messages.sendMedia`, `messages.sendVote`, `messages.getPollResults`, `messages.getPollVotes`.
- **Qué falta hoy en Conduit:** todo el ciclo de vida de **creación**, **cierre**, **retracto**, **consulta de votantes**, **quiz completo**, persistencia normalizada (hoy vive en `messages.metadata` JSON y se pisa), `pollCache` persistente en WA, `PollID → Poll` + `ans.Option` bytes en TG, y soporte real de selección múltiple + bloqueo de encuestas cerradas en GUI.

#### 2. Reacciones y Emojis
- GUI solo ofrece 7 emojis rápidos; falta conectar el `#emoji-panel` completo a reacciones, popover interactivo de quién reaccionó, soporte de `ReactionCustomEmoji` en Telegram y `NewsletterSendReaction` en WhatsApp.

#### 3. Acciones de Mensaje
- Falta **reenvío nativo** (hoy `forward-modal` solo re-envía texto+adjuntos como mensaje nuevo, sin `forwarded_from` y sin poder reenviar encuestas/ubicaciones/contactos).
- Falta diferenciar **"Eliminar para mí"** vs **"Eliminar para todos"** (y permitir revoke de admin en grupos WA).
- Falta botón **Copiar** y **selección múltiple** (bulk delete/forward/copy).
- Falta **destacar mensajes** (Star en WA / Saved Messages y `#tags` en TG) y soporte de **múltiples mensajes fijados** (carrusel/lista) con duración WA (24h/7d/30d) y `Silent`/`PmOneside` en TG.

#### 4. Formato de Texto Enriquecido y Entidades
- `enable_markdown` existe en ajustes pero no está cableado. Falta un modelo unificado de spans/entidades (`bold`, `italic`, `underline`, `strikethrough`, `code`, `pre`, `blockquote`, `expandable_blockquote`, `spoiler`, `text_url`, `mention`), barra de formato en el compositor, autocompletado de `@menciones`, listas (`-`/`1.`) y toggle para desactivar vista previa de enlaces.

#### 5. Multimedia Avanzada y Streaming
- **Álbumes:** enviar N adjuntos hoy genera N mensajes separados; falta agrupar con `MessagesSendMultiMedia` (TG) y soportar `AlbumMessage`/`GroupedID` entrante.
- **Notas de voz:** la onda actual de 24 barras es *hash* determinista falso (`renderAudioPlayerHTML`); falta extraer/enviar duración y forma de onda real, más recibo `played`.
- **Video notas circulares**, **stickers** (enviar `.webp`, render animado `.tgs` Lottie / `.webm`), **GIF picker** y envío nativo (`GifPlayback:true` / `DocumentAttributeAnimated`), **media View-Once / TTL / spoiler**.
- **Infraestructura `local-media.rs`:** añadir soporte `HTTP Range` y streaming para levantar el límite duro de **64 MiB** y habilitar búsqueda fluida (scrubbing) en videos largos; implementar limpieza de caché con `attachments.expires_at`.

#### 6. Ubicaciones, Contactos y Eventos
- Hoy ubicación y vCard son solo lectura. Falta enviar ubicación estática y **ubicación en vivo** (`LiveLocationMessage` / `GeoLive`), enviar tarjetas de contacto (+ `ContactsArrayMessage`), botones "Añadir contacto" / "Chatear" en la tarjeta recibida, corregir `btn-open-map` en Tauri (`openExternalLink`), y opcionalmente `EventMessage` (RSVPs de grupos WhatsApp).

#### 7. Presencia, Estados de Escritura y Recibos
- Falta por completo `SendChatAction` (`typing`, `recording_audio`, `uploading`) y estado `online`/`last_seen`. En Telegram falta suscribirse a `UpdateReadHistoryOutbox` / `UpdateReadChannelOutbox`. En ambos falta detalle de recibos por miembro en grupos y **marcar chat como no leído**.

#### 8. Organización de Chats y Búsqueda
- Falta menú contextual en la lista de chats: **Archivar**, **Silenciar** (8h / 1 semana / siempre), **Fijar chat arriba**, **Marcar no leído**, **Vaciar/Eliminar chat**.
- Faltan **carpetas personalizadas** (`DialogFilters` en Telegram) y chips rápidos (`No leídos`, `Grupos`, `Canales`).
- En búsqueda: escapar sintaxis FTS5, añadir filtros (chat/proveedor/remitente/fecha), **búsqueda dentro del chat activo**, arreglar `state.isSearching` y hacer scroll+resaltado al mensaje al clicar un resultado.

#### 9. Grupos, Canales, Comunidades y Foros
- Corregir `LeaveGroup` para miembros no-admin (`B11`).
- Añadir creación de grupos/canales, edición de título/descripción/avatar, enlaces de invitación (`get`/`revoke`/`join`), permisos/ban/mute y eventos live de cambios de miembros.
- **Telegram:** CRUD de temas de foro (`channels.createForumTopic`, editar, cerrar, fijar, borrar) y comentarios de canal (hilo de discusión vinculado).
- **WhatsApp:** soporte de Canales/Newsletters (`@newsletter`) y jerarquía de Comunidades.

#### 10. Borradores, Programados, Silenciosos y Temporales
- **Borradores:** persistir texto no enviado por conversación en SQLite (y sincronizar `messages.saveDraft` en Telegram).
- **Mensajes programados y silenciosos:** nativos en Telegram (`schedule_date`, `silent`); opcionalmente scheduler local en `conduitd` para WhatsApp.
- **Mensajes temporales:** `DisappearingTimer` (24h/7d/90d) en WA y `messages.setHistoryTTL` en TG.

#### 11. Bots, Teclados Interactivos y Mini Apps
- Arreglar `quick_reply` en Telegram (`B12`) y `ButtonsMessage` descartados en WhatsApp (`B14`).
- Añadir menú de comandos `/`, autocompletado, bots inline (`@bot`), `ListMessage`/`InteractiveMessage` (WA) y evaluación de Web Apps / Mini Apps (TG).

#### 12. Autenticación, Multi-Cuenta, Perfil y Privacidad
- Añadir RPC interactivo `SubmitAuthStep` para soportar `LOGIN_FLOW_PHONE_CODE` (`PairPhone` WA / `AuthSendCode` TG) y contraseña 2FA sin reiniciar conexión.
- Migrar `accounts.credentials` al **keyring del SO** (`B1`) y aislar `account_id` en todo `PluginService` y `session-<accountID>.db` de WA (`B2`).
- Añadir edición de perfil propio (nombre/bio/avatar), bloqueo/desbloqueo de contactos y ajustes de privacidad (confirmación de lectura, última vez).

#### 13. Estados / Historias (WhatsApp Status & Telegram Stories)
- Telegram expone `stories.*` en MTProto y `whatsmeow` tiene soporte experimental de Status. Dejar como **P3** (solo lectura/publicación opcional en pestaña separada para no sobrecargar la lista de chats).

#### 14. Llamadas de Voz y Video — Viabilidad Real
- **Límite técnico explícito:** ni `whatsmeow` ni `gotd/td` incluyen motor de media VoIP/WebRTC para WhatsApp/Telegram. Hacer llamadas reales exigiría bibliotecas externas pesadas o clientes oficiales (complejidad **XL**, fuera de alcance inmediato).
- **Sí viable ahora (complejidad `S`):** capturar y mostrar **eventos/registros de llamadas** (`*events.CallOffer/*CallTerminate` en WA y `MessageActionPhoneCall`/`UpdatePhoneCall` en TG) en el historial del chat, con notificación de llamada entrante/perdida.

#### 15. Experiencia Desktop (Tauri) y Mantenibilidad GUI
- Implementar **System Tray** (`minimize_to_tray`), **badge de no leídos** (`show_unread_badge`), `start_minimized`, `hardware_acceleration`, internacionalización (`language`) y zona horaria (`timezone`).
- Atajos de teclado globales (`Ctrl+K` switcher, `Ctrl+F` búsqueda en chat, `Ctrl+1..9` cuentas, `Alt+↑/↓` chats, `Ctrl+B/I/K` formato).
- **Modularización de `gui/src/app.js` (6,891 LOC):** dividir en módulos ES nativos bajo `gui/src/js/` manteniendo compatibilidad zero-bundler en Tauri y compatibilidad con `gui/test/dom-harness.js`.

---

## 5. Especificación Técnica para el Desarrollo (Diseño por Capas)

### 5.1 Cambios de Contrato en `sdk/proto/conduit.proto` y `sdk/pluginsdk`

> **Estrategia de compatibilidad:** añadir campos opcionales y nuevos RPCs es *backwards-compatible* en Protobuf, pero los cambios de semántica multi-cuenta (`account_id`) o nuevos métodos en `PluginService` deben versionarse ordenadamente (constantes de capacidad en `pluginsdk.go` + bump `sdk/v0.5.0`, evaluando mantener `ProtocolVersion = 1` con fallbacks `Unimplemented` hasta una futura `v2` rompiente).

**Nuevas constantes de capacidad en `sdk/pluginsdk/pluginsdk.go`:**
`CapabilityReactions`, `CapabilityReplies`, `CapabilityPolls`, `CapabilityPollCreate`, `CapabilityButtons`, `CapabilityEdit`, `CapabilityDelete`, `CapabilityPin`, `CapabilityForward`, `CapabilityTyping`, `CapabilityPresence`, `CapabilityReadReceipts`, `CapabilityMedia`, `CapabilityVoice`, `CapabilityStickers`, `CapabilityLocations`, `CapabilityContacts`, `CapabilityForumTopics`, `CapabilityForumAdmin`, `CapabilityFolders`, `CapabilityDrafts`, `CapabilityScheduled`, `CapabilityChatState` (archive/mute/pin chat), `CapabilityDisappearing`, `CapabilityAuthInteractive`.

**Nuevos RPCs propuestos (`ConduitService` y `PluginService`):**

| RPC | Servicio(s) | Propósito |
|---|---|---|
| `SendPoll` | Conduit + Plugin | Crear encuesta/quiz (`question`, `options[]`, `selectable_count`, `is_anonymous`, `is_quiz`, `correct_option_ids[]`, `explanation`, `close_period_sec`, `allow_retract`, `hide_results_until_close`, `shuffle_options`, `reply_to_*`) |
| `ClosePoll` | Conduit + Plugin | Cerrar encuesta existente (solo creador/admin) |
| `GetPollVoters` | Conduit + Plugin | Listar votantes por opción (`message_id`, `option_id`, `offset`, `limit`) |
| `ForwardMessage` | Conduit + Plugin | Reenvío nativo (`message_ids[]`, `target_conversation_id`, `drop_author`, `silent`) |
| `SendChatAction` | Conduit + Plugin | Emitir `typing`, `recording_audio`, `uploading_photo`, `uploading_document`, `cancel` |
| `UpdateConversationState` | Conduit + Plugin | `archived`, `muted_until_unix`, `pinned`, `unread_marked`, `disappearing_ttl_sec` |
| `DeleteConversation` / `ClearConversation` | Conduit + Plugin | Eliminar o vaciar historial (`for_everyone`) |
| `CreateGroup` / `UpdateGroupInfo` | Conduit + Plugin | Crear grupo/canal y editar `title`, `description`, `avatar_path`, permisos |
| `ManageInviteLink` | Conduit + Plugin | `get`, `revoke`, `join` enlace de invitación |
| `ManageForumTopic` | Conduit + Plugin | `create`, `edit`, `close`, `reopen`, `pin`, `delete` tema de foro |
| `BlockContact` | Conduit + Plugin | Bloquear / desbloquear contacto |
| `SaveDraft` / `ClearDraft` | Conduit + Plugin | Borrador por conversación (sync nube en TG) |
| `ListScheduledMessages` / `CancelScheduledMessage` | Conduit + Plugin | Gestión de mensajes programados |
| `ListFolders` / `UpdateFolder` | Conduit + Plugin | Carpetas / `DialogFilters` |
| `SubmitAuthStep` | Conduit + Plugin | Paso interactivo para código SMS/app (`PHONE_CODE`) o 2FA |
| `UpdateOwnProfile` | Conduit + Plugin | Editar nombre, bio y avatar propio |

**Extensiones a mensajes existentes:**
- Añadir `string account_id` a `PluginEvent` y a todos los `*Request` de `PluginService` que hoy no lo tienen (`Disconnect`, `SendOutgoingMessage`, `StreamIncomingEvents`, `SyncChatHistory`, `SendReaction`, `SendVote`, `ClickButton`, `EditMessage`, `DeleteMessage`, `PinMessage`, `MarkRead`, `DownloadMedia`).
- **`ProtoPoll`**: añadir `string poll_id`, `bool is_anonymous`, `bool allow_multiple`, `bool allow_retract`, `bool hide_results_until_close`, `bool shuffle_options`, `repeated string correct_option_ids`, `string explanation`, `int64 close_at_unix`, `bool creator_is_me`. En `ProtoPollOption`: añadir `bytes raw_id`, `string media_ref`.
- **`ProtoReaction`**: soportar `custom_emoji_id`. **`PluginReactionRequest`**: añadir `bool from_me`, `string participant_id`.
- **`DeleteMessageRequest` / `PluginDeleteMessageRequest`**: añadir `bool for_everyone`, `string participant_id`.
- **`PinMessageRequest` / `PluginPinMessageRequest`**: añadir `int32 duration_seconds`, `bool silent`, `bool both_sides`.
- **`ProtoAttachment`**: añadir `int32 width`, `int32 height`, `int32 duration_seconds`, `bytes waveform`, `string thumbnail_path`, `bool is_voice_note`, `bool is_video_note`, `bool is_sticker`, `bool is_gif`, `bool view_once`, `bool spoiler`, `string album_id`.
- **`SendMessageRequest` / `OutgoingMessageRequest`**: añadir `ProtoLocation location`, `ProtoSharedContact shared_contact`, `repeated ProtoTextEntity entities`, `bool silent`, `int64 schedule_at_unix`, `bool disable_link_preview`, `bool view_once`, `string quote_text`.
- **`ProtoMessage`**: añadir `ProtoForwardInfo forward_info`, `repeated ProtoTextEntity entities`, `bool is_starred`, `string album_id`, `string call_event_summary`.
- **`EventEnvelope`**: añadir variantes tipadas `TypingEvent`, `PresenceEvent`, `ConversationUpdatedEvent`, `ConversationDeletedEvent`, `AuthStepRequiredEvent`, `PollVotersEvent`.

---

### 5.2 Evolución de `core` y Base de Datos SQLite

1. **Integridad:** activar `PRAGMA foreign_keys = ON` en `pkg/storage/sqlite.go`; en `DeleteMessage` borrar archivos locales de adjuntos si no hay otras referencias y recalcular `conversations.last_message_at`.
2. **Seguridad (`B1`):** cablear `pkg/keyring/manager.go` para guardar secretos (`api_hash`, `bot_token`, `user_token`, `password`) con fallback explícito y documentado en entornos headless sin Secret Service (ej. cifrado local con clave protegida o advertencia en `GetStatus`).
3. **Migración de encuestas (fin del metadata-clobbering `B5`):**
   ```sql
   CREATE TABLE IF NOT EXISTS polls (
     message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
     remote_poll_id TEXT,
     question TEXT NOT NULL,
     selectable_count INTEGER NOT NULL DEFAULT 1,
     is_closed INTEGER NOT NULL DEFAULT 0,
     is_quiz INTEGER NOT NULL DEFAULT 0,
     is_anonymous INTEGER NOT NULL DEFAULT 1,
     allow_retract INTEGER NOT NULL DEFAULT 1,
     hide_results_until_close INTEGER NOT NULL DEFAULT 0,
     shuffle_options INTEGER NOT NULL DEFAULT 0,
     explanation TEXT NOT NULL DEFAULT '',
     close_at INTEGER,
     total_votes INTEGER NOT NULL DEFAULT 0,
     creator_is_me INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE IF NOT EXISTS poll_options (
     message_id TEXT NOT NULL REFERENCES polls(message_id) ON DELETE CASCADE,
     option_id TEXT NOT NULL,
     raw_id BLOB,
     position INTEGER NOT NULL,
     text TEXT NOT NULL,
     vote_count INTEGER NOT NULL DEFAULT 0,
     is_correct INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (message_id, option_id)
   );
   CREATE TABLE IF NOT EXISTS poll_votes (
     message_id TEXT NOT NULL,
     option_id TEXT NOT NULL,
     voter_remote_id TEXT NOT NULL,
     voter_name TEXT NOT NULL DEFAULT '',
     voted_at INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (message_id, option_id, voter_remote_id),
     FOREIGN KEY (message_id, option_id) REFERENCES poll_options(message_id, option_id) ON DELETE CASCADE
   );
   ```
   Además, en `UpdateMessageMetadata`, usar `json_patch` o merge en Go (nunca sobrescribir el objeto JSON completo).
4. **Nuevas tablas y columnas:**
   - `conversations`: añadir `archived_at INTEGER`, `muted_until INTEGER`, `pinned_at INTEGER`, `disappearing_ttl INTEGER DEFAULT 0`, `unread_marked INTEGER NOT NULL DEFAULT 0`.
   - `drafts(conversation_id PRIMARY KEY, body TEXT, reply_to_message_id TEXT, updated_at INTEGER)`.
   - `scheduled_messages(id PRIMARY KEY, conversation_id, channel_id, payload_json, schedule_at INTEGER, status, remote_scheduled_id, error)`.
   - `folders(id PRIMARY KEY, provider, account_id, remote_id, title, position, filter_json)`.
   - `blocked_contacts(provider, account_id, remote_id, blocked_at, PRIMARY KEY (provider, account_id, remote_id))`.
   - `messages`: añadir `is_starred INTEGER DEFAULT 0`, `album_id TEXT`, `forward_json TEXT`, `entities_json TEXT`.
5. **Enrutamiento multi-cuenta:** indexar instancias/sesiones de plugin por `(provider, account_id)` o propagar `account_id` en cada RPC.
6. **Búsqueda FTS5:** sanitizador de query (escapar comillas/operadores), soporte de filtros (`conversation_id`, `provider`, `sender`, `since_unix`, `until_unix`, `has_media`) e hidratación de `ProtoMessage` completo.
7. **Hot-toggle de plugins (`B16`):** `TogglePlugin(false)` llama `pluginMgr.StopPlugin(id)` y marca cuentas como desconectadas; `TogglePlugin(true)` llama `LaunchDiscovered`.
8. **`LeaveGroup` (`B11`):** separar `resolveGroupMemberSelfTarget` (cualquier miembro puede salir) de `resolveGroupAdminTarget` (exige `owner`/`admin`).
9. **Limpieza de caché de medios:** rutina periódica en `conduitd` respetando `attachments.expires_at` / tamaño máximo configurable.

---

### 5.3 Evolución de los Plugins

#### `conduit-plugin-whatsapp` (`go.mau.fi/whatsmeow`)
- **Multi-cuenta:** cambiar path a `~/.local/share/conduit/whatsapp/session-<sanitizedAccountID>.db` (manteniendo migración desde `session.db` para la primera cuenta).
- **Encuestas:** crear tabla local `conduit_wa_polls(msg_id, chat_jid, sender_jid, is_from_me, question, options_json, selectable_count)` en el SQLite de la sesión para sobrevivir reinicios (`B7`); usar `client.BuildPollCreation` + `SendMessage` para `SendPoll`; corregir `IsFromMe` en `BuildPollVote` y emitir `message.poll_update` inmediato tras votar; registrar errores de `DecryptPollVote` y popular `voters` + `chosen`.
- **Auth & reconexión:** devolver `Pairing: true` en `ConnectResponse`; manejar `timeout`/`error`/`success` en `qrChan`; añadir `client.PairPhone` para `PHONE_CODE`; escuchar `StreamReplaced`, `TemporaryBan`, `ClientOutdated`.
- **Paridad de mensajería:** `BuildReaction` con `from_me`/`participant_id`; `BuildRevoke` con `sender` para admin revoke; `BuildEdit` para captions de media; `SendChatPresence` + `*events.ChatPresence` + `*events.Presence`; `HistorySync` completo (media/reacciones/ediciones/borrados/replies/ubicaciones/contactos); arreglar `ButtonsMessage` (`B14`) y añadir `ListMessage`/`InteractiveMessage`; `StickerMessage` (`image/webp`), `VideoMessage{GifPlayback:true}`, `PtvMessage` (video notes), `AlbumMessage`, `IsViewOnce`, `LocationMessage`/`LiveLocationMessage`/`ContactMessage` salientes, `EventMessage`.
- **Estado de chats, grupos y canales:** `AppState` (`Archive`, `Mute`, `Pin`, `MarkChatAsRead`, `Star`, `DeleteChat`, `ClearChat`), `DisappearingTimer`, `CreateGroup`, `SetGroupName`/`Topic`/`Photo`, `GetGroupInviteLink`/`RevokeGroupInviteLink`, `JoinGroupWithLink`, `*events.GroupInfo`, `*events.Picture` (invalidar `avatarCache`), `Newsletter*` (`@newsletter`) y jerarquía de Comunidades.
- **Llamadas (log):** escuchar `*events.CallOffer`, `*events.CallTerminate` para registrar llamadas perdidas/entrantes.

#### `conduit-plugin-telegram` (`github.com/gotd/td`)
- **Bugs P0 inmediatos:**
  - `DeleteMessage` (`B3`): despachar `ChannelsDeleteMessages` para supergrupos/canales/foros y `MessagesDeleteMessages` para DMs/grupos básicos.
  - `SendVote` & `handlePollUpdate` (`B8`): almacenar `raw_id = ans.Option` (bytes) en lugar de `strconv.Itoa(idx)`; mantener tabla/caché persistente `PollID → Poll` (en archivo por cuenta o SQLite); rellenar `ChatJid` y `TopMsgID` desde `u.Peer`; emitir `r.Correct` y `Results.Solution` en quizzes; soportar `UpdateMessagePollVote` y `messages.getPollVotes`.
  - `ClickButton` (`B12`): para botones `quick_reply`, enviar el texto con `MessagesSendMessage` en lugar de `MessagesGetBotCallbackAnswer`.
  - `publishUnreadDialogs` (`B10`): indexar `byID` por `(peerKey, msgID)`.
  - `SyncChatHistory` (`B10`): llamar `rememberEntities(users, chats)`.
- **Confiabilidad MTProto:** integrar `gotd/td/telegram/updates.Manager` para recuperación de gaps (`UpdatesTooLong` → `updates.getDifference`) y loop de reconexión con backoff si `client.Run` cae.
- **Encuestas completas:** `inputMediaPoll` + `messages.sendMedia` (`SendPoll`), `messages.editMessage` con `Poll.Closed: true` (`ClosePoll`), `messages.getPollResults` / `messages.getPollVotes`.
- **Recibos, pins, presencia y avatares:** registrar `UpdateReadHistoryOutbox`, `UpdateReadChannelOutbox`, `UpdateReadChannelDiscussion*`, `UpdatePinnedMessages`, `UpdatePinnedChannelMessages`, `UpdateUserTyping`/`ChatUserTyping`/`ChannelUserTyping`, `UpdateUserStatus`, `MessagesSetTyping`; implementar descarga/caché de fotos de perfil (`AvatarUrl`).
- **Paridad de mensajería y organización:** `MessagesSendMultiMedia` (álbumes) y `msg.GroupedID`, `MessagesForwardMessages` y `msg.FwdFrom`, `msg.Entities` (bold/italic/underline/strike/code/pre/blockquote/expandable/spoiler/mention), `TTLSeconds` y `Spoiler`, `DocumentAttributeSticker` (`.webp`/`.tgs`/`.webm`), `DocumentAttributeVideo.RoundMessage`, `MessagesSaveDraft`/`UpdateDraftMessage`, `ScheduleDate`/`Silent`, `MessagesGetDialogFilters`/`UpdateDialogFilter`, `MessagesSetHistoryTTL`, `ChannelsCreateForumTopic`/Edit/Close/Pin/Delete, `MessageMediaGeo`/`GeoLive`/`Contact` salientes, `AuthSendCode` (`PHONE_CODE`), `ContactsBlock`, `AccountUpdateProfile`, `MessageActionPhoneCall` (log).

---

### 5.4 Evolución de `gui` (Tauri v2 + Renderer)

1. **Modularización sin bundler de `gui/src/app.js`:** dividir progresivamente en módulos ES nativos (`gui/src/js/{state,api,events,conversations,messages,polls,composer,media,groups,settings,shortcuts}.js`) manteniendo `frontendDist: "../src"` y actualizando `gui/test/dom-harness.js`.
2. **Rust Tauri (`gui/src-tauri/src/`):**
   - `local_media.rs`: soportar `Range` (`206 Partial Content`) y streaming por chunks para eliminar el límite de 64 MiB.
   - `tray.rs` (nuevo): System Tray (`minimize_to_tray`), menú rápido y `show_unread_badge` en dock/tray.
   - `main.rs`: respetar `start_minimized` y `hardware_acceleration` (`WEBKIT_DISABLE_COMPOSITING_MODE` cuando aplique en Linux).
3. **Componentes UI clave a agregar:**
   - **Modal creador de encuestas** (pregunta, 2–12 opciones reordenables, múltiple, anónima/visible, modo quiz + respuesta correcta + explicación, cierre automático) + **Modal de votantes** + botón **Cerrar encuesta**.
   - **Menú contextual de chat** (Archivar, Silenciar 8h/1s/Siempre, Fijar, Marcar no leído, Vaciar/Eliminar).
   - **Menú contextual / barra de mensaje mejorada** (Copiar, Reenviar nativo, Destacar, Selección múltiple, Borrar para mí / para todos, Picker completo de reacciones, Popover de reactores).
   - **Compositor enriquecido** (barra de formato, `@menciones`, comandos `/`, selector de sticker/GIF, botón de ubicación/contacto, borrador persistente por chat, menú de envío silencioso / programado, toggle View-Once).
   - **Barra de búsqueda dentro del chat** (`Ctrl+F`) con navegación anterior/siguiente y resaltado.
   - **Indicadores live** de `"escribiendo…"`, `"grabando audio…"`, `"en línea / última vez"` y **panel de múltiples pines**.

---

## 6. Roadmap de Desarrollo por Fases (Epics Ejecutables)

### Fase 0 — Estabilización, Seguridad y Bugs Críticos (`P0`, sin bump de proto salvo `B13`/`B2` base)
- **Objetivo:** dejar el producto actual sólido, seguro y sin funciones rotas antes de añadir features grandes.
- **Tickets:**
  1. `core`: activar `PRAGMA foreign_keys = ON` + limpieza de adjuntos y recálculo de `last_message_at` al borrar (`B4`).
  2. `core`: cablear `pkg/keyring/manager.go` para proteger `accounts.credentials` (`B1`).
  3. `core` + `gui`: habilitar `LeaveGroup` para miembros no-admin (`B11`).
  4. `core`: corregir `RemoveAllReactionsBySender` (`B13`), `FindMessageByID` (`sender_remote_id`), `GetPinnedMessagesByConversation` (`B15`), escaping FTS5 (`B18`) y hot-toggle en `TogglePlugin` (`B16`).
  5. `conduit-plugin-telegram`: corregir `DeleteMessage` con `ChannelsDeleteMessages` (`B3`), `ClickButton` para `quick_reply` (`B12`), `byID` en `publishUnreadDialogs` y `rememberEntities` en `SyncChatHistory` (`B10`), añadir `updates.Manager` y reconexión.
  6. `conduit-plugin-whatsapp`: corregir `Pairing: true` y manejo completo de `qrChan`, extracción de texto en `ButtonsMessage` (`B14`), y `IsFromMe` en creación de encuesta.
  7. `gui`: corregir `renderAccountsPills()` → `renderAccountsSidebar()` (`B9`), eliminar listeners duplicados (`B17`), activar `state.isSearching` + scroll al mensaje (`B18`), arreglar `btn-open-map`, `#daemon-status-indicator` y textos obsoletos de `"Electron"` (`B19`).
  8. `docs`: actualizar `ARCHITECTURE.md` y `NIXOS.md` de Electron a Tauri v2.
- **Verificación:** `go test ./...` en los 4 módulos + `cd gui && npm test` + `cargo test` + tests de regresión nuevos para cada bug `B1`–`B19`.

### Fase 1 — Encuestas Completas (Polls 2.0) End-to-End (`P0`/`P1`)
- **Dependencias:** bump de `sdk` (`v0.5.0`) con `SendPoll`, `ClosePoll`, `GetPollVoters` y campos extendidos de `ProtoPoll`/`ProtoPollOption`.
- **Tickets:**
  1. `sdk`: proto + constantes `CapabilityPollCreate`, regen stubs Go/Rust.
  2. `core`: tablas normalizadas `polls`, `poll_options`, `poll_votes` (fin del clobbering `B5`); RPCs `SendPoll`, `ClosePoll`, `GetPollVoters`.
  3. `conduit-plugin-whatsapp`: tabla persistente `conduit_wa_polls` en SQLite de sesión (`B7`), `BuildPollCreation`, fix `IsFromMe` en `BuildPollVote`, emisión de `message.poll_update` local y población de votantes.
  4. `conduit-plugin-telegram`: `raw_id = ans.Option` bytes, caché persistente `PollID → Poll` (`B8`), `u.Peer`/`u.TopMsgID`, `inputMediaPoll` + `messages.sendMedia`, `messages.editMessage` (cierre), `messages.getPollVotes`, campos quiz (`correct_option`, `explanation`, `close_at`).
  5. `gui`: fix opción múltiple y bloqueo de encuestas cerradas (`B6`), modal **Crear Encuesta/Quiz**, modal **Ver Votantes**, botón **Cerrar Encuesta**, soporte de retractar voto y temporizador.
- **Verificación:** tests unitarios de migración SQLite + rondas reales de crear/votar múltiple/retractar/ver votantes/cerrar en WA y TG + tests DOM `gui/test/polls.test.js`.

### Fase 2 — Paridad Esencial de Mensajería y Presencia (`P1`)
- **Dependencias:** `sdk` con `ForwardMessage`, `SendChatAction`, `account_id` multi-cuenta (`B2`), `PluginReactionRequest.{from_me,participant_id}`, `DeleteMessageRequest.for_everyone`, `TypingEvent`/`PresenceEvent`.
- **Tickets:**
  1. Multi-cuenta real: propagar `account_id` en `PluginService`/`PluginEvent` y usar `session-<accountID>.db` en WhatsApp (`B2`).
  2. Recibos salientes y pins en vivo en Telegram (`UpdateReadHistoryOutbox`/`ChannelOutbox`, `UpdatePinnedMessages`/`ChannelMessages`, `AvatarUrl`, `B20`).
  3. Reenvío nativo (`ForwardMessage`) con etiqueta `Reenviado` y soporte de reenvío para encuestas/ubicaciones/contactos.
  4. Reacciones completas (picker de todos los emojis, popover de reactores, `CustomEmoji` TG, `from_me`/`participant_id` WA).
  5. Borrado `"Para mí"` / `"Para todos"` + admin revoke en grupos WA; botón Copiar y selección múltiple (bulk).
  6. Presencia y typing (`SendChatPresence`/`MessagesSetTyping`, online/última vez).
  7. Borradores locales en SQLite + `messages.saveDraft` en Telegram.
- **Verificación:** pruebas multi-cuenta simultáneas, verificación E2E de ticks salientes en TG, typing bidireccional y reenvío nativo en ambos canales.

### Fase 3 — Organización de Chats, Búsqueda Avanzada y Desktop Polish (`P1`/`P2`)
- **Tickets:**
  1. `sdk` + `core`: `UpdateConversationState` (`archived`, `muted_until`, `pinned`, `unread_marked`, `disappearing_ttl`), `DeleteConversation`/`ClearConversation`, `ListFolders`/`UpdateFolder` (`DialogFilters` TG), búsqueda global filtrada.
  2. Plugins: `AppState` WA (`Archive`, `Mute`, `Pin`, `MarkChatAsRead`, `Star`, `DeleteChat`, `ClearChat`, `DisappearingTimer`) y TG (`DialogFilters`, `NotifySettings`, `UpdateDialogPinned`, `MarkDialogUnread`, `deleteHistory`, `setHistoryTTL`).
  3. `gui`: menú contextual de chat, filtros rápidos, carpetas TG, búsqueda **dentro del chat** (`Ctrl+F`), modularización inicial de `app.js` en `gui/src/js/`.
  4. Tauri (`src-tauri`): System Tray (`minimize_to_tray`), `show_unread_badge`, `start_minimized`, `hardware_acceleration`, cableado de `language` (i18n) y `timezone`, atajos de teclado (`Ctrl+K`, `Ctrl+1..9`, `Alt+↑/↓`).
- **Verificación:** pruebas de persistencia/sync bidireccional de archive/mute/pin/carpetas + tests de shortcuts y smoke test Tauri.

### Fase 4 — Formato Enriquecido y Multimedia Avanzada (`P1`/`P2`)
- **Tickets:**
  1. `sdk` + `core`: `ProtoTextEntity`, metadatos ricos en `ProtoAttachment`, `album_id`, `view_once`, `spoiler`, rutina de limpieza de caché (`expires_at`).
  2. Tauri: `HTTP Range` y streaming en `local_media.rs` (eliminar tope de 64 MiB).
  3. Plugins + GUI: parser/renderizador Markdown + `Entities` TG (bold, italic, underline, strike, code, pre, blockquote expandible, spoiler, `@menciones`), barra de formato del compositor.
  4. Álbumes (`MessagesSendMultiMedia` / `GroupedID` / `AlbumMessage` + grid en burbuja).
  5. Notas de voz con forma de onda y duración real (`played` receipt), stickers (envío + `.tgs`/`.webm`), GIF picker + envío nativo, video notas circulares, View-Once/TTL y spoiler multimedia.
  6. Ubicaciones salientes (estática/live) y tarjetas de contacto salientes + acciones en tarjetas recibidas.
- **Verificación:** round-trip de formato/menciones/spoilers, álbum de 4 fotos, nota de voz con waveform real, reproducción de video >64 MiB con seek.

### Fase 5 — Grupos, Foros, Canales, Bots y Programación (`P2`)
- **Tickets:**
  1. Grupos completos: `CreateGroup`, `UpdateGroupInfo`, `ManageInviteLink`, permisos/ban/mute, eventos live (`GroupInfo`, `ChatParticipants`).
  2. Telegram Foros: CRUD de temas (`create`, `edit`, `close`, `reopen`, `pin`, `delete`) y comentarios de canal.
  3. Bots y productividad: comandos `/`, autocompletado, bots inline (`@bot`), `ListMessage`/`InteractiveMessage` (WA), mensajes silenciosos y **mensajes programados** (`schedule_date` en TG + scheduler opcional en `conduitd`).
  4. Auth interactiva (`SubmitAuthStep` para `PHONE_CODE` y 2FA), edición de perfil propio y bloqueo de contactos (`BlockContact`).
- **Verificación:** pruebas de creación/edición de grupo y tema de foro, link de invitación, bloqueo, envío programado y flujo de login por teléfono.

### Fase 6 — Ecosistema Extendido (`P3`)
- **Tickets:**
  1. WhatsApp Newsletters/Channels (`@newsletter`) y jerarquía de Comunidades.
  2. WhatsApp Group Events y RSVPs (`EventMessage`).
  3. Registro de llamadas entrantes/perdidas (`*events.Call*` WA, `MessageActionPhoneCall` TG).
  4. Estados / Historias (`Status` WA experimental, `stories.*` TG) en vista separada.
  5. Evaluación de Telegram Mini Apps (`WebView`) dentro de Tauri con aislamiento `subframe-media-guard`.

---

## 7. Resumen de Comandos de Verificación del Ecosistema

```bash
# 1. SDK
cd /home/cestila/workspace/Personales/conduit/ConduitOmniChat/sdk && go test ./...

# 2. Core (conduitd)
cd /home/cestila/workspace/Personales/conduit/ConduitOmniChat/core && go test ./...

# 3. Plugin WhatsApp
cd /home/cestila/workspace/Personales/conduit/conduit-plugin-whatsapp && go test ./...

# 4. Plugin Telegram
cd /home/cestila/workspace/Personales/conduit/conduit-plugin-telegram && go test ./...

# 5. GUI — Tests JS (Node.js DOM/contract harness)
cd /home/cestila/workspace/Personales/conduit/ConduitOmniChat/gui && npm test

# 6. GUI — Tests Rust (Tauri v2 shell)
cd /home/cestila/workspace/Personales/conduit/ConduitOmniChat && cargo test --manifest-path gui/src-tauri/Cargo.toml

# 7. Smoke tests de ventana Tauri (si hay entorno gráfico / conduitd)
# CONDUIT_SMOKE=1  -> verifica MediaRecorder / micrófono
# CONDUIT_PARITY=1 -> verifica paridad live contra conduitd
```
