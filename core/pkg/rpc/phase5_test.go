package rpc

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/eventbus"
	"github.com/cestila/ConduitOmniChat/core/pkg/storage"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"google.golang.org/grpc"
)

type mockPhase5Client struct {
	conduitv1.PluginServiceClient
	mu sync.Mutex

	createGroupResp *conduitv1.PluginCreateGroupResponse
	lastInviteReq   *conduitv1.PluginManageInviteLinkRequest
	lastMemberReq   *conduitv1.PluginManageGroupMemberRequest
	lastTopicReq    *conduitv1.PluginForumTopicsRequest
	commentsResp    *conduitv1.PluginPostCommentsResponse
	interactiveResp *conduitv1.PluginInteractiveResponse
	blockCalls      int
	profileCalls    int
	authCalls       int
	outgoingCalls   int
	lastOutgoingReq *conduitv1.OutgoingMessageRequest
	failUpdate      bool
}

func (m *mockPhase5Client) CreateGroup(ctx context.Context, in *conduitv1.PluginCreateGroupRequest, opts ...grpc.CallOption) (*conduitv1.PluginCreateGroupResponse, error) {
	if m.createGroupResp != nil {
		return m.createGroupResp, nil
	}
	return &conduitv1.PluginCreateGroupResponse{Success: true, RemoteChatId: "g-new", Title: in.GetTitle()}, nil
}

func (m *mockPhase5Client) UpdateGroupInfo(ctx context.Context, in *conduitv1.PluginUpdateGroupInfoRequest, opts ...grpc.CallOption) (*conduitv1.PluginUpdateGroupInfoResponse, error) {
	if m.failUpdate {
		return &conduitv1.PluginUpdateGroupInfoResponse{Success: false, ErrorMessage: "sin permiso"}, nil
	}
	return &conduitv1.PluginUpdateGroupInfoResponse{Success: true}, nil
}

func (m *mockPhase5Client) ManageInviteLink(ctx context.Context, in *conduitv1.PluginManageInviteLinkRequest, opts ...grpc.CallOption) (*conduitv1.PluginManageInviteLinkResponse, error) {
	m.lastInviteReq = in
	return &conduitv1.PluginManageInviteLinkResponse{Success: true, Link: "https://chat.example/" + in.GetAction()}, nil
}

func (m *mockPhase5Client) ManageGroupMember(ctx context.Context, in *conduitv1.PluginManageGroupMemberRequest, opts ...grpc.CallOption) (*conduitv1.PluginManageGroupMemberResponse, error) {
	m.lastMemberReq = in
	return &conduitv1.PluginManageGroupMemberResponse{Success: true}, nil
}

func (m *mockPhase5Client) ManageForumTopics(ctx context.Context, in *conduitv1.PluginForumTopicsRequest, opts ...grpc.CallOption) (*conduitv1.PluginForumTopicsResponse, error) {
	m.lastTopicReq = in
	topics := []*conduitv1.ForumTopic{{Id: "1", Title: "General"}, {Id: "2", Title: in.GetTitle()}}
	return &conduitv1.PluginForumTopicsResponse{Success: true, Topics: topics}, nil
}

func (m *mockPhase5Client) GetPostComments(ctx context.Context, in *conduitv1.PluginPostCommentsRequest, opts ...grpc.CallOption) (*conduitv1.PluginPostCommentsResponse, error) {
	if m.commentsResp != nil {
		return m.commentsResp, nil
	}
	return &conduitv1.PluginPostCommentsResponse{Success: true, DiscussionChatId: "-100", Comments: []*conduitv1.PluginComment{{RemoteMessageId: "c1", Body: "Buen post", SentAtUnix: 1700000000}}}, nil
}

func (m *mockPhase5Client) SendInteractiveMessage(ctx context.Context, in *conduitv1.PluginInteractiveRequest, opts ...grpc.CallOption) (*conduitv1.PluginInteractiveResponse, error) {
	if m.interactiveResp != nil {
		return m.interactiveResp, nil
	}
	return &conduitv1.PluginInteractiveResponse{Success: true, RemoteMessageId: "inter-1"}, nil
}

func (m *mockPhase5Client) BlockContact(ctx context.Context, in *conduitv1.PluginBlockContactRequest, opts ...grpc.CallOption) (*conduitv1.PluginBlockContactResponse, error) {
	m.blockCalls++
	return &conduitv1.PluginBlockContactResponse{Success: true}, nil
}

func (m *mockPhase5Client) UpdateOwnProfile(ctx context.Context, in *conduitv1.PluginUpdateOwnProfileRequest, opts ...grpc.CallOption) (*conduitv1.PluginUpdateOwnProfileResponse, error) {
	m.profileCalls++
	return &conduitv1.PluginUpdateOwnProfileResponse{Success: true}, nil
}

func (m *mockPhase5Client) SubmitAuthStep(ctx context.Context, in *conduitv1.PluginSubmitAuthStepRequest, opts ...grpc.CallOption) (*conduitv1.PluginSubmitAuthStepResponse, error) {
	m.authCalls++
	if in.GetStepId() == "phone_code" {
		return &conduitv1.PluginSubmitAuthStepResponse{Success: true, NextStep: "password", Message: "Ingresá tu contraseña 2FA"}, nil
	}
	return &conduitv1.PluginSubmitAuthStepResponse{Success: true, Message: "Sesión iniciada"}, nil
}

func (m *mockPhase5Client) SendOutgoingMessage(ctx context.Context, in *conduitv1.OutgoingMessageRequest, opts ...grpc.CallOption) (*conduitv1.OutgoingMessageResponse, error) {
	m.mu.Lock()
	m.outgoingCalls++
	m.lastOutgoingReq = in
	m.mu.Unlock()
	return &conduitv1.OutgoingMessageResponse{Success: true, RemoteMessageId: "out-1"}, nil
}

func (m *mockPhase5Client) getLastOutgoingReq() *conduitv1.OutgoingMessageRequest {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.lastOutgoingReq
}

func (m *mockPhase5Client) getOutgoingSnapshot() (int, *conduitv1.OutgoingMessageRequest) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.outgoingCalls, m.lastOutgoingReq
}

func newPhase5Fixture(t *testing.T, selfRole string) (*Server, *storage.DB, *mockPhase5Client, string, string) {
	t.Helper()
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	accountID := "acc-wa-1"
	if err := db.SaveAccount(ctx, &conduitv1.ProtoAccount{Id: accountID, Provider: conduitv1.Provider_PROVIDER_WHATSAPP, Label: "WA"}); err != nil {
		t.Fatalf("guardando cuenta: %v", err)
	}
	channelID := "chan-group-1"
	if err := db.SaveChannel(ctx, &domain.ContactChannel{ID: channelID, Provider: domain.ProviderWhatsApp, AccountID: accountID, RemoteID: "grupo@g.us", IsPreferred: true}); err != nil {
		t.Fatalf("guardando canal: %v", err)
	}
	convID := "whatsapp:grupo@g.us"
	if err := db.EnsureConversation(ctx, &domain.Conversation{ID: convID, IsGroup: true, Title: "Familia", ActiveChannelID: &channelID, ServerID: "grupo@g.us", ChannelType: "group", Description: "desc original"}); err != nil {
		t.Fatalf("guardando conversación: %v", err)
	}
	if err := db.ReplaceParticipants(ctx, convID, []domain.GroupParticipant{
		{ConversationID: convID, RemoteID: "yo", DisplayName: "Yo", Role: selfRole, IsSelf: true, Provider: "whatsapp", AccountID: accountID},
		{ConversationID: convID, RemoteID: "u1", DisplayName: "Ana", Role: domain.RoleMember, Provider: "whatsapp", AccountID: accountID},
	}); err != nil {
		t.Fatalf("participantes: %v", err)
	}
	client := &mockPhase5Client{}
	caps := []string{
		pluginsdk.CapabilityGroupCreate, pluginsdk.CapabilityGroupManage, pluginsdk.CapabilityGroupAdmin,
		pluginsdk.CapabilityInviteLinks, pluginsdk.CapabilityGroupModeration, pluginsdk.CapabilityForumTopics,
		pluginsdk.CapabilityPostComments, pluginsdk.CapabilityInteractive, pluginsdk.CapabilityBlockContact,
		pluginsdk.CapabilityProfileEdit, pluginsdk.CapabilityAuthInteractive, pluginsdk.CapabilityGroupInfo,
	}
	registerGroupPlugin(t, mgr, "whatsapp", client, caps...)
	return srv, db, client, accountID, convID
}

func TestCreateGroupAndEvents(t *testing.T) {
	srv, db, client, accountID, _ := newPhase5Fixture(t, domain.RoleAdmin)
	ctx := context.Background()
	sub := srv.bus.Subscribe(eventbus.EventGroupUpdated)
	defer srv.bus.Unsubscribe(eventbus.EventGroupUpdated, sub)

	resp, err := srv.CreateGroup(ctx, &conduitv1.CreateGroupRequest{AccountId: accountID, Title: "Equipo", Description: "nuevo", ParticipantRemoteIds: []string{"u1"}})
	if err != nil {
		t.Fatalf("CreateGroup: %v", err)
	}
	if !resp.GetSuccess() || resp.GetConversation() == nil || resp.GetConversation().GetTitle() != "Equipo" {
		t.Fatalf("respuesta inesperada: %+v", resp)
	}
	if conv, err := db.GetConversationByID(ctx, resp.GetConversation().GetId()); err != nil || conv == nil || !conv.GetIsGroup() {
		t.Fatalf("grupo no persistido: %v %+v", err, conv)
	}
	select {
	case ev := <-sub:
		if ge, ok := ev.Payload.(*conduitv1.GroupUpdatedEvent); !ok || ge.GetTitle() != "Equipo" {
			t.Fatalf("evento group.updated inesperado: %+v", ev.Payload)
		}
	case <-time.After(time.Second):
		t.Fatal("no se emitió group.updated")
	}
	if _, err := srv.CreateGroup(ctx, &conduitv1.CreateGroupRequest{AccountId: accountID, Title: " "}); err == nil {
		t.Fatal("título vacío debía fallar")
	}
	if _, err := srv.CreateGroup(ctx, &conduitv1.CreateGroupRequest{AccountId: accountID, Title: "X"}); err == nil {
		t.Fatal("sin participantes debía fallar")
	}
	_ = client
}

func TestUpdateGroupInfoAndModerationGating(t *testing.T) {
	srv, db, client, _, convID := newPhase5Fixture(t, domain.RoleAdmin)
	ctx := context.Background()
	resp, err := srv.UpdateGroupInfo(ctx, &conduitv1.UpdateGroupInfoRequest{ConversationId: convID, SetTitle: true, Title: "Nuevo nombre", SetDescription: true, Description: "nueva desc"})
	if err != nil || !resp.GetSuccess() {
		t.Fatalf("UpdateGroupInfo: %v %+v", err, resp)
	}
	details, err := srv.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: convID})
	if err != nil || details.GetConversation().GetTitle() != "Nuevo nombre" || details.GetDescription() != "nueva desc" {
		t.Fatalf("metadatos sin actualizar: %v %+v", err, details)
	}
	if _, err := srv.UpdateGroupInfo(ctx, &conduitv1.UpdateGroupInfoRequest{ConversationId: convID}); err == nil {
		t.Fatal("sin cambios debía fallar")
	}
	client.failUpdate = true
	if _, err := srv.UpdateGroupInfo(ctx, &conduitv1.UpdateGroupInfoRequest{ConversationId: convID, SetTitle: true, Title: "Otro"}); err == nil {
		t.Fatal("rechazo del proveedor debía devolver error")
	}
	client.failUpdate = false

	// Moderación: admin puede banear/silenciar; member no.
	if _, err := srv.ManageGroupMember(ctx, &conduitv1.ManageGroupMemberRequest{ConversationId: convID, RemoteId: "u1", Action: "ban"}); err != nil {
		t.Fatalf("ban: %v", err)
	}
	if client.lastMemberReq.GetRemoteChatId() != "grupo@g.us" || client.lastMemberReq.GetAction() != "ban" {
		t.Fatalf("pedido de moderación inesperado: %+v", client.lastMemberReq)
	}
	if _, err := srv.ManageGroupMember(ctx, &conduitv1.ManageGroupMemberRequest{ConversationId: convID, RemoteId: "u1", Action: "silenciar"}); err == nil {
		t.Fatal("acción inválida debía fallar")
	}
	if err := db.ReplaceParticipants(ctx, convID, []domain.GroupParticipant{{ConversationID: convID, RemoteID: "yo", Role: domain.RoleMember, IsSelf: true}}); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.ManageGroupMember(ctx, &conduitv1.ManageGroupMemberRequest{ConversationId: convID, RemoteId: "u1", Action: "mute", DurationSeconds: 60}); err == nil {
		t.Fatal("member no podía moderar")
	}
}

func TestInviteLinkForumTopicsAndComments(t *testing.T) {
	srv, _, client, accountID, convID := newPhase5Fixture(t, domain.RoleAdmin)
	ctx := context.Background()
	link, err := srv.ManageInviteLink(ctx, &conduitv1.ManageInviteLinkRequest{ConversationId: convID, Action: "get"})
	if err != nil || link.GetLink() != "https://chat.example/get" {
		t.Fatalf("get link: %v %+v", err, link)
	}
	joined, err := srv.ManageInviteLink(ctx, &conduitv1.ManageInviteLinkRequest{Action: "join", Link: "https://chat.whatsapp.com/abc", AccountId: accountID})
	if err != nil || !joined.GetSuccess() || client.lastInviteReq.GetAction() != "join" {
		t.Fatalf("join: %v %+v req=%+v", err, joined, client.lastInviteReq)
	}
	if _, err := srv.ManageInviteLink(ctx, &conduitv1.ManageInviteLinkRequest{ConversationId: convID, Action: "borrar"}); err == nil {
		t.Fatal("acción inválida debía fallar")
	}

	topics, err := srv.ListForumTopics(ctx, &conduitv1.ListForumTopicsRequest{ConversationId: convID})
	if err != nil || len(topics.GetTopics()) == 0 {
		t.Fatalf("ListForumTopics: %v %+v", err, topics)
	}
	created, err := srv.ManageForumTopic(ctx, &conduitv1.ManageForumTopicRequest{ConversationId: convID, Action: "create", Title: "Nuevo tema"})
	if err != nil || !created.GetSuccess() || client.lastTopicReq.GetAction() != "create" || created.GetTopic() == nil {
		t.Fatalf("ManageForumTopic: %v %+v req=%+v", err, created, client.lastTopicReq)
	}
	if _, err := srv.ManageForumTopic(ctx, &conduitv1.ManageForumTopicRequest{ConversationId: convID, Action: "close"}); err == nil {
		t.Fatal("close sin topic_id debía fallar")
	}

	comments, err := srv.GetPostComments(ctx, &conduitv1.GetPostCommentsRequest{ConversationId: convID, MessageId: "remote-1"})
	if err != nil || len(comments.GetComments()) != 1 || comments.GetComments()[0].GetBody() != "Buen post" || comments.GetDiscussionChatId() != "-100" {
		t.Fatalf("GetPostComments: %v %+v", err, comments)
	}
}

func TestBotCommandsInteractiveAndScheduled(t *testing.T) {
	srv, db, client, _, convID := newPhase5Fixture(t, domain.RoleAdmin)
	ctx := context.Background()
	cmds, err := srv.ListBotCommands(ctx, &conduitv1.ListBotCommandsRequest{ConversationId: convID})
	if err != nil || len(cmds.GetCommands()) == 0 {
		t.Fatalf("ListBotCommands: %v %+v", err, cmds)
	}
	foundSchedule := false
	for _, c := range cmds.GetCommands() {
		if c.GetCommand() == "schedule" {
			foundSchedule = true
		}
	}
	if !foundSchedule {
		t.Fatal("faltó /schedule")
	}

	inter, err := srv.SendInteractiveMessage(ctx, &conduitv1.SendInteractiveMessageRequest{
		ConversationId: convID, Kind: "buttons", Body: "Elegí", Buttons: []*conduitv1.InteractiveButton{{Id: "b1", Text: "Sí"}, {Id: "b2", Text: "No"}},
	})
	if err != nil || !inter.GetSuccess() || inter.GetMessage() == nil || len(inter.GetMessage().GetButtonRows()) == 0 {
		t.Fatalf("SendInteractiveMessage: %v %+v", err, inter)
	}
	if _, err := srv.SendInteractiveMessage(ctx, &conduitv1.SendInteractiveMessageRequest{ConversationId: convID, Kind: "buttons", Body: "x"}); err == nil {
		t.Fatal("buttons sin botones debía fallar")
	}

	// Envío programado: se guarda, se lista, se cancela y al vencer se despacha.
	future := time.Now().Add(2 * time.Minute).Unix()
	sched, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{ConversationId: convID, Body: "hola futuro", ScheduleAtUnix: future})
	if err != nil || sched.GetScheduled() == nil || sched.GetScheduled().GetBody() != "hola futuro" {
		t.Fatalf("programar: %v %+v", err, sched)
	}
	if len(sched.GetMessage().GetId()) != 0 {
		t.Fatal("un programado no debe crear mensaje inmediato")
	}
	list, err := srv.ListScheduledMessages(ctx, &conduitv1.ListScheduledMessagesRequest{ConversationId: convID})
	if err != nil || len(list.GetMessages()) != 1 {
		t.Fatalf("listar programados: %v %+v", err, list)
	}
	if processed, err := srv.ProcessDueScheduledMessages(ctx, time.Now().Add(3*time.Minute)); err != nil || processed != 1 {
		t.Fatalf("procesar programados: %v %d", err, processed)
	}
	schedDeadline := time.Now().Add(time.Second)
	for time.Now().Before(schedDeadline) {
		if calls, last := client.getOutgoingSnapshot(); calls == 1 && last.GetBody() == "hola futuro" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if calls, last := client.getOutgoingSnapshot(); calls != 1 || last.GetBody() != "hola futuro" {
		t.Fatalf("no se despachó al plugin: %d %+v", calls, last)
	}
	rest, _ := srv.ListScheduledMessages(ctx, &conduitv1.ListScheduledMessagesRequest{ConversationId: convID})
	if len(rest.GetMessages()) != 0 {
		t.Fatal("el programado debía eliminarse tras enviarse")
	}
	if _, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{ConversationId: convID, Body: "pasado", ScheduleAtUnix: time.Now().Add(-time.Minute).Unix()}); err == nil {
		t.Fatal("programar en el pasado debía fallar")
	}
	sched2, _ := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{ConversationId: convID, Body: "cancelame", ScheduleAtUnix: future})
	cancelled, err := srv.CancelScheduledMessage(ctx, &conduitv1.CancelScheduledMessageRequest{Id: sched2.GetScheduled().GetId()})
	if err != nil || !cancelled.GetSuccess() {
		t.Fatalf("cancelar: %v %+v", err, cancelled)
	}
	stored, _ := db.ListScheduledMessages(ctx, convID)
	if len(stored) != 0 {
		t.Fatal("el programado cancelado quedó en la base")
	}
	// Silencioso llega al plugin.
	if _, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{ConversationId: convID, Body: "shh", Silent: true}); err != nil {
		t.Fatalf("envío silencioso: %v", err)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if last := client.getLastOutgoingReq(); last != nil && last.GetBody() == "shh" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if last := client.getLastOutgoingReq(); last == nil || last.GetBody() != "shh" || !last.GetSilent() {
		t.Fatalf("silent no llegó al plugin: %+v", last)
	}
}

func TestBlockContactProfileAndAuthStep(t *testing.T) {
	srv, db, client, accountID, _ := newPhase5Fixture(t, domain.RoleAdmin)
	ctx := context.Background()
	contactID := "contact-1"
	if err := db.SaveContact(ctx, &domain.Contact{ID: contactID, DisplayName: "Ana"}); err != nil {
		t.Fatalf("contacto: %v", err)
	}
	if err := db.SaveChannel(ctx, &domain.ContactChannel{ID: "chan-contact-1", ContactID: contactID, Provider: domain.ProviderWhatsApp, AccountID: accountID, RemoteID: "54911@s.whatsapp.net", IsPreferred: true}); err != nil {
		t.Fatalf("canal contacto: %v", err)
	}
	resp, err := srv.BlockContact(ctx, &conduitv1.BlockContactRequest{ContactId: contactID, Blocked: true})
	if err != nil || !resp.GetSuccess() || client.blockCalls != 1 {
		t.Fatalf("BlockContact: %v %+v calls=%d", err, resp, client.blockCalls)
	}
	if _, err := srv.BlockContact(ctx, &conduitv1.BlockContactRequest{ContactId: "nope", Blocked: true}); err == nil {
		t.Fatal("contacto inexistente debía fallar")
	}

	profile, err := srv.UpdateOwnProfile(ctx, &conduitv1.UpdateOwnProfileRequest{AccountId: accountID, SetDisplayName: true, DisplayName: "Nuevo", SetBio: true, Bio: "hola"})
	if err != nil || !profile.GetSuccess() || client.profileCalls != 1 || profile.GetDisplayName() != "Nuevo" {
		t.Fatalf("UpdateOwnProfile: %v %+v", err, profile)
	}
	if _, err := srv.UpdateOwnProfile(ctx, &conduitv1.UpdateOwnProfileRequest{AccountId: accountID}); err == nil {
		t.Fatal("sin cambios debía fallar")
	}

	step, err := srv.SubmitAuthStep(ctx, &conduitv1.SubmitAuthStepRequest{AccountId: accountID, StepId: "phone_code", Value: "12345"})
	if err != nil || !step.GetSuccess() || step.GetNextStep() != "password" || client.authCalls != 1 {
		t.Fatalf("SubmitAuthStep: %v %+v", err, step)
	}
	if _, err := srv.SubmitAuthStep(ctx, &conduitv1.SubmitAuthStepRequest{AccountId: accountID, StepId: "phone_code"}); err == nil {
		t.Fatal("value vacío debía fallar")
	}
	if strings.TrimSpace(contactID) == "" {
		t.Fatal("fixture inválido")
	}
}
