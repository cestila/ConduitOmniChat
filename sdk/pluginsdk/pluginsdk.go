// Package pluginsdk holds the go-plugin glue shared by the Conduit daemon and
// every channel plugin. A plugin only needs this package and conduitv1.
package pluginsdk

import (
	"context"

	"github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/hashicorp/go-hclog"
	"github.com/hashicorp/go-plugin"
	"google.golang.org/grpc"
)

// PluginKey is the name under which the channel service is dispensed.
const PluginKey = "channel"

// ProtocolVersion of conduit.v1.PluginService. Bump it on any breaking change;
// plugins report it in PluginManifest.protocol_version.
const ProtocolVersion uint32 = 1

// CapabilityGroupInfo marks a plugin that answers GetGroupInfo with the
// provider-side snapshot of a group: title, description, avatar, member count,
// the caller's own role and the members with their roles. Clients render the
// group member panel only when the plugin declares it; a plugin without it
// keeps working and conduitd serves its persisted snapshot instead.
const CapabilityGroupInfo = "group_info"

// CapabilityGroupAdmin marks a plugin that answers GroupAdmin with the provider
// confirmation plus a refreshed group snapshot. Clients offer add, remove,
// promote, demote and leave only when the plugin declares it and the caller's
// own role is owner or admin; a plugin without it keeps working and the panel
// explains why the actions are unavailable.
const CapabilityGroupAdmin = "group_admin"

// CapabilityPollCreate marks a plugin that answers SendPoll, ClosePoll and
// GetPollVoters: it can create polls/quizzes, close an existing poll and list
// the voters per option. Clients offer the create-poll/composer actions only
// when the plugin declares it; without it, existing polls still render.
const CapabilityPollCreate = "poll_create"

// CapabilityForward marks a plugin that answers ForwardMessage with native
// provider forwarding (keeping forwarded-from metadata).
const CapabilityForward = "forward"

// CapabilityTyping marks a plugin that can send and report chat actions
// (typing, recording audio, uploading media).
const CapabilityTyping = "typing"

// CapabilityPresence marks a plugin that reports online/last-seen presence.
const CapabilityPresence = "presence"

// CapabilityDrafts marks a plugin that syncs drafts with the provider.
const CapabilityDrafts = "drafts"

// CapabilityChatManagement marks a plugin that applies conversation state
// changes on the provider: archive, mute, pin, mark unread, disappearing TTL
// and chat deletion/clearing.
const CapabilityChatManagement = "chat_management"

// CapabilityFolders marks a plugin that lists and updates provider folders
// (Telegram dialog filters).
const CapabilityFolders = "folders"

// CapabilityContactDirectory marks a plugin that answers SearchDirectory with
// candidates from the provider-side contact directory. It is optional: without
// it, or when a directory search fails, adding members still works from the
// saved contacts of the same provider and account.
const CapabilityContactDirectory = "contact_directory"

// CapabilityGroupCreate marks a plugin that creates groups/channels natively.
const CapabilityGroupCreate = "group_create"

// CapabilityGroupManage marks a plugin that edits group info (title, description, avatar).
const CapabilityGroupManage = "group_manage"

// CapabilityInviteLinks marks a plugin that manages invite links (get, revoke, join).
const CapabilityInviteLinks = "invite_links"

// CapabilityGroupModeration marks a plugin that can ban, unban, mute and unmute members.
const CapabilityGroupModeration = "group_moderation"

// CapabilityForumTopics marks a plugin that manages forum topics (Telegram supergroups).
const CapabilityForumTopics = "forum_topics"

// CapabilityPostComments marks a plugin that lists comments of a channel post.
const CapabilityPostComments = "post_comments"

// CapabilityInteractive marks a plugin that sends interactive messages (buttons/lists).
const CapabilityInteractive = "interactive_messages"

// CapabilityScheduled marks a plugin that accepts a schedule timestamp on outgoing messages.
const CapabilityScheduled = "scheduled"

// CapabilitySilentMessages marks a plugin that supports silent notifications.
const CapabilitySilentMessages = "silent_messages"

// CapabilityBlockContact marks a plugin that blocks/unblocks contacts.
const CapabilityBlockContact = "block_contact"

// CapabilityProfileEdit marks a plugin that edits the own profile.
const CapabilityProfileEdit = "profile_edit"

// CapabilityAuthInteractive marks a plugin that accepts interactive auth steps
// (phone code, 2FA password).
const CapabilityAuthInteractive = "auth_interactive"

// CapabilityNewsletters marks a plugin that handles WhatsApp/newsletter channel chats.
const CapabilityNewsletters = "newsletters"

// CapabilityCommunities marks a plugin that resolves community hierarchy (parent groups).
const CapabilityCommunities = "communities"

// CapabilityGroupEvents marks a plugin that handles group events and RSVP responses.
const CapabilityGroupEvents = "group_events"

// CapabilityCalls marks a plugin that reports incoming/missed call events.
const CapabilityCalls = "calls"

// CapabilityStories marks a plugin that lists statuses/stories (read-only evaluation).
const CapabilityStories = "stories"

// HandshakeConfig is the shared signature between conduitd and plugins.
var HandshakeConfig = plugin.HandshakeConfig{
	ProtocolVersion:  uint(ProtocolVersion),
	MagicCookieKey:   "CONDUIT_PLUGIN_MAGIC_COOKIE",
	MagicCookieValue: "conduit-omnichat-channel-plugin-v1",
}

// ChannelGRPCPlugin implements plugin.GRPCPlugin for conduit.v1.PluginService.
type ChannelGRPCPlugin struct {
	plugin.Plugin
	Impl conduitv1.PluginServiceServer
}

// GRPCServer registers the plugin implementation on the gRPC server.
func (p *ChannelGRPCPlugin) GRPCServer(_ *plugin.GRPCBroker, s *grpc.Server) error {
	conduitv1.RegisterPluginServiceServer(s, p.Impl)
	return nil
}

// GRPCClient returns the client used by conduitd to talk to the plugin.
func (p *ChannelGRPCPlugin) GRPCClient(_ context.Context, _ *plugin.GRPCBroker, c *grpc.ClientConn) (interface{}, error) {
	return conduitv1.NewPluginServiceClient(c), nil
}

// PluginMap is the plugin set conduitd dispenses from every plugin process.
func PluginMap(impl conduitv1.PluginServiceServer) map[string]plugin.Plugin {
	return map[string]plugin.Plugin{PluginKey: &ChannelGRPCPlugin{Impl: impl}}
}

// Serve runs impl as a Conduit channel plugin. It blocks until conduitd
// stops the plugin process.
func Serve(impl conduitv1.PluginServiceServer) {
	logger := hclog.New(&hclog.LoggerOptions{
		Level:      hclog.Debug,
		Output:     hclog.DefaultOutput,
		JSONFormat: true,
	})
	plugin.Serve(&plugin.ServeConfig{
		HandshakeConfig: HandshakeConfig,
		Plugins:         PluginMap(impl),
		GRPCServer:      plugin.DefaultGRPCServer,
		Logger:          logger,
	})
}
