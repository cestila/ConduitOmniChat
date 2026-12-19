package rpc

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/pluginmgr"
	"github.com/cestila/ConduitOmniChat/core/pkg/storage"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// mockGroupAdminClient simula las dos llamadas nuevas del contrato de plugin:
// GroupAdmin (mutaciones de miembros) y SearchDirectory (directorio del proveedor).
type mockGroupAdminClient struct {
	conduitv1.PluginServiceClient

	adminResp    *conduitv1.PluginGroupAdminResponse
	adminErr     error
	adminCalls   int
	lastAdminReq *conduitv1.PluginGroupAdminRequest

	dirResp    *conduitv1.PluginSearchDirectoryResponse
	dirErr     error
	dirCalls   int
	lastDirReq *conduitv1.PluginSearchDirectoryRequest
}

func (m *mockGroupAdminClient) GroupAdmin(ctx context.Context, in *conduitv1.PluginGroupAdminRequest, opts ...grpc.CallOption) (*conduitv1.PluginGroupAdminResponse, error) {
	m.adminCalls++
	m.lastAdminReq = in
	if m.adminErr != nil {
		return nil, m.adminErr
	}
	if m.adminResp == nil {
		return &conduitv1.PluginGroupAdminResponse{Success: true}, nil
	}
	return m.adminResp, nil
}

func (m *mockGroupAdminClient) SearchDirectory(ctx context.Context, in *conduitv1.PluginSearchDirectoryRequest, opts ...grpc.CallOption) (*conduitv1.PluginSearchDirectoryResponse, error) {
	m.dirCalls++
	m.lastDirReq = in
	if m.dirErr != nil {
		return nil, m.dirErr
	}
	if m.dirResp == nil {
		return &conduitv1.PluginSearchDirectoryResponse{}, nil
	}
	return m.dirResp, nil
}

const groupAdminConversationID = "whatsapp_group_admin"

type groupAdminFixture struct {
	srv    *Server
	db     *storage.DB
	mgr    *pluginmgr.Manager
	client *mockGroupAdminClient
	ctx    context.Context
}

// newGroupAdminFixture arma un grupo con el miembro propio en el rol pedido y
// registra el plugin con las capacidades indicadas, para poder verificar el gate
// sin depender del proveedor.
func newGroupAdminFixture(t *testing.T, selfRole string, capabilities ...string) *groupAdminFixture {
	t.Helper()
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedGroupConversation(t, db, groupAdminConversationID, "Familia")
	if err := db.ReplaceParticipants(ctx, groupAdminConversationID, []domain.GroupParticipant{
		{ConversationID: groupAdminConversationID, RemoteID: "yo", DisplayName: "Yo", Role: selfRole, IsSelf: true, Provider: "whatsapp", AccountID: "acc1"},
		{ConversationID: groupAdminConversationID, RemoteID: "u1", DisplayName: "Ana", Role: domain.RoleMember, Provider: "whatsapp", AccountID: "acc1"},
	}); err != nil {
		t.Fatalf("sembrando participantes: %v", err)
	}
	client := &mockGroupAdminClient{}
	registerGroupPlugin(t, mgr, "whatsapp", client, capabilities...)
	return &groupAdminFixture{srv: srv, db: db, mgr: mgr, client: client, ctx: ctx}
}

type groupAdminMutation struct {
	name string
	call func(srv *Server, ctx context.Context) (*conduitv1.GetConversationDetailsResponse, error)
}

// groupAdminMutations cubre las cuatro mutaciones de miembro del contrato.
func groupAdminMutations() []groupAdminMutation {
	return []groupAdminMutation{
		{"AddGroupMember", func(srv *Server, ctx context.Context) (*conduitv1.GetConversationDetailsResponse, error) {
			return srv.AddGroupMember(ctx, &conduitv1.AddGroupMemberRequest{
				ConversationId: groupAdminConversationID,
				RemoteId:       "u2",
				DisplayName:    "Beto",
			})
		}},
		{"RemoveGroupMember", func(srv *Server, ctx context.Context) (*conduitv1.GetConversationDetailsResponse, error) {
			return srv.RemoveGroupMember(ctx, &conduitv1.RemoveGroupMemberRequest{
				ConversationId: groupAdminConversationID,
				RemoteId:       "u1",
			})
		}},
		{"SetGroupMemberRolePromote", func(srv *Server, ctx context.Context) (*conduitv1.GetConversationDetailsResponse, error) {
			return srv.SetGroupMemberRole(ctx, &conduitv1.SetGroupMemberRoleRequest{
				ConversationId: groupAdminConversationID,
				RemoteId:       "u1",
				Role:           "admin",
			})
		}},
		{"SetGroupMemberRoleDemote", func(srv *Server, ctx context.Context) (*conduitv1.GetConversationDetailsResponse, error) {
			return srv.SetGroupMemberRole(ctx, &conduitv1.SetGroupMemberRoleRequest{
				ConversationId: groupAdminConversationID,
				RemoteId:       "u1",
				Role:           "member",
			})
		}},
	}
}

// leaveGroupMutation es la salida del grupo: la permite cualquier miembro, no sólo admin.
func leaveGroupMutation() groupAdminMutation {
	return groupAdminMutation{"LeaveGroup", func(srv *Server, ctx context.Context) (*conduitv1.GetConversationDetailsResponse, error) {
		return srv.LeaveGroup(ctx, &conduitv1.LeaveGroupRequest{ConversationId: groupAdminConversationID})
	}}
}

// S1/S5: sin la capability group_admin ninguna mutación llega al plugin.
func TestGroupAdminMutationsRequireGroupAdminCapability(t *testing.T) {
	for _, mutation := range append(groupAdminMutations(), leaveGroupMutation()) {
		t.Run(mutation.name, func(t *testing.T) {
			fixture := newGroupAdminFixture(t, domain.RoleOwner, pluginsdk.CapabilityGroupInfo)
			_, err := mutation.call(fixture.srv, fixture.ctx)
			if status.Code(err) != codes.FailedPrecondition {
				t.Fatalf("se esperaba FailedPrecondition, obtenido %v", err)
			}
			if fixture.client.adminCalls != 0 {
				t.Fatalf("un plugin sin group_admin no debía ser consultado, llamadas=%d", fixture.client.adminCalls)
			}
		})
	}
}

// S1/S5: con rol propio member/unknown las acciones se rechazan antes de tocar el
// proveedor, así nunca se muestran habilitadas para fallar después.
func TestGroupAdminMutationsRequireAdminRole(t *testing.T) {
	for _, role := range []string{domain.RoleMember, domain.RoleUnknown} {
		for _, mutation := range groupAdminMutations() {
			t.Run(role+"/"+mutation.name, func(t *testing.T) {
				fixture := newGroupAdminFixture(t, role, pluginsdk.CapabilityGroupAdmin, pluginsdk.CapabilityGroupInfo)
				_, err := mutation.call(fixture.srv, fixture.ctx)
				if status.Code(err) != codes.PermissionDenied {
					t.Fatalf("se esperaba PermissionDenied, obtenido %v", err)
				}
				if fixture.client.adminCalls != 0 {
					t.Fatalf("sin rol de admin no se debía llamar al plugin, llamadas=%d", fixture.client.adminCalls)
				}
			})
		}
	}
}

// S3: un miembro normal no puede administrar miembros, pero sí salir del grupo.
func TestLeaveGroupAllowedForPlainMember(t *testing.T) {
	fixture := newGroupAdminFixture(t, domain.RoleMember, pluginsdk.CapabilityGroupAdmin, pluginsdk.CapabilityGroupInfo)

	_, err := fixture.srv.LeaveGroup(fixture.ctx, &conduitv1.LeaveGroupRequest{ConversationId: groupAdminConversationID})
	if err != nil {
		t.Fatalf("un miembro normal debía poder salir del grupo, obtuvo %v", err)
	}
	if fixture.client.adminCalls != 1 {
		t.Fatalf("se esperaba una llamada al plugin, obtuvo %d", fixture.client.adminCalls)
	}
	if fixture.client.lastAdminReq.GetOp() != conduitv1.GroupAdminOp_GROUP_ADMIN_OP_LEAVE {
		t.Fatalf("operación enviada = %v, se esperaba LEAVE", fixture.client.lastAdminReq.GetOp())
	}
	_, left, err := fixture.db.ConversationLeftAt(fixture.ctx, groupAdminConversationID)
	if err != nil || !left {
		t.Fatalf("la conversación debía quedar marcada como salida (left=%v, err=%v)", left, err)
	}
}

// S1: un chat 1 a 1 no tiene administración de miembros.
func TestGroupAdminMutationsRejectDirectChat(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	if err := db.EnsureConversation(ctx, &domain.Conversation{ID: "whatsapp_dm_1", Title: "Ana"}); err != nil {
		t.Fatalf("creando conversación: %v", err)
	}
	client := &mockGroupAdminClient{}
	registerGroupPlugin(t, mgr, "whatsapp", client, pluginsdk.CapabilityGroupAdmin, pluginsdk.CapabilityGroupInfo)

	_, err := srv.AddGroupMember(ctx, &conduitv1.AddGroupMemberRequest{
		ConversationId: "whatsapp_dm_1",
		RemoteId:       "u2",
	})
	if status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("se esperaba FailedPrecondition, obtenido %v", err)
	}
	if client.adminCalls != 0 {
		t.Fatalf("un chat 1 a 1 no debía consultar al plugin, llamadas=%d", client.adminCalls)
	}
}

// S5: una mutación confirmada reemplaza el snapshot con lo que reporta el proveedor.
func TestGroupAdminMutationsRefreshSnapshotFromProviderResponse(t *testing.T) {
	cases := []struct {
		name       string
		mutation   groupAdminMutation
		wantOp     conduitv1.GroupAdminOp
		wantRemote string
	}{
		{"agregar", groupAdminMutations()[0], conduitv1.GroupAdminOp_GROUP_ADMIN_OP_ADD, "u2"},
		{"quitar", groupAdminMutations()[1], conduitv1.GroupAdminOp_GROUP_ADMIN_OP_REMOVE, "u1"},
		{"promover", groupAdminMutations()[2], conduitv1.GroupAdminOp_GROUP_ADMIN_OP_PROMOTE, "u1"},
		{"degradar", groupAdminMutations()[3], conduitv1.GroupAdminOp_GROUP_ADMIN_OP_DEMOTE, "u1"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newGroupAdminFixture(t, domain.RoleOwner, pluginsdk.CapabilityGroupAdmin, pluginsdk.CapabilityGroupInfo)
			fixture.client.adminResp = &conduitv1.PluginGroupAdminResponse{
				Success:     true,
				Title:       "Familia renombrada",
				Description: "Los sábados hay asado",
				AvatarUrl:   "https://cdn/grupo-nuevo.png",
				SelfRole:    "owner",
				Participants: []*conduitv1.PluginGroupParticipant{
					{RemoteId: "yo", DisplayName: "Yo", Role: "owner", IsSelf: true},
					{RemoteId: "u1", DisplayName: "Ana", Role: "admin"},
					{RemoteId: "u2", DisplayName: "Beto", Role: "member"},
				},
			}

			resp, err := tc.mutation.call(fixture.srv, fixture.ctx)
			if err != nil {
				t.Fatalf("%s: %v", tc.mutation.name, err)
			}
			if fixture.client.adminCalls != 1 {
				t.Fatalf("se esperaba una llamada al plugin, obtenidas %d", fixture.client.adminCalls)
			}
			req := fixture.client.lastAdminReq
			if req.GetOp() != tc.wantOp {
				t.Fatalf("op esperada %v, obtenida %v", tc.wantOp, req.GetOp())
			}
			if req.GetRemoteId() != tc.wantRemote {
				t.Fatalf("remote_id esperado %q, obtenido %q", tc.wantRemote, req.GetRemoteId())
			}
			if req.GetChatId() != "group_admin" {
				t.Fatalf("chat_id esperado group_admin, obtenido %q", req.GetChatId())
			}
			if resp.GetMemberCount() != 3 || len(resp.GetParticipants()) != 3 {
				t.Fatalf("el panel debía reflejar el snapshot nuevo: %+v", resp.GetParticipants())
			}

			stored, err := fixture.db.ListParticipants(fixture.ctx, groupAdminConversationID)
			if err != nil {
				t.Fatalf("leyendo snapshot: %v", err)
			}
			if len(stored) != 3 {
				t.Fatalf("el snapshot persistido no se actualizó: %+v", stored)
			}
			conv, err := fixture.db.GetConversationByID(fixture.ctx, groupAdminConversationID)
			if err != nil {
				t.Fatalf("leyendo conversación: %v", err)
			}
			if conv.GetTitle() != "Familia renombrada" || conv.GetAvatarUrl() != "https://cdn/grupo-nuevo.png" {
				t.Fatalf("los metadatos no se refrescaron: %+v", conv)
			}
			meta, err := fixture.db.GetGroupMeta(fixture.ctx, groupAdminConversationID)
			if err != nil {
				t.Fatalf("leyendo metadatos: %v", err)
			}
			if meta.Description != "Los sábados hay asado" {
				t.Fatalf("la descripción no se refrescó: %q", meta.Description)
			}
		})
	}
}

// S5: un rechazo del proveedor no toca participantes, metadatos ni la marca de salida.
func TestGroupAdminProviderRejectionKeepsLocalState(t *testing.T) {
	fixture := newGroupAdminFixture(t, domain.RoleOwner, pluginsdk.CapabilityGroupAdmin, pluginsdk.CapabilityGroupInfo)
	if err := fixture.db.UpdateGroupMetadata(fixture.ctx, groupAdminConversationID, "Familia", "descripción original", ""); err != nil {
		t.Fatalf("sembrando metadatos: %v", err)
	}
	fixture.client.adminResp = &conduitv1.PluginGroupAdminResponse{
		Success:      false,
		ErrorMessage: "no sos administrador del grupo",
		Title:        "No se debía aplicar",
		Participants: []*conduitv1.PluginGroupParticipant{{RemoteId: "u9", DisplayName: "Ajeno", Role: "member"}},
	}

	_, err := fixture.srv.AddGroupMember(fixture.ctx, &conduitv1.AddGroupMemberRequest{
		ConversationId: groupAdminConversationID,
		RemoteId:       "u2",
		DisplayName:    "Beto",
	})
	if status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("se esperaba FailedPrecondition, obtenido %v", err)
	}
	if !strings.Contains(err.Error(), "no sos administrador del grupo") {
		t.Fatalf("el error debía llevar el motivo del proveedor, obtenido %q", err.Error())
	}

	stored, err := fixture.db.ListParticipants(fixture.ctx, groupAdminConversationID)
	if err != nil {
		t.Fatalf("leyendo snapshot: %v", err)
	}
	if len(stored) != 2 {
		t.Fatalf("el snapshot no debía cambiar: %+v", stored)
	}
	for _, p := range stored {
		if p.RemoteID == "u9" {
			t.Fatal("un rechazo no debía agregar participantes del proveedor")
		}
	}
	conv, err := fixture.db.GetConversationByID(fixture.ctx, groupAdminConversationID)
	if err != nil {
		t.Fatalf("leyendo conversación: %v", err)
	}
	if conv.GetTitle() != "Familia" {
		t.Fatalf("un rechazo no debía tocar el título: %q", conv.GetTitle())
	}
	meta, err := fixture.db.GetGroupMeta(fixture.ctx, groupAdminConversationID)
	if err != nil {
		t.Fatalf("leyendo metadatos: %v", err)
	}
	if meta.Description != "descripción original" {
		t.Fatalf("un rechazo no debía tocar la descripción: %q", meta.Description)
	}
	if _, left, err := fixture.db.ConversationLeftAt(fixture.ctx, groupAdminConversationID); err != nil || left {
		t.Fatalf("un rechazo no debía marcar la salida: left=%v err=%v", left, err)
	}
}

// S4/S5: salir rechazado por el proveedor tampoco marca ni vacía nada.
func TestLeaveGroupProviderRejectionKeepsMembership(t *testing.T) {
	fixture := newGroupAdminFixture(t, domain.RoleOwner, pluginsdk.CapabilityGroupAdmin, pluginsdk.CapabilityGroupInfo)
	fixture.client.adminResp = &conduitv1.PluginGroupAdminResponse{Success: false, ErrorMessage: "sin conexión con WhatsApp"}

	_, err := fixture.srv.LeaveGroup(fixture.ctx, &conduitv1.LeaveGroupRequest{ConversationId: groupAdminConversationID})
	if status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("se esperaba FailedPrecondition, obtenido %v", err)
	}
	if !strings.Contains(err.Error(), "sin conexión con WhatsApp") {
		t.Fatalf("el error debía llevar el motivo del proveedor, obtenido %q", err.Error())
	}
	if _, left, err := fixture.db.ConversationLeftAt(fixture.ctx, groupAdminConversationID); err != nil || left {
		t.Fatalf("la salida rechazada no debía marcarse: left=%v err=%v", left, err)
	}
	stored, err := fixture.db.ListParticipants(fixture.ctx, groupAdminConversationID)
	if err != nil {
		t.Fatalf("leyendo snapshot: %v", err)
	}
	if len(stored) != 2 {
		t.Fatalf("la salida rechazada no debía vaciar el snapshot: %+v", stored)
	}
}

// Un rol que el panel no sabe traducir no llega al proveedor.
func TestSetGroupMemberRoleRejectsUnknownRole(t *testing.T) {
	fixture := newGroupAdminFixture(t, domain.RoleOwner, pluginsdk.CapabilityGroupAdmin, pluginsdk.CapabilityGroupInfo)

	_, err := fixture.srv.SetGroupMemberRole(fixture.ctx, &conduitv1.SetGroupMemberRoleRequest{
		ConversationId: groupAdminConversationID,
		RemoteId:       "u1",
		Role:           "superadmin",
	})
	if status.Code(err) != codes.InvalidArgument {
		t.Fatalf("se esperaba InvalidArgument, obtenido %v", err)
	}
	if fixture.client.adminCalls != 0 {
		t.Fatalf("un rol inválido no debía llamar al plugin, llamadas=%d", fixture.client.adminCalls)
	}
}

// S4: una salida confirmada marca la conversación y vacía el snapshot, sin borrar el hilo.
func TestLeaveGroupMarksConversationLeftAndClearsSnapshot(t *testing.T) {
	fixture := newGroupAdminFixture(t, domain.RoleOwner, pluginsdk.CapabilityGroupAdmin, pluginsdk.CapabilityGroupInfo)
	fixture.client.adminResp = &conduitv1.PluginGroupAdminResponse{
		Success: true,
		Title:   "Familia",
		Participants: []*conduitv1.PluginGroupParticipant{
			{RemoteId: "yo", DisplayName: "Yo", Role: "owner", IsSelf: true},
		},
	}

	resp, err := fixture.srv.LeaveGroup(fixture.ctx, &conduitv1.LeaveGroupRequest{ConversationId: groupAdminConversationID})
	if err != nil {
		t.Fatalf("LeaveGroup: %v", err)
	}
	if fixture.client.adminCalls != 1 {
		t.Fatalf("se esperaba una llamada al plugin, obtenidas %d", fixture.client.adminCalls)
	}
	if fixture.client.lastAdminReq.GetOp() != conduitv1.GroupAdminOp_GROUP_ADMIN_OP_LEAVE {
		t.Fatalf("op esperada LEAVE, obtenida %v", fixture.client.lastAdminReq.GetOp())
	}
	if fixture.client.lastAdminReq.GetRemoteId() != "" {
		t.Fatalf("LEAVE no debía llevar remote_id, obtenido %q", fixture.client.lastAdminReq.GetRemoteId())
	}
	if len(resp.GetParticipants()) != 0 || resp.GetMemberCount() != 0 {
		t.Fatalf("el snapshot debía quedar vacío: %+v", resp.GetParticipants())
	}
	if resp.GetConversation().GetLeftAtUnix() == 0 {
		t.Fatal("la respuesta debía marcar la conversación como salida")
	}

	at, left, err := fixture.db.ConversationLeftAt(fixture.ctx, groupAdminConversationID)
	if err != nil || !left || at.IsZero() {
		t.Fatalf("la salida debía persistirse: left=%v at=%v err=%v", left, at, err)
	}
	stored, err := fixture.db.ListParticipants(fixture.ctx, groupAdminConversationID)
	if err != nil {
		t.Fatalf("leyendo snapshot: %v", err)
	}
	if len(stored) != 0 {
		t.Fatalf("el snapshot persistido debía quedar vacío: %+v", stored)
	}

	// El hilo sigue siendo legible: la lectura no se bloquea y expone la marca.
	details, err := fixture.srv.GetConversationDetails(fixture.ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: groupAdminConversationID})
	if err != nil {
		t.Fatalf("GetConversationDetails tras salir: %v", err)
	}
	if details.GetConversation().GetLeftAtUnix() == 0 {
		t.Fatal("GetConversationDetails debía exponer left_at_unix")
	}
}

// S4: enviar a un grupo abandonado se rechaza con motivo; un grupo normal sigue enviando.
func TestSendMessageRefusesLeftGroup(t *testing.T) {
	srv, db := newMediaTestServer(t)
	ctx := context.Background()

	leftConvID := "whatsapp_group_left"
	activeConvID := "whatsapp_group_active"
	for _, id := range []string{leftConvID, activeConvID} {
		if err := db.EnsureConversation(ctx, &domain.Conversation{ID: id, IsGroup: true, Title: "Grupo"}); err != nil {
			t.Fatalf("creando conversación %s: %v", id, err)
		}
	}
	if err := db.MarkConversationLeft(ctx, leftConvID, time.Now()); err != nil {
		t.Fatalf("marcando salida: %v", err)
	}

	_, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{ConversationId: leftConvID, Body: "hola"})
	if status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("se esperaba FailedPrecondition, obtenido %v", err)
	}
	if msg := err.Error(); msg == "" || !strings.Contains(strings.ToLower(msg), "grupo") {
		t.Fatalf("el motivo debía explicar que se salió del grupo, obtenido %q", msg)
	}

	resp, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{ConversationId: activeConvID, Body: "hola"})
	if err != nil {
		t.Fatalf("un grupo activo debía seguir enviando: %v", err)
	}
	if resp.GetMessage() == nil || resp.GetMessage().GetBody() != "hola" {
		t.Fatalf("mensaje inesperado: %+v", resp.GetMessage())
	}
}

// seedDirectoryContacts crea la cuenta y los contactos guardados de la misma cuenta
// y proveedor, más un contacto de otro proveedor que no debe mezclarse.
func seedDirectoryContacts(t *testing.T, db *storage.DB) {
	t.Helper()
	ctx := context.Background()
	now := time.Now()
	if err := db.SaveAccount(ctx, &conduitv1.ProtoAccount{
		Id:       "acc1",
		Provider: conduitv1.Provider_PROVIDER_WHATSAPP,
		Label:    "WhatsApp",
		Status:   "connected",
	}); err != nil {
		t.Fatalf("guardando cuenta: %v", err)
	}
	for _, contact := range []struct {
		id, name, provider, accountID, remoteID string
	}{
		{"contact-ana", "Ana", "whatsapp", "acc1", "u1"},
		{"contact-beto", "Beto", "whatsapp", "acc1", "u3"},
		{"contact-carla", "Carla", "telegram", "acc1", "tg1"},
	} {
		if err := db.SaveContact(ctx, &domain.Contact{ID: contact.id, DisplayName: contact.name, CreatedAt: now, UpdatedAt: now}); err != nil {
			t.Fatalf("guardando contacto %s: %v", contact.id, err)
		}
		if err := db.SaveChannel(ctx, &domain.ContactChannel{
			ID:        "channel-" + contact.id,
			ContactID: contact.id,
			Provider:  domain.Provider(contact.provider),
			AccountID: contact.accountID,
			RemoteID:  contact.remoteID,
			Handle:    "@" + contact.name,
		}); err != nil {
			t.Fatalf("guardando canal %s: %v", contact.id, err)
		}
	}
}

func directoryEntriesByRemote(resp *conduitv1.SearchDirectoryResponse) map[string]*conduitv1.DirectoryEntry {
	byRemote := make(map[string]*conduitv1.DirectoryEntry, len(resp.GetEntries()))
	for _, entry := range resp.GetEntries() {
		byRemote[entry.GetRemoteId()] = entry
	}
	return byRemote
}

// S2: contactos guardados y directorio se mezclan, deduplicados por remote_id.
func TestSearchDirectoryMergesSavedContactsWithDirectory(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedDirectoryContacts(t, db)

	client := &mockGroupAdminClient{dirResp: &conduitv1.PluginSearchDirectoryResponse{
		Entries: []*conduitv1.PluginDirectoryEntry{
			{RemoteId: "u1", DisplayName: "Ana del directorio"},
			{RemoteId: "u2", DisplayName: "Nuevo", Phone: "555"},
		},
	}}
	registerGroupPlugin(t, mgr, "whatsapp", client, pluginsdk.CapabilityContactDirectory)

	resp, err := srv.SearchDirectory(ctx, &conduitv1.SearchDirectoryRequest{AccountId: "acc1", Query: "", Limit: 20})
	if err != nil {
		t.Fatalf("SearchDirectory: %v", err)
	}
	if client.dirCalls != 1 {
		t.Fatalf("se esperaba una consulta al directorio, obtenidas %d", client.dirCalls)
	}
	if client.lastDirReq.GetAccountId() != "acc1" || client.lastDirReq.GetLimit() != 20 {
		t.Fatalf("consulta inesperada al plugin: %+v", client.lastDirReq)
	}
	if resp.GetError() != "" {
		t.Fatalf("error debía quedar vacío, obtenido %q", resp.GetError())
	}
	if len(resp.GetEntries()) != 3 {
		t.Fatalf("se esperaban 3 candidatos (2 guardados + 1 del directorio), obtenidos %d: %+v", len(resp.GetEntries()), resp.GetEntries())
	}
	byRemote := directoryEntriesByRemote(resp)
	ana := byRemote["u1"]
	if ana == nil || !ana.GetIsKnownContact() || ana.GetContactId() != "contact-ana" {
		t.Fatalf("un contacto guardado debía resolverse como conocido: %+v", ana)
	}
	if ana.GetDisplayName() != "Ana" {
		t.Fatalf("el contacto guardado debía conservar su nombre: %q", ana.GetDisplayName())
	}
	known := byRemote["u3"]
	if known == nil || !known.GetIsKnownContact() || known.GetContactId() != "contact-beto" {
		t.Fatalf("falta el segundo contacto guardado: %+v", known)
	}
	directory := byRemote["u2"]
	if directory == nil || directory.GetIsKnownContact() || directory.GetContactId() != "" {
		t.Fatalf("una entrada del directorio no debía inventar contacto: %+v", directory)
	}
	if byRemote["tg1"] != nil {
		t.Fatal("un contacto de otro proveedor no debía aparecer")
	}
}

// S2: sin la capability el selector sigue con los contactos guardados y lo avisa.
func TestSearchDirectoryWithoutCapabilityReturnsSavedContacts(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedDirectoryContacts(t, db)

	client := &mockGroupAdminClient{}
	registerGroupPlugin(t, mgr, "whatsapp", client, pluginsdk.CapabilityGroupInfo)

	resp, err := srv.SearchDirectory(ctx, &conduitv1.SearchDirectoryRequest{AccountId: "acc1"})
	if err != nil {
		t.Fatalf("SearchDirectory no debía fallar: %v", err)
	}
	if client.dirCalls != 0 {
		t.Fatalf("un plugin sin contact_directory no debía ser consultado, llamadas=%d", client.dirCalls)
	}
	if len(resp.GetEntries()) != 2 {
		t.Fatalf("se esperaban los 2 contactos guardados, obtenidos %d", len(resp.GetEntries()))
	}
	if resp.GetError() == "" {
		t.Fatal("el error debía avisar que el directorio no está disponible")
	}
}

// S2: un directorio que falla no anula la búsqueda de contactos guardados.
func TestSearchDirectoryPluginFailureDegradesToSavedContacts(t *testing.T) {
	cases := []struct {
		name   string
		client *mockGroupAdminClient
	}{
		{"error_message", &mockGroupAdminClient{dirResp: &conduitv1.PluginSearchDirectoryResponse{ErrorMessage: "límite del proveedor"}}},
		{"error de grpc", &mockGroupAdminClient{dirErr: errors.New("sin conexión con WhatsApp")}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, db, mgr := newGroupInfoTestServer(t)
			ctx := context.Background()
			seedDirectoryContacts(t, db)
			registerGroupPlugin(t, mgr, "whatsapp", tc.client, pluginsdk.CapabilityContactDirectory)

			resp, err := srv.SearchDirectory(ctx, &conduitv1.SearchDirectoryRequest{AccountId: "acc1"})
			if err != nil {
				t.Fatalf("SearchDirectory no debía fallar: %v", err)
			}
			if len(resp.GetEntries()) != 2 {
				t.Fatalf("se esperaban los 2 contactos guardados, obtenidos %d", len(resp.GetEntries()))
			}
			if resp.GetError() == "" {
				t.Fatal("el error debía informar que el directorio no está disponible")
			}
		})
	}
}

// La consulta filtra los contactos guardados aunque el directorio no esté disponible.
func TestSearchDirectoryFiltersSavedContactsByQuery(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedDirectoryContacts(t, db)
	registerGroupPlugin(t, mgr, "whatsapp", &mockGroupAdminClient{}, pluginsdk.CapabilityGroupInfo)

	resp, err := srv.SearchDirectory(ctx, &conduitv1.SearchDirectoryRequest{AccountId: "acc1", Query: "beto"})
	if err != nil {
		t.Fatalf("SearchDirectory: %v", err)
	}
	if len(resp.GetEntries()) != 1 || resp.GetEntries()[0].GetRemoteId() != "u3" {
		t.Fatalf("la consulta debía dejar sólo a Beto: %+v", resp.GetEntries())
	}
}

// El nombre que el usuario elige al agregar a alguien no lo impone el proveedor: si su
// snapshot confirmado vuelve sin nombre para ese miembro, se usa el pedido en lugar de
// dejar la fila sin nombre en el panel.
func TestAddGroupMemberUsesRequestDisplayNameWhenProviderOmitsIt(t *testing.T) {
	fixture := newGroupAdminFixture(t, domain.RoleOwner, pluginsdk.CapabilityGroupAdmin, pluginsdk.CapabilityGroupInfo)
	fixture.client.adminResp = &conduitv1.PluginGroupAdminResponse{
		Success:  true,
		SelfRole: "owner",
		Participants: []*conduitv1.PluginGroupParticipant{
			{RemoteId: "yo", DisplayName: "Yo", Role: "owner", IsSelf: true},
			{RemoteId: "u2", Role: "member"},
		},
	}

	resp, err := fixture.srv.AddGroupMember(fixture.ctx, &conduitv1.AddGroupMemberRequest{
		ConversationId: groupAdminConversationID,
		RemoteId:       "u2",
		DisplayName:    "Beto",
	})
	if err != nil {
		t.Fatalf("AddGroupMember: %v", err)
	}

	var panelName string
	for _, p := range resp.GetParticipants() {
		if p.GetRemoteId() == "u2" {
			panelName = p.GetDisplayName()
		}
	}
	if panelName != "Beto" {
		t.Fatalf("el nombre pedido debía usarse como respaldo, obtenido %q", panelName)
	}

	stored, err := fixture.db.ListParticipants(fixture.ctx, groupAdminConversationID)
	if err != nil {
		t.Fatalf("leyendo snapshot: %v", err)
	}
	var storedName string
	for _, p := range stored {
		if p.RemoteID == "u2" {
			storedName = p.DisplayName
		}
	}
	if storedName != "Beto" {
		t.Fatalf("el nombre pedido no se persistió, obtenido %q", storedName)
	}
}

// El nombre guardado en la lista de contactos manda sobre el del proveedor: un miembro
// que el usuario ya tiene agendado no debe aparecer con su número de teléfono.
func TestConversationDetailsPrefersSavedContactName(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedGroupConversation(t, db, "whatsapp_group_names", "Familia")

	if err := db.EnsureConversation(ctx, &domain.Conversation{ID: "wa_dm_names", Title: "Ana"}); err != nil {
		t.Fatalf("creando chat 1:1: %v", err)
	}
	contact := &domain.Contact{ID: "contact-ana", DisplayName: "Ana Pérez"}
	if err := db.SaveContact(ctx, contact); err != nil {
		t.Fatalf("creando contacto: %v", err)
	}
	channelID := "channel-ana"
	if err := db.SaveChannel(ctx, &domain.ContactChannel{
		ID:        channelID,
		ContactID: contact.ID,
		Provider:  domain.ProviderWhatsApp,
		AccountID: "acc1",
		RemoteID:  "5491100000001",
	}); err != nil {
		t.Fatalf("guardando canal: %v", err)
	}

	if err := db.ReplaceParticipants(ctx, "whatsapp_group_names", []domain.GroupParticipant{
		{ConversationID: "whatsapp_group_names", RemoteID: "5491100000001", DisplayName: "", Phone: "5491100000001", Role: domain.RoleMember, Provider: "whatsapp", AccountID: "acc1"},
		{ConversationID: "whatsapp_group_names", RemoteID: "5491100000002", DisplayName: "", Phone: "5491100000002", Role: domain.RoleMember, Provider: "whatsapp", AccountID: "acc1"},
	}); err != nil {
		t.Fatalf("sembrando participantes: %v", err)
	}
	registerGroupPlugin(t, mgr, "whatsapp", &mockGroupInfoClient{}, pluginsdk.CapabilityGroupInfo)

	resp, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "whatsapp_group_names"})
	if err != nil {
		t.Fatalf("GetConversationDetails: %v", err)
	}
	names := map[string]string{}
	for _, p := range resp.GetParticipants() {
		names[p.GetRemoteId()] = p.GetDisplayName()
	}
	if names["5491100000001"] != "Ana Pérez" {
		t.Fatalf("el miembro agendado debía mostrarse con el nombre del contacto, obtenido %q", names["5491100000001"])
	}
	if names["5491100000002"] != "" {
		t.Fatalf("un miembro sin contacto no debe inventar nombre, obtenido %q", names["5491100000002"])
	}
}

// S2 (pendiente menor): el límite del directorio se acota a [1..100], con
// default 50, tanto hacia el plugin como al truncar la respuesta.
func TestSearchDirectoryClampsLimit(t *testing.T) {
	fixtureEntries := make([]*conduitv1.PluginDirectoryEntry, 0, 130)
	for i := 0; i < 130; i++ {
		fixtureEntries = append(fixtureEntries, &conduitv1.PluginDirectoryEntry{
			RemoteId:    fmt.Sprintf("dir-%03d", i),
			DisplayName: fmt.Sprintf("Directorio %d", i),
		})
	}
	cases := []struct {
		name      string
		request   int32
		wantLimit int32
	}{
		{"cero usa default", 0, 50},
		{"negativo usa default", -3, 50},
		{"excedido se acota", 500, 100},
		{"válido se respeta", 20, 20},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, db, mgr := newGroupInfoTestServer(t)
			ctx := context.Background()
			seedDirectoryContacts(t, db)
			client := &mockGroupAdminClient{dirResp: &conduitv1.PluginSearchDirectoryResponse{Entries: fixtureEntries}}
			registerGroupPlugin(t, mgr, "whatsapp", client, pluginsdk.CapabilityContactDirectory)

			resp, err := srv.SearchDirectory(ctx, &conduitv1.SearchDirectoryRequest{AccountId: "acc1", Limit: tc.request})
			if err != nil {
				t.Fatalf("SearchDirectory: %v", err)
			}
			if client.lastDirReq.GetLimit() != tc.wantLimit {
				t.Fatalf("el plugin debía recibir limit=%d, recibió %d", tc.wantLimit, client.lastDirReq.GetLimit())
			}
			if len(resp.GetEntries()) > int(tc.wantLimit) {
				t.Fatalf("la respuesta debía quedar en <= %d entradas, quedaron %d", tc.wantLimit, len(resp.GetEntries()))
			}
		})
	}
}
