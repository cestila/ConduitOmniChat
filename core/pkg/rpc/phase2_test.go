package rpc

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/pluginmgr"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type fakePhase2Client struct {
	conduitv1.PluginServiceClient
	deleteCalls    []*conduitv1.PluginDeleteMessageRequest
	actionCalls    []*conduitv1.PluginChatActionRequest
	forwardCalls   []*conduitv1.PluginForwardMessageRequest
	forwardResp    *conduitv1.PluginForwardMessageResponse
	forwardErr     error
	saveDraftCalls []*conduitv1.PluginSaveDraftRequest
	clearDraftHits int
}

func (f *fakePhase2Client) SendOutgoingMessage(_ context.Context, _ *conduitv1.OutgoingMessageRequest, _ ...grpc.CallOption) (*conduitv1.OutgoingMessageResponse, error) {
	return &conduitv1.OutgoingMessageResponse{Success: true, RemoteMessageId: "r-sent"}, nil
}

func (f *fakePhase2Client) DeleteMessage(_ context.Context, in *conduitv1.PluginDeleteMessageRequest, _ ...grpc.CallOption) (*conduitv1.PluginDeleteMessageResponse, error) {
	f.deleteCalls = append(f.deleteCalls, in)
	return &conduitv1.PluginDeleteMessageResponse{Success: true}, nil
}

func (f *fakePhase2Client) SendChatAction(_ context.Context, in *conduitv1.PluginChatActionRequest, _ ...grpc.CallOption) (*conduitv1.PluginChatActionResponse, error) {
	f.actionCalls = append(f.actionCalls, in)
	return &conduitv1.PluginChatActionResponse{Success: true}, nil
}

func (f *fakePhase2Client) ForwardMessage(_ context.Context, in *conduitv1.PluginForwardMessageRequest, _ ...grpc.CallOption) (*conduitv1.PluginForwardMessageResponse, error) {
	f.forwardCalls = append(f.forwardCalls, in)
	if f.forwardErr != nil {
		return nil, f.forwardErr
	}
	if f.forwardResp != nil {
		return f.forwardResp, nil
	}
	return &conduitv1.PluginForwardMessageResponse{Success: false, ErrorMessage: "no soportado"}, nil
}

func (f *fakePhase2Client) SaveDraft(_ context.Context, in *conduitv1.PluginSaveDraftRequest, _ ...grpc.CallOption) (*conduitv1.PluginSaveDraftResponse, error) {
	f.saveDraftCalls = append(f.saveDraftCalls, in)
	return &conduitv1.PluginSaveDraftResponse{Success: true}, nil
}

func (f *fakePhase2Client) ClearDraft(_ context.Context, _ *conduitv1.PluginClearDraftRequest, _ ...grpc.CallOption) (*conduitv1.PluginClearDraftResponse, error) {
	f.clearDraftHits++
	return &conduitv1.PluginClearDraftResponse{Success: true}, nil
}

func newPhase2Fixture(t *testing.T) (*Server, *fakePhase2Client, func(id, remote, body string) string) {
	t.Helper()
	srv, db := newMediaTestServer(t)
	ctx := context.Background()
	mgr := pluginmgr.NewManager()
	client := &fakePhase2Client{}
	registerGroupPlugin(t, mgr, "telegram", client, pluginsdk.CapabilityForward, pluginsdk.CapabilityTyping, pluginsdk.CapabilityDrafts)
	srv.plugins = mgr
	now := time.Now()
	_ = db.SaveContact(ctx, &domain.Contact{ID: "ct1", DisplayName: "Chat", CreatedAt: now, UpdatedAt: now})
	_ = db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch1", ContactID: "ct1", Provider: domain.ProviderTelegram, RemoteID: "tg-chat"})
	_ = db.EnsureConversation(ctx, &domain.Conversation{ID: "ct1", ContactID: strPtrP("ct1"), Title: "Chat", ActiveChannelID: strPtrP("ch1")})
	seed := func(id, remote, body string) string {
		_ = db.SaveMessage(ctx, &domain.Message{
			ID: id, ConversationID: "ct1", ChannelID: "ch1", RemoteMessageID: remote,
			SenderType: domain.SenderContact, SenderRemoteID: "u9", Body: body,
			ContentType: domain.ContentTypeText, Status: domain.StatusDelivered, SentAt: now,
		})
		return id
	}
	return srv, client, seed
}

// S8: los borradores se guardan/listan/borran localmente y se sincronizan con el plugin.
func TestDraftsRoundTripAndPluginSync(t *testing.T) {
	srv, client, _ := newPhase2Fixture(t)
	ctx := context.Background()

	if _, err := srv.SaveDraft(ctx, &conduitv1.SaveDraftRequest{ConversationId: "ct1", Body: "hola mundo", ReplyToMessageId: "m1"}); err != nil {
		t.Fatalf("SaveDraft: %v", err)
	}
	list, err := srv.ListDrafts(ctx, &conduitv1.ListDraftsRequest{})
	if err != nil || len(list.GetDrafts()) != 1 {
		t.Fatalf("ListDrafts: %+v err=%v", list, err)
	}
	if list.GetDrafts()[0].GetBody() != "hola mundo" || list.GetDrafts()[0].GetReplyToMessageId() != "m1" {
		t.Fatalf("borrador guardado mal: %+v", list.GetDrafts()[0])
	}
	// El plugin recibe el borrador (best-effort asíncrono).
	deadline := time.Now().Add(time.Second)
	for len(client.saveDraftCalls) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if len(client.saveDraftCalls) != 1 || client.saveDraftCalls[0].GetBody() != "hola mundo" {
		t.Fatalf("el plugin no recibió el borrador: %+v", client.saveDraftCalls)
	}

	// Borrador vacío = borrar.
	if _, err := srv.SaveDraft(ctx, &conduitv1.SaveDraftRequest{ConversationId: "ct1", Body: "  "}); err != nil {
		t.Fatalf("SaveDraft vacío: %v", err)
	}
	list, _ = srv.ListDrafts(ctx, &conduitv1.ListDraftsRequest{})
	if len(list.GetDrafts()) != 0 {
		t.Fatalf("el borrador vacío debía borrar la fila: %+v", list.GetDrafts())
	}
	if _, err := srv.ClearDraft(ctx, &conduitv1.ClearDraftRequest{ConversationId: "ct1"}); err != nil {
		t.Fatalf("ClearDraft: %v", err)
	}
}

// S7: SendChatAction delega el typing al plugin dueño del canal.
func TestSendChatActionDispatches(t *testing.T) {
	srv, client, _ := newPhase2Fixture(t)
	ctx := context.Background()
	resp, err := srv.SendChatAction(ctx, &conduitv1.SendChatActionRequest{ConversationId: "ct1", Action: "typing"})
	if err != nil || !resp.GetSuccess() {
		t.Fatalf("SendChatAction: %+v err=%v", resp, err)
	}
	if len(client.actionCalls) != 1 || client.actionCalls[0].GetAction() != "typing" || client.actionCalls[0].GetRemoteChatId() != "tg-chat" {
		t.Fatalf("acción al plugin inesperada: %+v", client.actionCalls)
	}
}

// S6: borrar "para mí" no llama al proveedor; "para todos" revoca y manda el remitente.
func TestDeleteMessageForMeVsForEveryone(t *testing.T) {
	srv, client, seed := newPhase2Fixture(t)
	ctx := context.Background()
	mine := seed("m-me", "r-me", "local")
	if _, err := srv.DeleteMessage(ctx, &conduitv1.DeleteMessageRequest{MessageId: mine, ForEveryone: false}); err != nil {
		t.Fatalf("DeleteMessage para mí: %v", err)
	}
	time.Sleep(80 * time.Millisecond)
	if len(client.deleteCalls) != 0 {
		t.Fatalf("borrar para mí no debía llamar al proveedor: %+v", client.deleteCalls)
	}

	everyone := seed("m-all", "r-all", "todos")
	if _, err := srv.DeleteMessage(ctx, &conduitv1.DeleteMessageRequest{MessageId: everyone, ForEveryone: true}); err != nil {
		t.Fatalf("DeleteMessage para todos: %v", err)
	}
	deadline := time.Now().Add(time.Second)
	for len(client.deleteCalls) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if len(client.deleteCalls) != 1 || !client.deleteCalls[0].GetForEveryone() || client.deleteCalls[0].GetParticipantId() != "u9" {
		t.Fatalf("revocación inesperada: %+v", client.deleteCalls)
	}
}

// S4: reenvío nativo cuando el plugin lo soporta.
func TestForwardMessageNative(t *testing.T) {
	srv, client, seed := newPhase2Fixture(t)
	ctx := context.Background()
	src := seed("m-src", "r-src", "hola reenviado")
	client.forwardResp = &conduitv1.PluginForwardMessageResponse{Success: true, RemoteMessageIds: []string{"r-new"}}

	resp, err := srv.ForwardMessage(ctx, &conduitv1.ForwardMessageRequest{
		MessageIds: []string{src}, TargetConversationId: "ct1", DropAuthor: true,
	})
	if err != nil || !resp.GetSuccess() {
		t.Fatalf("ForwardMessage: %+v err=%v", resp, err)
	}
	if len(client.forwardCalls) != 1 || client.forwardCalls[0].GetRemoteMessageIds()[0] != "r-src" || !client.forwardCalls[0].GetDropAuthor() {
		t.Fatalf("reenvío al plugin inesperado: %+v", client.forwardCalls)
	}
	if len(resp.GetMessages()) != 1 || resp.GetMessages()[0].GetBody() != "hola reenviado" || resp.GetMessages()[0].GetRemoteMessageId() != "r-new" {
		t.Fatalf("mensaje local reenviado inesperado: %+v", resp.GetMessages())
	}
}

// S4: si el proveedor no reenvía nativamente, se reenvía el contenido como mensaje nuevo.
func TestForwardMessageFallsBackToSend(t *testing.T) {
	srv, client, seed := newPhase2Fixture(t)
	ctx := context.Background()
	src := seed("m-fb", "r-fb", "contenido fallback")
	client.forwardErr = errors.New("no soportado")

	resp, err := srv.ForwardMessage(ctx, &conduitv1.ForwardMessageRequest{
		MessageIds: []string{src}, TargetConversationId: "ct1",
	})
	if err != nil || !resp.GetSuccess() {
		t.Fatalf("ForwardMessage fallback: %+v err=%v", resp, err)
	}
	if len(resp.GetMessages()) != 1 || resp.GetMessages()[0].GetBody() != "contenido fallback" {
		t.Fatalf("mensaje fallback inesperado: %+v", resp.GetMessages())
	}
	if _, err := srv.ForwardMessage(ctx, &conduitv1.ForwardMessageRequest{MessageIds: []string{"no-existe"}, TargetConversationId: "ct1"}); status.Code(err) != codes.NotFound {
		t.Fatalf("mensaje inexistente debía dar NotFound, obtuvo %v", err)
	}
}

// S4: el mensaje reenviado nativo queda marcado is_forwarded con autor original.
func TestForwardMessageMarksIsForwarded(t *testing.T) {
	srv, client, seed := newPhase2Fixture(t)
	ctx := context.Background()
	src := seed("m-fwd-meta", "r-fwd-meta", "reenviado con etiqueta")
	client.forwardResp = &conduitv1.PluginForwardMessageResponse{Success: true, RemoteMessageIds: []string{"r-new-2"}}

	resp, err := srv.ForwardMessage(ctx, &conduitv1.ForwardMessageRequest{MessageIds: []string{src}, TargetConversationId: "ct1"})
	if err != nil || !resp.GetSuccess() {
		t.Fatalf("ForwardMessage: %v", err)
	}
	msg := resp.GetMessages()[0]
	if !msg.GetIsForwarded() {
		t.Fatalf("el mensaje reenviado debe llevar is_forwarded: %+v", msg)
	}
	if msg.GetForwardedFrom() != "u9" {
		t.Fatalf("forwarded_from = %q, se esperaba el autor original u9", msg.GetForwardedFrom())
	}
	// Persistido: se lee de vuelta del storage con los metadatos.
	stored, err := srv.db.FindMessageByID(ctx, msg.GetId())
	if err != nil || !stored.IsForwarded || stored.ForwardedFrom != "u9" {
		t.Fatalf("el reenvío debe persistir is_forwarded/forwarded_from: %+v err=%v", stored, err)
	}
}
