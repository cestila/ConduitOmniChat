# ConduitOmniChat

Conduit is a local-first, multi-network chat client. A small background daemon
(`conduitd`) keeps your conversations from several messaging networks in one
local SQLite database, and a desktop app built with Tauri v2 lets you read and
answer them in a single unified inbox. Each network is a separate **plugin**
process, installed on demand from GitHub Releases.

> **Read the [Disclaimer / Terms of Service](#disclaimer--terms-of-service)
> before connecting any account.**

## Features

- One inbox for every connected account, with per-network badges and filters.
- Unified contacts: merge a person's identities across networks.
- Unified search over conversations, contacts and messages.
- Replies/quotes, reactions, polls, buttons, edit, delete and pin, read
  receipts, media (attachments, voice notes) and forwarding, where the network
  and plugin support them (each plugin lists its `capabilities` in its manifest).
- Telegram forum topics, kept in sync with the provider: topics deleted in
  Telegram disappear from the inbox (with their open message pane cleared)
  without restarting the app.
- Contact and group details, like WhatsApp Web and Telegram Web: open the panel
  from the chat header or a contact row to see a contact's linked accounts, or a
  group's description, member count, members and their roles, and start a chat
  from it. Group members stay available offline from the local snapshot.
- Group administration from that panel when the network's plugin supports it and
  you are an owner or admin: add a member from your saved contacts or the
  provider's directory, remove one, promote or demote an admin, and leave the
  group. Removing a member and leaving ask for confirmation; a group you left
  keeps its history in the list and refuses to send.
- Plugins describe their own UI as data (credential forms, QR instructions,
  colors, icons): the desktop app has no per-network code.
- Plugins are separate executables installed from GitHub Releases with
  SHA-256 verification.

Plugin status:

| Plugin | Status |
| --- | --- |
| WhatsApp | Working (unofficial client, see disclaimer) |
| Telegram | Working (your own `api_id`/`api_hash`) |
| Discord | **Demo only, not published yet**: accepts credentials but the gateway is simulated |

## Architecture

```
  +-----------------+   gRPC ConduitService    +-------------------+
  |  Tauri GUI (v2) | <----------------------> |      conduitd     |
  |      (gui/)     |   127.0.0.1:50051        |     (core/)       |
  +-----------------+                          |  SQLite + event   |
                                               |  bus + plugin mgr |
                                               +---------+---------+
                                                         | hashicorp/go-plugin
                                                         | gRPC PluginService
                                  +----------------------+-----------------+
                                  |                      |                 |
                         conduit-plugin-whatsapp  conduit-plugin-telegram
```

More detail in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Install (users)

### Prebuilt Releases

1. Download the Tauri desktop app for your platform from the
   [GitHub Releases](https://github.com/cestila/ConduitOmniChat/releases) page:
   AppImage or `.deb` (Linux), NSIS installer (Windows). The shell looks for
   `conduitd` next to the executable, in `bin/`, or via `CONDUITD_PATH`/`PATH`
   and starts it for you.

### NixOS / Nix Flakes

Run directly with Nix or add to your system/Home Manager configuration:

```sh
# Run desktop GUI (Tauri shell)
nix run github:cestila/ConduitOmniChat

# Or run daemon standalone
nix run github:cestila/ConduitOmniChat#conduitd
```

Detailed NixOS and Home Manager instructions are available in [docs/NIXOS.md](docs/NIXOS.md).

### Installing Plugins
   - from the app: open the **Plugins** panel and install an official plugin, or
   - from a terminal:

   ```sh
   conduitd plugin install telegram            # official plugin id
   conduitd plugin install whatsapp --version v0.1.0
   conduitd plugin install owner/conduit-plugin-foo   # third-party repository
   conduitd plugin list
   conduitd plugin remove telegram
   ```

   Downloads come from the plugin's GitHub Release and the SHA-256 checksum in
   `checksums.txt` is verified before anything is installed. If it is missing
   or does not match, the install fails and the installed plugin is untouched.
3. Add an account from the app and follow the plugin's login flow.

### Plugin directories

`conduitd` scans these directories, highest precedence first (the first
plugin found with a given id wins):

1. `$CONDUIT_PLUGIN_DIR` (may hold several directories)
2. `<dataDir>/plugins` (default `~/.local/share/conduit/plugins`; where `plugin install` writes)
3. `<conduitd directory>/plugins`
4. `<conduitd directory>`
5. `<current directory>/bin/plugins`

`conduitd help` prints the resolved list. Every executable named
`conduit-plugin-*` is launched and asked for its manifest. A plugin disabled in
the Plugins panel is not launched.

## Build from source

Requirements: Go (version in `core/go.mod`), Node.js 22 (only for `cd gui && npm test`)
and the Rust/Tauri toolchain (cargo, rustc, protoc, webkit2gtk 4.1, gtk3, libsoup3,
GStreamer; the flake's `nix develop` and `gui/src-tauri/shell.nix` provide them).
`protoc` with `protoc-gen-go`/`protoc-gen-go-grpc` is only needed if you change the
proto.

```sh
make build        # conduitd -> bin/conduitd
make gui          # Tauri desktop shell (needs the Rust toolchain, e.g. `nix develop`)
make test         # Go tests (sdk, core) and GUI tests (`cd gui && npm test`)
make proto        # regenerate sdk/conduitv1 from sdk/proto/conduit.proto

# build and run the desktop app with Nix (Linux)
nix build .#conduit-gui-tauri && ./result/bin/conduit-gui-tauri
# ...or from the dev shell
nix develop --command cargo run --manifest-path gui/src-tauri/Cargo.toml
```

The desktop app is the Tauri v2 shell in `gui/src-tauri/` with the renderer in
`gui/src/`; the Electron shell was retired in T5b. See `gui/src-tauri/README.md`
for build/run/release details, the signed updater, and the real-window parity
smoke (`--parity-smoke` / `CONDUIT_PARITY=1`) used to verify the shell against a
real `conduitd`.

This repository contains the `sdk/` and `core/` Go modules alongside the Tauri
`gui/`. Official plugins live in their own `conduit-plugin-*` repositories; for
cross-repo development, use an uncommitted parent `go.work` file (see
[docs/RELEASING.md](docs/RELEASING.md)).

## Project layout

| Path | Content |
| --- | --- |
| `sdk/` | Plugin contract (`proto/conduit.proto`), generated `conduitv1`, `pluginsdk` helpers |
| `core/` | `conduitd` daemon: storage, event bus, plugin manager, installer, gRPC server |
| `gui/` | Tauri desktop app (renderer in `gui/src/`, shell in `gui/src-tauri/`, node contract tests in `gui/test/`) |
| `docs/` | Documentation |

Official plugins live in their own repositories:
[whatsapp](https://github.com/cestila/conduit-plugin-whatsapp) and
[telegram](https://github.com/cestila/conduit-plugin-telegram). A Discord plugin
exists as an unpublished demo and will be released once it talks to the real
gateway.

## Writing a plugin

A plugin is a Go program that imports only the SDK and serves
`conduit.v1.PluginService`. See [docs/PLUGINS.md](docs/PLUGINS.md). Note that
the `Provider` enum is closed: a brand-new network needs a pull request to the
SDK first.

## Disclaimer / Terms of Service

Conduit is an independent project. It is **not affiliated with, endorsed by or
sponsored by** Meta/WhatsApp, Telegram or Discord. Using it is at your own risk
and you are responsible for complying with each network's terms.

- **WhatsApp:** the plugin uses an **unofficial** client library
  ([whatsmeow](https://github.com/tulir/whatsmeow)). Automating or using
  unofficial clients can violate WhatsApp's terms and **may get your account
  restricted or banned**. Do not use an account you cannot afford to lose.
- **Discord:** logging in with a **user token (self-bot) violates Discord's
  Terms of Service** and can get the account terminated. Use a **bot token**.
  (The Discord plugin is currently a demo that does not connect for real.)
- **Telegram:** you must create **your own `api_id` and `api_hash`** at
  <https://my.telegram.org/apps>. Do not share them and do not reuse someone
  else's.

Credentials you enter are stored locally; see [SECURITY.md](SECURITY.md).

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
