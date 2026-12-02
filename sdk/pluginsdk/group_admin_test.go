package pluginsdk_test

import (
	"testing"

	"github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"
)

// TestCapabilityGroupAdminAndDirectoryKeys pins the wire values clients and
// plugins agree on for the group-admin contract.
func TestCapabilityGroupAdminAndDirectoryKeys(t *testing.T) {
	if got, want := pluginsdk.CapabilityGroupAdmin, "group_admin"; got != want {
		t.Fatalf("CapabilityGroupAdmin = %q, want %q", got, want)
	}
	if got, want := pluginsdk.CapabilityContactDirectory, "contact_directory"; got != want {
		t.Fatalf("CapabilityContactDirectory = %q, want %q", got, want)
	}
}

// TestValidateManifestAcceptsGroupAdminCapabilities pins that both capabilities
// are optional and accepted when a plugin advertises them.
func TestValidateManifestAcceptsGroupAdminCapabilities(t *testing.T) {
	with := baseManifest()
	with.Capabilities = []string{pluginsdk.CapabilityGroupInfo, pluginsdk.CapabilityGroupAdmin, pluginsdk.CapabilityContactDirectory}
	if err := pluginsdk.ValidateManifest(with); err != nil {
		t.Fatalf("manifest with group admin capabilities: unexpected error %v", err)
	}
}

// TestGroupAdminServiceDescriptors pins that both services register the new
// group-admin and directory methods (advisory R3-001).
func TestGroupAdminServiceDescriptors(t *testing.T) {
	cases := []struct {
		name string
		desc *grpc.ServiceDesc
		want []string
	}{
		{
			name: "ConduitService",
			desc: &conduitv1.ConduitService_ServiceDesc,
			want: []string{"AddGroupMember", "RemoveGroupMember", "SetGroupMemberRole", "LeaveGroup", "SearchDirectory"},
		},
		{
			name: "PluginService",
			desc: &conduitv1.PluginService_ServiceDesc,
			want: []string{"GroupAdmin", "SearchDirectory"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			registered := make(map[string]bool, len(tc.desc.Methods))
			for _, m := range tc.desc.Methods {
				registered[m.MethodName] = true
			}
			for _, name := range tc.want {
				if !registered[name] {
					t.Fatalf("%s does not register %s", tc.name, name)
				}
			}
		})
	}
}

// TestGroupAdminMessagesRoundTrip pins the plugin-facing contract: an operation
// with its target and a refreshed snapshot survive a proto round trip.
func TestGroupAdminMessagesRoundTrip(t *testing.T) {
	req := &conduitv1.PluginGroupAdminRequest{
		AccountId: "acc-1",
		ChatId:    "chat-1@g.us",
		Op:        conduitv1.GroupAdminOp_GROUP_ADMIN_OP_PROMOTE,
		RemoteId:  "user-1",
	}
	resp := &conduitv1.PluginGroupAdminResponse{
		Success:      true,
		ErrorMessage: "none",
		Title:        "Equipo",
		Description:  "Grupo de trabajo",
		AvatarUrl:    "https://example.com/a.png",
		Participants: []*conduitv1.PluginGroupParticipant{{
			RemoteId:    "user-1",
			DisplayName: "Ana",
			Phone:       "+5491100000000",
			AvatarUrl:   "https://example.com/ana.png",
			Role:        "admin",
			IsSelf:      true,
			Handle:      "@ana",
		}},
		SelfRole: "owner",
	}

	gotReq := &conduitv1.PluginGroupAdminRequest{}
	roundTrip(t, req, gotReq)
	if gotReq.GetOp() != conduitv1.GroupAdminOp_GROUP_ADMIN_OP_PROMOTE {
		t.Fatalf("op = %v, want PROMOTE", gotReq.GetOp())
	}

	gotResp := &conduitv1.PluginGroupAdminResponse{}
	roundTrip(t, resp, gotResp)
	if len(gotResp.GetParticipants()) != 1 || gotResp.GetParticipants()[0].GetRole() != "admin" {
		t.Fatalf("participants = %v, want one refreshed admin", gotResp.GetParticipants())
	}
}

// TestSearchDirectoryMessagesRoundTrip pins the plugin-facing directory contract.
func TestSearchDirectoryMessagesRoundTrip(t *testing.T) {
	req := &conduitv1.PluginSearchDirectoryRequest{
		AccountId: "acc-1",
		Query:     "ana",
		Limit:     10,
	}
	resp := &conduitv1.PluginSearchDirectoryResponse{
		Entries: []*conduitv1.PluginDirectoryEntry{{
			RemoteId:       "user-1",
			DisplayName:    "Ana",
			Phone:          "+5491100000000",
			Handle:         "@ana",
			AvatarUrl:      "https://example.com/ana.png",
			IsKnownContact: true,
		}},
		ErrorMessage: "",
	}
	gotReq := &conduitv1.PluginSearchDirectoryRequest{}
	roundTrip(t, req, gotReq)
	if gotReq.GetLimit() != 10 {
		t.Fatalf("limit = %d, want 10", gotReq.GetLimit())
	}
	gotResp := &conduitv1.PluginSearchDirectoryResponse{}
	roundTrip(t, resp, gotResp)
	if len(gotResp.GetEntries()) != 1 || !gotResp.GetEntries()[0].GetIsKnownContact() {
		t.Fatalf("entries = %v, want one known contact", gotResp.GetEntries())
	}
}

// TestCoreGroupAdminMessagesRoundTrip pins the core-facing contract the GUI
// uses: one request per action and the refreshed details payload.
func TestCoreGroupAdminMessagesRoundTrip(t *testing.T) {
	details := &conduitv1.GetConversationDetailsResponse{
		Conversation:       &conduitv1.ProtoConversation{Id: "conv-1", Title: "Equipo", IsGroup: true},
		Participants:       []*conduitv1.GroupParticipant{{RemoteId: "user-1", DisplayName: "Ana", Role: "member"}},
		Description:        "Grupo de trabajo",
		MemberCount:        1,
		SelfRole:           "admin",
		GroupInfoAvailable: true,
		RefreshError:       "",
	}
	reqs := []proto.Message{
		&conduitv1.AddGroupMemberRequest{ConversationId: "conv-1", ContactId: "contact-1", RemoteId: "user-1", DisplayName: "Ana"},
		&conduitv1.RemoveGroupMemberRequest{ConversationId: "conv-1", RemoteId: "user-1"},
		&conduitv1.SetGroupMemberRoleRequest{ConversationId: "conv-1", RemoteId: "user-1", Role: "admin"},
		&conduitv1.LeaveGroupRequest{ConversationId: "conv-1"},
	}
	for _, req := range reqs {
		got := req.ProtoReflect().New().Interface()
		roundTrip(t, req, got)
	}

	gotDetails := &conduitv1.GetConversationDetailsResponse{}
	roundTrip(t, details, gotDetails)
	if gotDetails.GetSelfRole() != "admin" || len(gotDetails.GetParticipants()) != 1 {
		t.Fatalf("details = %v, want refreshed admin snapshot", gotDetails)
	}

	dirResp := &conduitv1.SearchDirectoryResponse{
		Entries: []*conduitv1.DirectoryEntry{{
			RemoteId:       "user-1",
			ContactId:      "contact-1",
			DisplayName:    "Ana",
			Phone:          "+5491100000000",
			Handle:         "@ana",
			AvatarUrl:      "https://example.com/ana.png",
			IsKnownContact: true,
		}},
		Error: "",
	}
	gotDir := &conduitv1.SearchDirectoryResponse{}
	roundTrip(t, dirResp, gotDir)
	if len(gotDir.GetEntries()) != 1 || gotDir.GetEntries()[0].GetContactId() != "contact-1" {
		t.Fatalf("entries = %v, want one resolved contact", gotDir.GetEntries())
	}
}

// roundTrip marshals src, unmarshals it into dst and requires an identical message.
func roundTrip(t *testing.T, src, dst proto.Message) {
	t.Helper()
	raw, err := proto.Marshal(src)
	if err != nil {
		t.Fatalf("marshal %T: %v", src, err)
	}
	if err := proto.Unmarshal(raw, dst); err != nil {
		t.Fatalf("unmarshal %T: %v", src, err)
	}
	if !proto.Equal(src, dst) {
		t.Fatalf("round trip %T = %v, want %v", src, dst, src)
	}
}
