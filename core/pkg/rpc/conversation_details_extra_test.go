package rpc

import (
	"context"
	"testing"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// Un plugin que declara group_info pero responde Unimplemented no vacía el panel: el
// snapshot persistido se sirve igual y el motivo queda en refresh_error.
func TestGetConversationDetailsRefreshUnimplementedKeepsSnapshot(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedGroupConversation(t, db, "telegram_group_x", "Equipo")

	if err := db.ReplaceParticipants(ctx, "telegram_group_x", []domain.GroupParticipant{
		{ConversationID: "telegram_group_x", RemoteID: "u9", DisplayName: "Carla", Role: domain.RoleOwner, IsSelf: true},
	}); err != nil {
		t.Fatalf("sembrando participantes: %v", err)
	}
	registerGroupPlugin(t, mgr, "telegram", &mockGroupInfoClient{err: status.Error(codes.Unimplemented, "not implemented")}, pluginsdk.CapabilityGroupInfo)

	resp, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "telegram_group_x", Refresh: true})
	if err != nil {
		t.Fatalf("no debía fallar: %v", err)
	}
	if resp.GetRefreshError() == "" {
		t.Fatal("faltó refresh_error con el motivo del proveedor")
	}
	if resp.GetMemberCount() != 1 || resp.GetSelfRole() != domain.RoleOwner {
		t.Fatalf("el snapshot persistido debía sobrevivir: %+v", resp)
	}
}

// Un grupo de un proveedor sin plugin corriendo informa que no hay panel de miembros,
// sin error de refresco y sin llamar a ningún plugin.
func TestGetConversationDetailsUnknownProviderServesSnapshot(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedGroupConversation(t, db, "megaprov_group_9", "Otro")

	if err := db.ReplaceParticipants(ctx, "megaprov_group_9", []domain.GroupParticipant{
		{ConversationID: "megaprov_group_9", RemoteID: "u1", DisplayName: "Dani", Role: domain.RoleMember},
	}); err != nil {
		t.Fatalf("sembrando participantes: %v", err)
	}
	client := &mockGroupInfoClient{}
	registerGroupPlugin(t, mgr, "whatsapp", client, pluginsdk.CapabilityGroupInfo)

	resp, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "megaprov_group_9", Refresh: true})
	if err != nil {
		t.Fatalf("GetConversationDetails: %v", err)
	}
	if resp.GetGroupInfoAvailable() {
		t.Fatal("sin plugin del proveedor group_info_available debía ser false")
	}
	if resp.GetRefreshError() != "" {
		t.Fatalf("no hay plugin que pueda fallar, refresh_error debía estar vacío: %q", resp.GetRefreshError())
	}
	if resp.GetMemberCount() != 1 {
		t.Fatalf("se esperaba el snapshot persistido, obtenido %d", resp.GetMemberCount())
	}
	if client.calls != 0 {
		t.Fatalf("no se debía consultar otro proveedor, llamadas=%d", client.calls)
	}
}
