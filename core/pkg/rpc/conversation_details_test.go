package rpc

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/eventbus"
	"github.com/cestila/ConduitOmniChat/core/pkg/identity"
	"github.com/cestila/ConduitOmniChat/core/pkg/pluginmgr"
	"github.com/cestila/ConduitOmniChat/core/pkg/storage"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type mockGroupInfoClient struct {
	conduitv1.PluginServiceClient
	resp    *conduitv1.PluginGroupInfoResponse
	err     error
	calls   int
	lastReq *conduitv1.PluginGetGroupInfoRequest
}

func (m *mockGroupInfoClient) GetGroupInfo(ctx context.Context, in *conduitv1.PluginGetGroupInfoRequest, opts ...grpc.CallOption) (*conduitv1.PluginGroupInfoResponse, error) {
	m.calls++
	m.lastReq = in
	if m.err != nil {
		return nil, m.err
	}
	return m.resp, nil
}

func newGroupInfoTestServer(t *testing.T) (*Server, *storage.DB, *pluginmgr.Manager) {
	t.Helper()
	db, err := storage.NewDB(filepath.Join(t.TempDir(), "conversation_details.db"))
	if err != nil {
		t.Fatalf("no se pudo crear la base de prueba: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	bus := eventbus.NewBus()
	t.Cleanup(bus.Close)

	graph := identity.NewGraph(db)
	mgr := pluginmgr.NewManager()
	return NewServer(db, bus, graph, mgr), db, mgr
}

// seedGroupConversation creates a group conversation with the given provider prefix.
func seedGroupConversation(t *testing.T, db *storage.DB, id, title string) {
	t.Helper()
	if err := db.EnsureConversation(context.Background(), &domain.Conversation{
		ID:      id,
		IsGroup: true,
		Title:   title,
	}); err != nil {
		t.Fatalf("creando conversación %s: %v", id, err)
	}
}

// registerGroupPlugin registers a running plugin instance with the group_info capability.
func registerGroupPlugin(t *testing.T, mgr *pluginmgr.Manager, provider string, client conduitv1.PluginServiceClient, capabilities ...string) {
	t.Helper()
	mgr.RegisterInstance(provider, &pluginmgr.Instance{
		Name: provider,
		RPC:  client,
		Manifest: &conduitv1.PluginManifest{
			Id:              provider,
			DisplayName:     provider,
			Provider:        providerEnum(provider),
			ProtocolVersion: pluginsdk.ProtocolVersion,
			Capabilities:    capabilities,
		},
	})
}

func providerEnum(provider string) conduitv1.Provider {
	switch provider {
	case "whatsapp":
		return conduitv1.Provider_PROVIDER_WHATSAPP
	case "telegram":
		return conduitv1.Provider_PROVIDER_TELEGRAM
	default:
		return conduitv1.Provider_PROVIDER_UNSPECIFIED
	}
}

func TestGetConversationDetailsRequiresConversationID(t *testing.T) {
	srv, _, _ := newGroupInfoTestServer(t)

	_, err := srv.GetConversationDetails(context.Background(), &conduitv1.GetConversationDetailsRequest{})
	if status.Code(err) != codes.InvalidArgument {
		t.Fatalf("se esperaba InvalidArgument, obtenido %v", err)
	}
}

func TestGetConversationDetailsUnknownConversation(t *testing.T) {
	srv, _, _ := newGroupInfoTestServer(t)

	_, err := srv.GetConversationDetails(context.Background(), &conduitv1.GetConversationDetailsRequest{ConversationId: "no-existe"})
	if status.Code(err) != codes.NotFound {
		t.Fatalf("se esperaba NotFound, obtenido %v", err)
	}
}

// Un chat 1 a 1 no tiene panel de grupo: devuelve la conversación y nada más.
func TestGetConversationDetailsDirectChatHasNoMembers(t *testing.T) {
	srv, db, _ := newGroupInfoTestServer(t)
	ctx := context.Background()
	if err := db.EnsureConversation(ctx, &domain.Conversation{ID: "wa_dm_1", Title: "Ana"}); err != nil {
		t.Fatalf("creando conversación: %v", err)
	}

	resp, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "wa_dm_1"})
	if err != nil {
		t.Fatalf("GetConversationDetails: %v", err)
	}
	if resp.GetConversation().GetTitle() != "Ana" {
		t.Fatalf("conversación inesperada: %+v", resp.GetConversation())
	}
	if len(resp.GetParticipants()) != 0 || resp.GetMemberCount() != 0 {
		t.Fatalf("un 1 a 1 no debía traer miembros: %+v", resp.GetParticipants())
	}
	if resp.GetGroupInfoAvailable() {
		t.Fatal("un 1 a 1 no debía reportar group_info_available")
	}
}

// Sin refresh se sirve el snapshot persistido y no se toca el plugin.
func TestGetConversationDetailsServesPersistedMembers(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedGroupConversation(t, db, "whatsapp_group_1", "Familia")

	if err := db.ReplaceParticipants(ctx, "whatsapp_group_1", []domain.GroupParticipant{
		{ConversationID: "whatsapp_group_1", RemoteID: "u1", DisplayName: "Ana", Role: domain.RoleAdmin, Provider: "whatsapp", AccountID: "acc1"},
		{ConversationID: "whatsapp_group_1", RemoteID: "u2", DisplayName: "Beto", Role: domain.RoleMember, Provider: "whatsapp", AccountID: "acc1"},
	}); err != nil {
		t.Fatalf("sembrando participantes: %v", err)
	}
	client := &mockGroupInfoClient{}
	registerGroupPlugin(t, mgr, "whatsapp", client, pluginsdk.CapabilityGroupInfo)

	resp, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "whatsapp_group_1"})
	if err != nil {
		t.Fatalf("GetConversationDetails: %v", err)
	}
	if client.calls != 0 {
		t.Fatalf("sin refresh no se debía llamar al plugin, llamadas=%d", client.calls)
	}
	if !resp.GetGroupInfoAvailable() {
		t.Fatal("el plugin declara group_info: group_info_available debía ser true")
	}
	if resp.GetMemberCount() != 2 {
		t.Fatalf("member_count esperado 2, obtenido %d", resp.GetMemberCount())
	}
	if resp.GetParticipants()[0].GetRemoteId() != "u1" || resp.GetParticipants()[0].GetRole() != domain.RoleAdmin {
		t.Fatalf("primer miembro inesperado: %+v", resp.GetParticipants()[0])
	}
	if resp.GetRefreshError() != "" {
		t.Fatalf("refresh_error debía estar vacío, obtenido %q", resp.GetRefreshError())
	}
}

// El refresco actualiza metadatos y reemplaza el snapshot con lo que reporta el proveedor.
func TestGetConversationDetailsRefreshReplacesSnapshot(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedGroupConversation(t, db, "whatsapp_group_2", "Nombre viejo")
	if err := db.ReplaceParticipants(ctx, "whatsapp_group_2", []domain.GroupParticipant{
		{ConversationID: "whatsapp_group_2", RemoteID: "obsoleto", DisplayName: "Ya no está", Role: domain.RoleMember},
	}); err != nil {
		t.Fatalf("sembrando participantes: %v", err)
	}

	client := &mockGroupInfoClient{resp: &conduitv1.PluginGroupInfoResponse{
		Title:       "Familia",
		Description: "Los sábados hay asado",
		AvatarUrl:   "https://cdn/grupo.png",
		SelfRole:    "admin",
		Participants: []*conduitv1.PluginGroupParticipant{
			{RemoteId: "u1", DisplayName: "Ana", Role: "administrator"},
			{RemoteId: "yo", DisplayName: "Yo", Role: "admin", IsSelf: true},
		},
	}}
	registerGroupPlugin(t, mgr, "whatsapp", client, pluginsdk.CapabilityGroupInfo)

	resp, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "whatsapp_group_2", Refresh: true})
	if err != nil {
		t.Fatalf("GetConversationDetails: %v", err)
	}
	if client.calls != 1 {
		t.Fatalf("se esperaba una llamada al plugin, obtenidas %d", client.calls)
	}
	if got := client.lastReq.GetChatId(); got != "group_2" {
		t.Fatalf("chat_id esperado group_2, obtenido %q", got)
	}
	if resp.GetDescription() != "Los sábados hay asado" {
		t.Fatalf("description no persistida: %q", resp.GetDescription())
	}
	if resp.GetSelfRole() != domain.RoleAdmin {
		t.Fatalf("self_role esperado admin, obtenido %q", resp.GetSelfRole())
	}
	if resp.GetMemberCount() != 2 {
		t.Fatalf("member_count esperado 2, obtenido %d", resp.GetMemberCount())
	}
	for _, p := range resp.GetParticipants() {
		if p.GetRemoteId() == "obsoleto" {
			t.Fatal("el miembro obsoleto debía desaparecer del snapshot")
		}
	}
	// "administrator" no es un rol conocido: cae a unknown en lugar de romper el panel.
	roles := map[string]string{}
	for _, p := range resp.GetParticipants() {
		roles[p.GetRemoteId()] = p.GetRole()
	}
	if roles["u1"] != domain.RoleUnknown {
		t.Fatalf("un rol desconocido debía normalizarse a unknown, obtenido %q", roles["u1"])
	}
	if roles["yo"] != domain.RoleAdmin {
		t.Fatalf("el rol propio debía conservarse, obtenido %q", roles["yo"])
	}

	// El refresco quedó persistido: una lectura sin refresh ya trae todo.
	again, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "whatsapp_group_2"})
	if err != nil {
		t.Fatalf("segunda lectura: %v", err)
	}
	if again.GetDescription() != "Los sábados hay asado" || again.GetMemberCount() != 2 {
		t.Fatalf("el snapshot no quedó persistido: %+v", again)
	}
}

// El panel se arma con la conversación de la respuesta: si el refresco trajo título o
// avatar nuevos, la respuesta también los trae y no solo la base.
func TestGetConversationDetailsRefreshReturnsUpdatedConversation(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedGroupConversation(t, db, "whatsapp_group_6", "Nombre viejo")

	client := &mockGroupInfoClient{resp: &conduitv1.PluginGroupInfoResponse{
		Title:     "Nombre nuevo",
		AvatarUrl: "https://cdn/nuevo.png",
		SelfRole:  "admin",
		Participants: []*conduitv1.PluginGroupParticipant{
			{RemoteId: "u1", DisplayName: "Ana", Role: "admin"},
		},
	}}
	registerGroupPlugin(t, mgr, "whatsapp", client, pluginsdk.CapabilityGroupInfo)

	resp, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "whatsapp_group_6", Refresh: true})
	if err != nil {
		t.Fatalf("GetConversationDetails: %v", err)
	}
	if got := resp.GetConversation().GetTitle(); got != "Nombre nuevo" {
		t.Fatalf("el título de la respuesta quedó viejo: %q", got)
	}
	if got := resp.GetConversation().GetAvatarUrl(); got != "https://cdn/nuevo.png" {
		t.Fatalf("el avatar de la respuesta quedó viejo: %q", got)
	}
}

// Si el proveedor falla, el panel sigue mostrando el snapshot con el motivo del fallo.
func TestGetConversationDetailsRefreshFailureServesPersistedData(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedGroupConversation(t, db, "telegram_group_1", "Equipo")
	if err := db.ReplaceParticipants(ctx, "telegram_group_1", []domain.GroupParticipant{
		{ConversationID: "telegram_group_1", RemoteID: "u9", DisplayName: "Carla", Role: domain.RoleOwner, IsSelf: true},
	}); err != nil {
		t.Fatalf("sembrando participantes: %v", err)
	}
	registerGroupPlugin(t, mgr, "telegram", &mockGroupInfoClient{err: errors.New("sin conexión con Telegram")}, pluginsdk.CapabilityGroupInfo)

	resp, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "telegram_group_1", Refresh: true})
	if err != nil {
		t.Fatalf("GetConversationDetails no debía fallar: %v", err)
	}
	if resp.GetRefreshError() != "sin conexión con Telegram" {
		t.Fatalf("refresh_error esperado con el motivo del plugin, obtenido %q", resp.GetRefreshError())
	}
	if resp.GetMemberCount() != 1 || resp.GetParticipants()[0].GetRemoteId() != "u9" {
		t.Fatalf("el snapshot persistido debía sobrevivir al fallo: %+v", resp.GetParticipants())
	}
	if resp.GetSelfRole() != domain.RoleOwner {
		t.Fatalf("self_role debía derivarse del miembro propio persistido, obtenido %q", resp.GetSelfRole())
	}
}

// Un plugin sin la capacidad no se consulta nunca y el panel lo informa.
func TestGetConversationDetailsWithoutGroupInfoCapability(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedGroupConversation(t, db, "whatsapp_group_3", "Vecinos")

	client := &mockGroupInfoClient{resp: &conduitv1.PluginGroupInfoResponse{Title: "No debería usarse"}}
	registerGroupPlugin(t, mgr, "whatsapp", client, "reactions", "media")

	resp, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "whatsapp_group_3", Refresh: true})
	if err != nil {
		t.Fatalf("GetConversationDetails: %v", err)
	}
	if client.calls != 0 {
		t.Fatalf("un plugin sin group_info no debía ser consultado, llamadas=%d", client.calls)
	}
	if resp.GetGroupInfoAvailable() {
		t.Fatal("group_info_available debía ser false")
	}
	if resp.GetRefreshError() != "" {
		t.Fatalf("sin capacidad no hay fallo que reportar, obtenido %q", resp.GetRefreshError())
	}
}

// Un miembro que ya es contacto conocido se resuelve a su canal para iniciar chat.
func TestGetConversationDetailsResolvesKnownMemberChannel(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedGroupConversation(t, db, "whatsapp_group_4", "Familia")

	if err := db.SaveContact(ctx, &domain.Contact{ID: "contact-ana", DisplayName: "Ana", CreatedAt: time.Now(), UpdatedAt: time.Now()}); err != nil {
		t.Fatalf("creando contacto: %v", err)
	}
	if err := db.SaveChannel(ctx, &domain.ContactChannel{
		ID:        "channel-ana",
		ContactID: "contact-ana",
		Provider:  domain.ProviderWhatsApp,
		AccountID: "acc1",
		RemoteID:  "5491100000001",
	}); err != nil {
		t.Fatalf("creando canal: %v", err)
	}

	client := &mockGroupInfoClient{resp: &conduitv1.PluginGroupInfoResponse{
		Title: "Familia",
		Participants: []*conduitv1.PluginGroupParticipant{
			{RemoteId: "5491100000001", DisplayName: "Ana", Role: "member"},
			{RemoteId: "5491100000002", DisplayName: "Desconocido", Role: "member"},
		},
	}}
	registerGroupPlugin(t, mgr, "whatsapp", client, pluginsdk.CapabilityGroupInfo)

	resp, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "whatsapp_group_4", Refresh: true})
	if err != nil {
		t.Fatalf("GetConversationDetails: %v", err)
	}

	byRemote := map[string]*conduitv1.GroupParticipant{}
	for _, p := range resp.GetParticipants() {
		byRemote[p.GetRemoteId()] = p
	}
	known := byRemote["5491100000001"]
	if known == nil || known.GetChannelId() != "channel-ana" || known.GetContactId() != "contact-ana" {
		t.Fatalf("el miembro conocido debía resolver canal y contacto: %+v", known)
	}
	unknown := byRemote["5491100000002"]
	if unknown == nil {
		t.Fatal("falta el miembro desconocido")
	}
	if unknown.GetChannelId() != "" || unknown.GetContactId() != "" {
		t.Fatalf("un miembro desconocido no debía inventar canal: %+v", unknown)
	}
}

// Un miembro sin identificador no rompe el refresco del resto.
func TestGetConversationDetailsSkipsMalformedMember(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	seedGroupConversation(t, db, "whatsapp_group_5", "Familia")

	client := &mockGroupInfoClient{resp: &conduitv1.PluginGroupInfoResponse{
		Participants: []*conduitv1.PluginGroupParticipant{
			{RemoteId: "", DisplayName: "Sin id", Role: "member"},
			{RemoteId: "u1", DisplayName: "Ana", Role: "member"},
		},
	}}
	registerGroupPlugin(t, mgr, "whatsapp", client, pluginsdk.CapabilityGroupInfo)

	resp, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: "whatsapp_group_5", Refresh: true})
	if err != nil {
		t.Fatalf("GetConversationDetails: %v", err)
	}
	if resp.GetRefreshError() != "" {
		t.Fatalf("refresh_error debía quedar vacío, obtenido %q", resp.GetRefreshError())
	}
	if resp.GetMemberCount() != 1 || resp.GetParticipants()[0].GetRemoteId() != "u1" {
		t.Fatalf("se esperaba sólo el miembro válido: %+v", resp.GetParticipants())
	}
}
