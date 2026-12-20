package rpc

import (
	"context"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"google.golang.org/grpc"
)

type mockPhase6Client struct {
	conduitv1.PluginServiceClient
	statuses    []*conduitv1.StatusUpdate
	rsvpCalls   int
	lastRsvpReq *conduitv1.PluginEventRsvpRequest
	statusCalls int
}

func (m *mockPhase6Client) ListStatuses(ctx context.Context, in *conduitv1.PluginListStatusesRequest, opts ...grpc.CallOption) (*conduitv1.PluginListStatusesResponse, error) {
	m.statusCalls++
	return &conduitv1.PluginListStatusesResponse{Statuses: m.statuses}, nil
}

func (m *mockPhase6Client) SendEventRsvp(ctx context.Context, in *conduitv1.PluginEventRsvpRequest, opts ...grpc.CallOption) (*conduitv1.PluginEventRsvpResponse, error) {
	m.rsvpCalls++
	m.lastRsvpReq = in
	return &conduitv1.PluginEventRsvpResponse{Success: true}, nil
}

func TestListStatusesRefreshAndPersistence(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	if err := db.SaveAccount(ctx, &conduitv1.ProtoAccount{Id: "acc-st", Provider: conduitv1.Provider_PROVIDER_TELEGRAM, Label: "TG"}); err != nil {
		t.Fatal(err)
	}
	client := &mockPhase6Client{statuses: []*conduitv1.StatusUpdate{
		{Id: "st-1", RemoteJid: "u1", SenderName: "Ana", Text: "Hola historia", ContentType: "text", PostedAtUnix: time.Now().Unix(), ExpiresAtUnix: time.Now().Add(time.Hour).Unix()},
	}}
	registerGroupPlugin(t, mgr, "telegram", client, pluginsdk.CapabilityStories)

	resp, err := srv.ListStatuses(ctx, &conduitv1.ListStatusesRequest{AccountId: "acc-st"})
	if err != nil {
		t.Fatalf("ListStatuses: %v", err)
	}
	if client.statusCalls != 1 || len(resp.GetStatuses()) != 1 || resp.GetStatuses()[0].GetText() != "Hola historia" || resp.GetStatuses()[0].GetProvider() != "telegram" {
		t.Fatalf("estados inesperados: calls=%d %+v", client.statusCalls, resp.GetStatuses())
	}
	// Un estado vencido no se devuelve.
	if err := db.SaveStatusUpdate(ctx, &domain.StatusUpdate{ID: "st-old", Provider: "telegram", AccountID: "acc-st", RemoteJID: "u2", SenderName: "Viejo", ContentType: "text", PostedAtUnix: 1, ExpiresAtUnix: 2}); err != nil {
		t.Fatal(err)
	}
	client.statuses = nil
	resp2, err := srv.ListStatuses(ctx, &conduitv1.ListStatusesRequest{AccountId: "acc-st"})
	if err != nil || len(resp2.GetStatuses()) != 1 || resp2.GetStatuses()[0].GetId() != "st-1" {
		t.Fatalf("caché local mal filtrada/vaciada: %v %+v", err, resp2.GetStatuses())
	}
}

func TestSendEventRsvpAndEventMetadata(t *testing.T) {
	srv, db, mgr := newGroupInfoTestServer(t)
	ctx := context.Background()
	accountID := "acc-wa-ev"
	if err := db.SaveAccount(ctx, &conduitv1.ProtoAccount{Id: accountID, Provider: conduitv1.Provider_PROVIDER_WHATSAPP, Label: "WA"}); err != nil {
		t.Fatal(err)
	}
	channelID := "chan-ev"
	if err := db.SaveChannel(ctx, &domain.ContactChannel{ID: channelID, Provider: domain.ProviderWhatsApp, AccountID: accountID, RemoteID: "grupo@g.us", IsPreferred: true}); err != nil {
		t.Fatal(err)
	}
	convID := "whatsapp:grupo@g.us"
	if err := db.EnsureConversation(ctx, &domain.Conversation{ID: convID, IsGroup: true, Title: "Grupo", ActiveChannelID: &channelID}); err != nil {
		t.Fatal(err)
	}
	client := &mockPhase6Client{}
	registerGroupPlugin(t, mgr, "whatsapp", client, pluginsdk.CapabilityGroupEvents, pluginsdk.CapabilityGroupInfo)

	msg := &domain.Message{
		ID: "msg-ev", ConversationID: convID, ChannelID: channelID, RemoteMessageID: "ev-remote",
		SenderType: domain.SenderContact, Body: "Cumpleaños", ContentType: domain.ContentType("event"),
		Status: domain.StatusDelivered, SentAt: time.Now(),
		Event: &domain.EventInfo{ID: "ev1", Name: "Cumpleaños", StartAtUnix: 1800000000, LocationName: "Casa"},
	}
	if err := db.SaveMessage(ctx, msg); err != nil {
		t.Fatal(err)
	}
	loaded, err := db.FindMessageByID(ctx, "msg-ev")
	if err != nil || loaded == nil || loaded.Event == nil || loaded.Event.Name != "Cumpleaños" || loaded.Event.StartAtUnix != 1800000000 {
		t.Fatalf("metadatos de evento no sobreviven roundtrip: %v %+v", err, loaded)
	}
	proto := domainMsgToProto(loaded)
	if proto.GetEvent() == nil || proto.GetEvent().GetLocationName() != "Casa" {
		t.Fatalf("evento no mapeado a proto: %+v", proto.GetEvent())
	}

	rsvp, err := srv.SendEventRsvp(ctx, &conduitv1.SendEventRsvpRequest{ConversationId: convID, MessageId: "msg-ev", Response: "going"})
	if err != nil || !rsvp.GetSuccess() || client.rsvpCalls != 1 || client.lastRsvpReq.GetRemoteMessageId() != "ev-remote" || client.lastRsvpReq.GetResponse() != "going" {
		t.Fatalf("RSVP: %v %+v req=%+v", err, rsvp, client.lastRsvpReq)
	}
	if _, err := srv.SendEventRsvp(ctx, &conduitv1.SendEventRsvpRequest{ConversationId: convID, MessageId: "msg-ev", Response: "talvez"}); err == nil {
		t.Fatal("respuesta inválida debía fallar")
	}
	call := &domain.Message{
		ID: "msg-call", ConversationID: convID, ChannelID: channelID, RemoteMessageID: "call-1",
		SenderType: domain.SenderContact, Body: "Llamada perdida", ContentType: domain.ContentType("call"),
		Status: domain.StatusDelivered, SentAt: time.Now(), CallEventSummary: "Llamada perdida", CallEventState: "missed",
	}
	if err := db.SaveMessage(ctx, call); err != nil {
		t.Fatal(err)
	}
	loadedCall, _ := db.FindMessageByID(ctx, "msg-call")
	protoCall := domainMsgToProto(loadedCall)
	if protoCall.GetCallEventSummary() != "Llamada perdida" || protoCall.GetCallEventState() != "missed" {
		t.Fatalf("llamada no mapeada: %+v", protoCall)
	}
}
