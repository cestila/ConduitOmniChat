# Writing and installing plugins

## Model

A plugin is a standalone executable named `conduit-plugin-<id>`. `conduitd`
launches it as a child process using
[hashicorp/go-plugin](https://github.com/hashicorp/go-plugin) over gRPC and
talks to it through `conduit.v1.PluginService`
([`sdk/proto/conduit.proto`](../sdk/proto/conduit.proto)).

Plugins ship **no UI code**. They describe what the UI needs as data in a
manifest returned by `GetManifest`; the desktop app renders credential forms,
badges, icons and QR hints generically.

Plugins import only the SDK (`github.com/cestila/ConduitOmniChat/sdk`), never
`core`.

## Minimal plugin

```go
package main

import (
	"context"

	"github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
)

type MyPlugin struct {
	conduitv1.UnimplementedPluginServiceServer
}

func (p *MyPlugin) GetManifest(context.Context, *conduitv1.GetManifestRequest) (*conduitv1.PluginManifest, error) {
	return &conduitv1.PluginManifest{
		Id:              "mynet",
		DisplayName:     "My Network",
		Provider:        conduitv1.Provider_PROVIDER_SLACK, // see "Closed Provider enum"
		ProtocolVersion: pluginsdk.ProtocolVersion,
		// ...
	}, nil
}

// Implement Connect, Disconnect, SendOutgoingMessage, StreamIncomingEvents, ...

func main() { pluginsdk.Serve(&MyPlugin{}) }
```

Embedding `UnimplementedPluginServiceServer` means you only implement the RPCs
your network supports; the rest return `Unimplemented`. Advertise what you do
support in `capabilities`.

## Manifest fields

| Field | Meaning |
| --- | --- |
| `id` | Lowercase id (`^[a-z][a-z0-9-]{0,31}$`); also the conversation prefix |
| `display_name` | Name shown in the UI (required) |
| `description`, `author`, `homepage`, `version` | Metadata; set `version` at build time with `-ldflags "-X main.version=vX.Y.Z"` |
| `provider` | `Provider` enum value (required) |
| `icon` | Font Awesome class, e.g. `fa-brands fa-telegram` |
| `color` | CSS color for badges, e.g. `#229ed9` |
| `credential_fields` | Inputs of the "add account" form (below) |
| `login_flows` | `LOGIN_FLOW_QR`, `LOGIN_FLOW_PHONE_CODE` or `LOGIN_FLOW_TOKEN` |
| `qr_instructions` | Where to scan the QR in the official app |
| `credentials_hint` | Help text under the credential form |
| `capabilities` | Free-form feature list (`reactions`, `replies`, `polls`, `edit`, `media`, `group_info`, `group_admin`, `contact_directory`, ...) |
| `protocol_version` | Must equal `pluginsdk.ProtocolVersion` |

`conduitd` validates the manifest (`pluginsdk.ValidateManifest`) and rejects
plugins with an invalid id, missing display name or provider, a mismatched
protocol version, or empty/duplicate credential field keys. Capability names
are free-form and never required, so an older plugin keeps working unchanged.

### Capabilities

| Capability | Meaning |
| --- | --- |
| `reactions`, `replies`, `polls`, `buttons`, `edit`, `delete`, `pin`, `read_receipts`, `media`, `voice`, `forum_topics` | Advertise the message features the network supports; clients hide the rest |
| `group_info` | The plugin answers `GetGroupInfo` (constant `pluginsdk.CapabilityGroupInfo`) |
| `group_admin` | The plugin answers `GroupAdmin` (constant `pluginsdk.CapabilityGroupAdmin`) |
| `contact_directory` | The plugin answers `SearchDirectory` (constant `pluginsdk.CapabilityContactDirectory`) |

`group_info` lets the group info panel show a live member list with roles.
The plugin returns the provider-side snapshot of one group: `title`,
`description`, `avatar_url`, `member_count`, the caller's own `self_role`
(`owner`, `admin`, `member` or `unknown`) and the `participants` with their
`remote_id`, `display_name`, `phone`, `handle`, `avatar_url`, `role` and
`is_self`. Leave `phone` empty when the network does not expose it; the daemon
links each participant to a unified contact when it can. Set `member_count` to
the number of participants actually returned: a plugin that paginates should
return every member it can report, because the panel counts that list.

A plugin that does not declare `group_info` needs no change: `conduitd` serves
its persisted member snapshot instead and the panel shows the member section as
unavailable rather than failing.

`group_admin` lets the panel change a group's membership. The plugin answers
`GroupAdmin` with one operation per call — `GROUP_ADMIN_OP_ADD`,
`_REMOVE`, `_PROMOTE`, `_DEMOTE` or `_LEAVE` — for `account_id`, the provider
`chat_id` and the target `remote_id` (ignored for `_LEAVE`). A successful call
returns the same snapshot `GetGroupInfo` produces, so `conduitd` replaces its
persisted group state from that single response; a group the account just left
reports an empty participant list. Report a provider refusal as
`success = false` with a human-readable `error_message` and leave the snapshot
empty: the daemon shows that message and keeps its stored state untouched, so a
rejected action never damages the panel. Reserve gRPC error statuses for
plugin-side failures such as an unknown account or a dropped connection.

`conduitd` gates the actions itself: it offers them only when the caller's own
role is owner or admin, and it refuses before calling the plugin otherwise. A
plugin that does not declare `group_admin` keeps working, and the panel explains
why the actions are unavailable.

`contact_directory` lets the add-member picker offer provider contacts next to
the user's saved ones. `SearchDirectory` receives `account_id`, a `query` and a
`limit` (`0` means the plugin's own cap) and returns entries with `remote_id`,
`display_name`, `phone`, `handle`, `avatar_url` and `is_known_contact`. Bound the
work: a keystroke should not trigger an unbounded network scan. When the
directory is unavailable, answer with `error_message` set and as many entries as
you can; the daemon still offers the saved contacts and shows the reason
instead of failing the picker.

### Credential fields

Each `CredentialField` has `key`, `label`, `kind`, `required`, `placeholder`
and `help`. `kind` selects the input control:

| Kind | Control |
| --- | --- |
| `CREDENTIAL_FIELD_KIND_TEXT` | plain text |
| `CREDENTIAL_FIELD_KIND_SECRET` | masked input |
| `CREDENTIAL_FIELD_KIND_NUMBER` | numeric |
| `CREDENTIAL_FIELD_KIND_PHONE` | phone number |

The `key` is either the name of a typed `ProviderCredentials` field
(`api_id`, `bot_token`, ...) or any custom key. Read values in your plugin with
`creds.Value(key)` (`ProviderCredentials.Value`): it looks in the `values` map
first and then in the typed field of the same name.

### Login flows

- **QR**: the plugin emits `channel.auth_qr` events with the code and the GUI
  shows it (with `qr_instructions`).
- **Phone code**: a phone number plus a code sent by the network.
- **Token**: a token typed into the credential form.

## Protocol version and handshake

`pluginsdk.ProtocolVersion` (currently `1`) versions `PluginService`; it is
bumped on breaking changes. The go-plugin handshake uses
`pluginsdk.HandshakeConfig` (magic cookie key `CONDUIT_PLUGIN_MAGIC_COOKIE`).
`pluginsdk.Serve(impl)` wires both up, so plugin authors do not handle them.

## Discovery

`conduitd` scans these directories, highest precedence first, and launches every
executable named `conduit-plugin-*` (`.exe` on Windows):

1. `$CONDUIT_PLUGIN_DIR`
2. `<dataDir>/plugins` (`~/.local/share/conduit/plugins`)
3. `<conduitd directory>/plugins`
4. `<conduitd directory>`
5. `<current directory>/bin/plugins`

Plugins are registered by `manifest.id`; the first one found wins. `conduitd
help` prints the resolved directories.

## Installing

```sh
conduitd plugin install <id|owner/repo> [--version vX.Y.Z]
conduitd plugin list
conduitd plugin remove <id>
```

- An official `id` (`whatsapp`, `telegram`) maps to
  `github.com/cestila/conduit-plugin-<id>`. `owner/repo` installs a third-party
  repository, whose name must be `conduit-plugin-<id>`.
- The desktop app's Plugins panel installs **official** plugins through the
  `InstallPlugin` RPC, using the same installer.
- Plugins are **not** distributed as npm packages or `go get` modules for end
  users. Developers can run
  `go install github.com/cestila/conduit-plugin-<id>@latest` and copy the binary
  (named `conduit-plugin-<id>`) into a plugin directory.

### Release contract

The installer downloads, from the GitHub Release (latest, or `--version`):

- `conduit-plugin-<id>_<version>_<os>_<arch>.tar.gz` (`.zip` on Windows) with
  the executable at the archive root,
- `checksums.txt` with SHA-256 sums, and
- optionally `plugin-metadata.json` (`min_protocol_version`,
  `max_protocol_version`, `min_core_version`, `dependencies`), which `conduitd`
  reads directly from the release alongside the latest tag (`ETag`-cached)
  without requiring updates to `ConduitOmniChat/registry.json`.

If the checksum is missing or differs, the install fails and the installed
plugin is left untouched. Each plugin repository includes a
[GoReleaser](https://goreleaser.com) config (`.goreleaser.yaml`) producing these
assets for linux/darwin/windows on amd64/arm64, and a GitHub Actions workflow
that releases on `v*` tags.

## Enabling and disabling

The Plugins panel toggles a plugin (`TogglePlugin` RPC); the state is stored as
the setting `plugin_<id>_enabled`. A disabled plugin is discovered but not
launched.

## Closed Provider enum

The `Provider` enum in `conduit.proto` is closed (`WHATSAPP`, `TELEGRAM`,
`DISCORD`, `SLACK`, `GMAIL`). A plugin for a brand-new network therefore needs a
pull request to the SDK adding a `Provider` value (and regenerating the code
with `make proto`) before it can be registered. This is a known limitation.

## Building a plugin

```sh
go build -o conduit-plugin-<id> .
```

During development against a local SDK checkout, point the module at it with a
`replace github.com/cestila/ConduitOmniChat/sdk => ../path/to/sdk` directive in
`go.mod` (or use a `go.work`). Do not commit the `replace`.
