# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Every pull request with a user-visible change adds an entry under
**[Unreleased]**; a release moves those entries under its version.

This repository ships two versioned artifacts: the application (`conduitd`
and the desktop app, tags `vX.Y.Z`) and the plugin SDK Go module
(`github.com/cestila/ConduitOmniChat/sdk`, tags `sdk/vX.Y.Z`). SDK changes are
listed under an **SDK** heading inside each version.

## [Unreleased]

## [1.0.7] - 2026-12-24

### Added

- Favorite cross-provider stickers: new **Stickers** tab inside the emoji panel (`#emoji-panel`) with search by name/tags, most-used-first ordering (`use_count DESC, last_used_at DESC, created_at DESC`), persistent SHA-256 deduplicated storage in `~/.local/share/conduit/stickers`, hover delete, and ★ favorite button on sticker attachments in chat.

### Fixed

- Reaction sender names: resolve contact names (`Tú` for `me`/`YO`, strip WhatsApp `:device` suffixes, and look up `contact_channels` → `contacts` → phone → group participants) across history hydration, live events, and `SendReaction` instead of displaying raw IDs.

## [1.0.6] - 2026-12-24

### Added

- Lightbox image zoom & pan: `-` / `100%` / `+` toolbar controls (shown only for images, `100%`–`500%`, step `25%`), mouse wheel zoom, double-click `1x`/`2x` toggle, click-and-drag panning when zoomed, keyboard shortcuts (`+`/`=`, `-`, `0`), and automatic reset on item switch or close.

### Fixed

- FLAC & large media playback: add `.flac` (`audio/flac`) and missing audio/video/image MIME extensions, normalize `audio/x-flac` → `audio/flac`, auto-grant cached `local_path` entries from RPC responses and event stream payloads (fixing previously sent files outside the media dir returning `404` after restart), and stream local media over a token-gated loopback HTTP server (`127.0.0.1:0`) with chunked `Range`/`206 Partial Content`, `HEAD`, and CORS support.
- YouTube embeds (Error 500 / Error 153): serve a loopback HTML wrapper (`/{token}/embed/youtube/<id>`) with `Referrer-Policy: strict-origin-when-cross-origin` and `origin=http://127.0.0.1:<port>`, add `referrerpolicy="strict-origin-when-cross-origin"` to lightbox iframes, and also match `m.youtube.com`, `music.youtube.com`, and `youtube.com/live/<id>`.

## [1.0.5] - 2026-12-23

### Fixed

- Audio/video playback: serve CORS headers and `OPTIONS` preflight on `local-media://`, register `local-media` as CORS-enabled on WebKitGTK's `SecurityManager`, hydrate `local-media://` audio (and videos on error) to `blob:` URLs via a bounded 64-entry LRU cache to bypass WebKitGTK's `isProtocolAllowed` restriction, enable `bundle.linux.appimage.bundleMediaFramework`, switch Nix expressions to `pkgs.gst_all_1.gstreamer.out`, and export `GST_PLUGIN_PATH_1_0` and `GST_REGISTRY_FORK=no` in `conduit-gui-tauri-bin`.
- File picker dialog (`pickFiles` / `saveAttachmentAs`): switch `tauri-plugin-dialog` to `xdg-portal` on Linux (using `org.freedesktop.portal.FileChooser` with `zenity` fallback) to avoid the GTK3 `FileChooser` abort inside the AppImage.
- Clipboard paste (`Ctrl+V`): extract files from both `dataTransfer.files` and `dataTransfer.items` (on paste and drop) and add the `conduit:readClipboardMedia` native fallback (`wl-paste` / `xclip`) for WebKitGTK environments that strip in-memory images from DOM paste events.

## [1.0.4] - 2026-12-22

### Fixed

- Audio player: downsample provider waveforms longer than 32 bars (e.g., 64-sample WhatsApp/Telegram voice notes) and constrain `.media-audio-card` / `.audio-waveform-track` so bars never overflow outside the message bubble.
- Audio playback: strip codec parameters from `<source type>` (e.g., `audio/ogg; codecs=opus` → `audio/ogg`) for WebKitGTK/GStreamer compatibility, keep the play icon (and show an error notice) if `audio.play()` rejects, and export `GST_PLUGIN_SYSTEM_PATH_1_0` (including `tauriGstPluginPath` and `/usr/lib64/gstreamer-1.0`) in Nix `conduit-gui-tauri-bin`'s `profile` so the precompiled AppImage finds Ogg/Opus/PipeWire/PulseAudio GStreamer plugins.

## [1.0.3] - 2026-12-22

### Fixed

- Poll voters modal: show a single "Ver votantes" button per poll in the footer
  (hidden on anonymous polls) that displays voters grouped by each option with
  vote counts, closing cleanly on backdrop click or `Escape`.
- Core `GetPollVoters` and GUI voter list now resolve raw provider IDs (WhatsApp
  JIDs/LIDs/phone numbers, Telegram `u<id>`, and `"me"`) to saved Conduit
  contact names (or group participant names) and `"Tú"` for own votes.

## [1.0.2] - 2026-12-22

### Fixed

- Desktop shell (`conduit-shell`): stop holding the global `stdout`/`stderr` locks in `daemon::spawn_log_reader` while waiting for `conduitd` output; holding those locks permanently deadlocked startup event-stream initialization (`println!`) and the `conduit-grpc` runtime (`eprintln!`), freezing conversation switching, poll creation, and all subsequent gRPC calls whenever `conduitd` ran as a sidecar.

## [1.0.1] - 2026-12-22

### Fixed

- Release workflow (`release.yml`): install `protoc` (`v29.3`) on `windows-latest` so `conduit-shell`'s `build.rs` can compile `sdk/proto/conduit.proto` when building the Windows NSIS bundle.
- Release workflow (`release.yml`): add an explicit `if:` condition on `nix-hashes` so it runs whenever `goreleaser` and `publish-desktop` succeed instead of being skipped if an upstream job failed.

## [1.0.0] - 2026-12-22

### Added

- Migrated the desktop shell from Electron to Tauri v2 (`conduit-shell`) with
  signed updater backend support, system tray integration (degrading gracefully
  when the Linux tray library is missing), HTTP Range streaming for local media
  (>64 MiB), and sandboxed Mini Apps.
- Account credentials (`api_hash`, 2FA passwords and other secrets) are stored
  in the operating system's keyring instead of plaintext SQLite when a keyring
  is available, with automatic startup migration and rollback compensation if
  SQLite writes fail.
- Polls 2.0: create polls and quizzes (multiple choice, anonymous, retract,
  hide results until close, timer, quiz answer and explanation), close your own
  polls, and see who voted each option. Polls are stored in normalized tables
  (`polls`, `poll_options`, `poll_votes`) with legacy poll metadata migrated,
  and voting/updates no longer overwrite the message's pins, edits or buttons.
- Messaging and presence parity: native message forwarding (with fallback and a
  "Reenviado" label), delete for me vs for everyone, chat actions (typing /
  recording) for both directions, per-conversation drafts synced best-effort
  with the provider, complete reaction picker with reactor popover and custom
  emoji support, message copy and multi-select (copy / forward / delete), and
  Telegram outbox read receipts.
- Chat organization and search: per-conversation state (archive, mute, pin,
  mark unread, disappearing TTL), delete/clear conversations, Telegram folders
  (`ListFolders`/`UpdateFolder`/`DeleteFolder`), filtered global search
  (`conversation_id`, `provider`, `sender`, `since`, `until`, `has_media`),
  chat context menu, quick filters, folder bar, in-chat search (`Ctrl+F`),
  keyboard shortcuts (`Ctrl+K`, `Ctrl+1..9`, `Alt+↑/↓`), tray with
  `minimize_to_tray`/`start_minimized`, unread badge and shell settings
  (`hardware_acceleration`, `language`, `timezone`), plus the first GUI module
  extracted to `gui/src/js/chat-organization.js`.
- Rich text and advanced media (Phase 4): formatted text entities (bold,
  italic, underline, strike, code, pre, blockquote, spoiler, mentions), album
  grids, real voice waveforms and duration, stickers/GIFs, view-once and spoiler
  media guards, and outgoing location/contact sharing.
- Groups, forums, bots, scheduling and interactive auth (Phase 5): group
  create/edit/invite/moderation, forum topic CRUD, channel post comments, `/`
  bot command autocomplete, interactive messages, local scheduled-message outbox
  with a 15s scheduler, silent send, contact blocking, own profile edit, and
  `SubmitAuthStep`.
- Extended ecosystem (Phase 6): newsletter/community hierarchy fields, call log
  messages (`content_type=call`), group events with RSVP contract, read-only
  statuses/stories view (`ListStatuses`), and sandboxed Mini Apps.
- GUI modals and controls for Polls 2.0 (create-poll/quiz, voters, close-poll,
  poll timer and closed-poll guard).

### Changed

- Collapse composer sending tools (attachments, poll, location, contact,
  interactive buttons, formatting bar toggle, schedule, and silent send) into
  a contextual `+` menu (`#composer-tools-menu`) with keyboard/ARIA menu
  support and hide the formatting bar by default to give more room to the
  message box.

### Fixed

- Expose `gtk3` and `gsettings-desktop-schemas` `gsettings-schemas` directories
  in `XDG_DATA_DIRS` (`gui/src-tauri/shell.nix` and `flake.nix`) so GTK3
  `FileChooser` dialogs do not abort on NixOS.
- Cap the SQLite connection pool to 1 connection for in-memory databases
  (`:memory:`) so concurrent queries share the same migrated schema and
  foreign-key pragma instead of opening empty connections.
- Storage safety and poll integrity: limit attachment file deletion to the
  managed `mediaDir` (`SetMediaDir`), clear `reply_to_message_id` references
  before `ClearConversationMessages`/`DeleteConversation` to satisfy foreign
  keys, scope `MarkOutgoingReadUpTo` by chat `remote_id`, and preserve existing
  poll metadata and raw option IDs on partial `UpsertPollSnapshot` updates.
- Core RPC multi-account and concurrency hardening: propagate `AccountId` and
  capture local copies before async goroutines across all plugin dispatches,
  eliminate the `SendMessage` persist/dispatch race, align `SendVote` with
  full-selection and retraction semantics (`[]`), fix `TogglePlugin` hot
  disable/enable lifecycle (keeping disabled plugins discoverable and updating
  account status), and fix an unlocked read race in `phase5_test.go`.
- GUI security and poll UX: update `handleVotePoll` to send full multi-choice
  selections, enforce `selectable_count`, and retract votes with `[]`
  (respecting `is_quiz`/`allow_retract`); replace remaining inline `onclick`
  JS-string interpolations with `data-*` attributes; validate HTTP(S) URL
  schemes (`isSafeHttpUrl`) and sanitize story background CSS colors
  (`sanitizeCssColor`).
- Deleting a message now removes its attachment rows, reactions and local media
  files and recalculates the conversation's last activity; SQLite foreign keys
  are enforced and channels without a contact store `NULL` instead of an empty
  string.
- Any member can leave a group from the group panel; leaving no longer requires
  owner or admin role (member management still does).
- Telegram: deleting messages works in supergroups, channels and forums; quick
  reply keyboard buttons send their text instead of a callback; history sync
  registers users and chats; unread dialogs from different chats no longer
  collide; updates use a managed gap recovery and the session reconnects after
  transient errors.
- WhatsApp: QR pairing reports the pairing state and handles QR timeouts and
  errors; interactive messages (buttons, templates, lists) keep their text;
  polls created by the account are emitted as sent messages; votes on own polls
  send the right sender flag.
- Core: FTS5 search escapes user text so quotes and operators no longer break
  the query; removing a reaction with an empty emoji clears all of that sender's
  reactions; pinned messages include attachments, reactions and quotes; pinned
  group messages carry the sender participant; toggling a plugin starts or stops
  it without restarting the daemon; bounded `SearchDirectory` limits and
  transactional `ApplyGroupLeave`.
- GUI: fixed the missing `renderAccountsSidebar` call when connecting an
  account, duplicate rename/banner listeners that sent a double rename request,
  search no longer gets overwritten by polling and jumps to the found message,
  map links open through the shell, the daemon indicator restarts `conduitd`
  when clicked, and outdated "Electron" wording is gone.

### SDK

- Released `sdk/v1.0.0` (`ProtocolVersion = 1`) consolidating all additive
  contracts from Polls 2.0 and Phases 2–6: `SendPoll`/`ClosePoll`/
  `GetPollVoters`, `ForwardMessage`/`SendChatAction`/drafts/typing/presence,
  `account_id` propagation, chat organization and folders, rich text entities
  and media metadata, groups/forums/comments/bots/scheduling/interactive auth,
  and calls/events/statuses/newsletters/communities.

## [0.4.0] - 2026-12-02

### Added

- Contact and group information panels, like WhatsApp Web and Telegram Web:
  open details from the chat header or from a contact row, see every linked
  account of a contact, and see a group's description, member count, members
  and roles. Start a chat from the panel, with a member, or on any of a
  contact's accounts.
- Group member snapshots are stored locally, so the panel still lists members
  offline and after a failed provider refresh, explaining the failure instead
  of showing an empty list.
- Group administration from the panel, when the plugin supports it and you are
  an owner or admin: add a member from your saved contacts or the provider's own
  directory, remove a member, promote or demote an admin, and leave the group.
  Removing a member and leaving ask for confirmation first; a group you left
  stays in the list with its history readable and refuses to send.
- A provider refusal never changes what the panel shows: member lists and the
  left marker are only replaced after the provider confirms the change.

### Fixed

- Telegram channel identifiers are stored exactly as the plugin emits them
  (`u<id>`, `g<id>`, `c<id>`, topic ids) instead of being normalized as phone
  numbers. Existing channels saved in the `+<digits>` form are repaired once at
  startup, leaving colliding rows untouched and reporting how many were fixed.

### SDK

- `ConduitService.GetConversationDetails` and `PluginService.GetGroupInfo`
  contracts, with `GroupParticipant` / `PluginGroupParticipant` messages and
  the `group_info` plugin capability (`pluginsdk.CapabilityGroupInfo`).
- `ConduitService.AddGroupMember`, `RemoveGroupMember`, `SetGroupMemberRole`,
  `LeaveGroup` and `SearchDirectory`, plus `PluginService.GroupAdmin` and
  `PluginService.SearchDirectory`, with the `group_admin`
  (`pluginsdk.CapabilityGroupAdmin`) and `contact_directory`
  (`pluginsdk.CapabilityContactDirectory`) plugin capabilities. Additive only:
  `pluginsdk.ProtocolVersion` stays at 1.
- `ProtoConversation.left_at_unix` reports when the user left a group (`0`
  means still a member), so clients can show the state without another call.

## [0.3.0] - 2026-11-27

### Added

- Plugin event `channel.reconcile` (`ServerId` = forum remote id, `Body` = newline-separated live topic remote ids `<ServerId>_topic_<N>`, `SentAtUnix` = unix time at which the live topic list was fetched; **required**): the core deletes local topic conversations of that server that are no longer in the list (with their messages, attachments, reactions, orphan channel row and the downloaded media files of those attachments inside the Conduit media directory). A topic conversation whose last activity is after `SentAtUnix` is never deleted, and an event without `SentAtUnix` is ignored. Empty, invalid or mismatched lists are ignored; the General topic, DMs, parent groups and other servers/providers are never touched.
- `conversation.deleted` event on the `StreamEvents` stream (carried in `channel_status_update` as JSON `{"conversation_id","server_id"}`) so clients can refresh when a conversation is removed.

### Fixed

- A `channel.sync` event for a forum topic (`<server>_topic_<N>` or `channel_type` `forum`) without a real topic name (empty `ChannelName`) no longer titles that conversation with the group name: an existing conversation keeps its title and no new one is created until the name is known (a single informational log line, no error). Non-topic channels and groups keep falling back to `SenderName` exactly as before.
- `channel.reconcile` retries the whole deletion transaction when SQLite reports the database as busy or locked (including `SQLITE_BUSY_SNAPSHOT`, code 517, which `busy_timeout` does not cover when another connection commits between the reads and the writes of the transaction): up to 5 attempts with a short backoff, so deleted topics are still pruned while the history catch-up is writing right after connect.
- `channel.reconcile` now also repairs forum conversations that the old plugin fallback had created with the group's own name (id `<plugin>:<server_id>`, `channel_type` `forum`, no parent): their messages are moved to the General topic (`<plugin>:<server_id>_topic_1`, created if missing) and the old conversation row is removed, in the same transaction as the deleted topics. A conversation of that shape stored with `channel_type` `group` is repaired too, but only when the same server is provably a forum (it has topic conversations of its own, by id `<plugin>:<server_id>_topic_<N>` or by `parent_channel_id` = `<server_id>`); basic groups without topics, DMs and other servers or providers are never touched.

## [0.2.1] - 2026-11-19

### Changed

- Resolve Core, GUI, and official/third-party plugin latest releases directly from each repository's GitHub Releases (with `ETag` revalidation, web redirect fallback on rate limits, and `plugin-metadata.json` release asset support).
- Updated `Makefile`, `README.md`, and `docs/RELEASING.md` for standalone `conduit-plugin-*` repositories.
- Replaced skipped external-binary `pluginmgr` lifecycle tests with a hermetic stub plugin fixture (`core/pkg/pluginmgr/testdata/stubplugin`).

### Removed

- `.github/workflows/update-registry.yml` (plugin releases no longer require updating `ConduitOmniChat/registry.json`).
- Legacy in-repo `plugins/` and `tui/` build/test targets from `Makefile` and obsolete ignore entries (`plugins/`, `tui/`, `dist-public/`) from `.gitignore`.

## [0.2.0] - 2026-11-18

### Added

- Build-time version injection (`core/pkg/buildinfo`), `conduitd version`, and `GetStatusResponse` version/protocol reporting (`core_version`, `protocol_version`, `tui_version`).
- Remote plugin and application registry (`registry.json`), local manifest tracking (`plugins-manifest.json`), compatibility/dependency checks, and third-party `owner/conduit-plugin-<id>` installation.
- Plugin lifecycle updates and removal: `conduitd plugin check`, `conduitd plugin update [<id>|--all]`, `conduitd plugin remove <id>`, SHA-256 verified hot-updates with best-effort account reconnection, and externally managed plugin guards.
- Desktop app (`gui`) plugin updates and uninstall UI, dependency/compatibility warnings, custom plugin repository installer, guarded `electron-updater` auto-updates (falling back to release links on portable, `tar.gz`, and Nix packages), and an About view in Settings.
- CI workflow (`.github/workflows/update-registry.yml`) to keep `registry.json` synced with the latest Core, GUI, and official plugin releases.
- Real-time outgoing message status updates (`pending`, `sent`, `delivered`, `read`, `failed`) via `EventEnvelope.message_status_updated` and status check icons in the GUI.
- Plugin/account disconnection detection and live `channel_status_update` banner in the GUI (`channel.disconnected` and `StreamIncomingEvents` stream errors).
- `RenameContact` RPC and inline chat header rename with `name_locked` protection against resync overwrites, plus `IsLegibleName` preference and phone fallback display for symbol-only PushNames.
- Multi-account contact unification and `SyncContacts` / `StartChat` RPCs with live `ContactUpdatedEvent` updates and sync progress indicator.

### Fixed

- Desktop app daemon status indicator now reads `core_version` from `GetStatusResponse` instead of referencing an undefined `status.version` field.
- `checkAppUpdate` IPC handler now consistently returns an `updateAvailable` boolean alongside update details.
- `Server.SendMessage` no longer leaves outgoing messages stuck in `pending` when the target plugin is not running; it marks them `failed` and publishes `EventMessageStatus`.
- `gui/src/app.js` no longer hardcodes `fa-check-double` for all outgoing messages.

### SDK

- Added `UninstallPlugin`, `UpdatePlugin`, `CheckUpdates`, `MarkPluginsSeen`, `SyncContacts`, `StartChat`, and `RenameContact` RPCs and extended `PluginInfo`, `GetStatusResponse`, `ProtoContact`, `ProtoConversation`, and `EventEnvelope` in `sdk/proto/conduit.proto` (`sdk/conduitv1`, `sdk/v0.2.0`).

## [0.1.2] - 2026-11-17

### Added

- Nix Flake (`flake.nix`, `flake.lock`) and NixOS installation guide
  (`docs/NIXOS.md`), exposing precompiled release targets (`conduit-gui`,
  `conduitd`) by default alongside source-built targets (`conduit-gui-source`,
  `conduitd-source`), with desktop entry and icon integration.

### Fixed

- Desktop app no longer opens DevTools by default when packaged or running in
  production mode (`F12` and `DEBUG=1` remain available).

## [0.1.1] - 2026-11-13

### Changed

- The official plugin catalog no longer offers Discord: its plugin is an
  unpublished demo, so `conduitd plugin install discord` and the desktop app's
  Plugins panel no longer try to download it.

### Fixed

- The CI proto-drift check ignores the `protoc` version header of generated
  code, which differs between the CI runner and local toolchains.
- Desktop app artifacts carry the release version: the release workflow sets
  it from the tag (the 0.1.0 artifacts were labeled 1.0.0).

## [0.1.0] - 2026-11-13

First public release. SDK: `sdk/v0.1.0`.

### Added

- `conduitd` daemon with a local gRPC API on `127.0.0.1:50051` and SQLite
  storage in `~/.local/share/conduit`.
- Plugin system: plugins are separate executables (hashicorp/go-plugin over
  gRPC) that describe themselves with `GetManifest`; `conduitd` discovers
  them in its plugin directories.
- `conduitd plugin install|list|remove`: installs plugins from GitHub Releases
  with SHA-256 checksum verification.
- Desktop app (Electron) with a unified inbox, unified contacts and search,
  replies, reactions, polls, buttons, edit, delete, pin, read receipts, media,
  voice notes, forwarding and Telegram forum topics, where the plugin supports
  them. Credential forms, badges and QR instructions come from plugin manifests.
- Release artifacts: `conduitd` for Linux, macOS and Windows (amd64/arm64),
  AppImage and tar.gz for Linux, installer and portable build for Windows.

### SDK

- `conduit.v1` contract (`sdk/proto/conduit.proto`), generated Go code in
  `sdk/conduitv1` and `sdk/pluginsdk` (`Serve`, `HandshakeConfig`,
  `ValidateManifest`). Plugin protocol version 1.

[Unreleased]: https://github.com/cestila/ConduitOmniChat/compare/v1.0.4...HEAD
[1.0.4]: https://github.com/cestila/ConduitOmniChat/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/cestila/ConduitOmniChat/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/cestila/ConduitOmniChat/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/cestila/ConduitOmniChat/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/cestila/ConduitOmniChat/compare/v0.4.0...v1.0.0
[0.4.0]: https://github.com/cestila/ConduitOmniChat/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/cestila/ConduitOmniChat/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/cestila/ConduitOmniChat/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/cestila/ConduitOmniChat/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/cestila/ConduitOmniChat/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/cestila/ConduitOmniChat/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/cestila/ConduitOmniChat/releases/tag/v0.1.0
