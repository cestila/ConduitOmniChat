package rpc

import (
	"context"
	"sync"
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

type fakePollClient struct {
	conduitv1.PluginServiceClient
	mu          sync.Mutex
	sendResp    *conduitv1.PluginSendPollResponse
	sendErr     error
	lastSend    *conduitv1.PluginSendPollRequest
	closeCalls  int
	closeErr    error
	votersResp  *conduitv1.PluginGetPollVotersResponse
	votersCalls int
	votedCalls  int
	voteReqs    []*conduitv1.PluginVoteRequest
	voteCh      chan *conduitv1.PluginVoteRequest
}

func (f *fakePollClient) SendPoll(_ context.Context, in *conduitv1.PluginSendPollRequest, _ ...grpc.CallOption) (*conduitv1.PluginSendPollResponse, error) {
	f.lastSend = in
	if f.sendErr != nil {
		return nil, f.sendErr
	}
	if f.sendResp != nil {
		return f.sendResp, nil
	}
	return &conduitv1.PluginSendPollResponse{
		Success:         true,
		RemoteMessageId: "remote-poll-1",
		Poll: &conduitv1.ProtoPoll{
			Question: in.GetQuestion(), SelectableCount: in.GetSelectableCount(),
			PollId:  "poll-1",
			Options: []*conduitv1.ProtoPollOption{{Id: "0", Text: "Sí"}, {Id: "1", Text: "No"}},
		},
	}, nil
}

func (f *fakePollClient) ClosePoll(_ context.Context, _ *conduitv1.PluginClosePollRequest, _ ...grpc.CallOption) (*conduitv1.PluginClosePollResponse, error) {
	f.closeCalls++
	if f.closeErr != nil {
		return nil, f.closeErr
	}
	return &conduitv1.PluginClosePollResponse{Success: true}, nil
}

func (f *fakePollClient) GetPollVoters(_ context.Context, _ *conduitv1.PluginGetPollVotersRequest, _ ...grpc.CallOption) (*conduitv1.PluginGetPollVotersResponse, error) {
	f.votersCalls++
	if f.votersResp != nil {
		return f.votersResp, nil
	}
	return &conduitv1.PluginGetPollVotersResponse{Success: false, ErrorMessage: "no soportado"}, nil
}

func (f *fakePollClient) SendVote(_ context.Context, req *conduitv1.PluginVoteRequest, _ ...grpc.CallOption) (*conduitv1.PluginVoteResponse, error) {
	f.mu.Lock()
	f.votedCalls++
	f.voteReqs = append(f.voteReqs, req)
	ch := f.voteCh
	f.mu.Unlock()
	if ch != nil {
		ch <- req
	}
	return &conduitv1.PluginVoteResponse{Success: true}, nil
}

func newPollServerFixture(t *testing.T) (*Server, *storage.DB, *fakePollClient) {
	t.Helper()
	srv, db := newMediaTestServer(t)
	ctx := context.Background()
	mgr := pluginmgr.NewManager()
	client := &fakePollClient{voteCh: make(chan *conduitv1.PluginVoteRequest, 10)}
	registerGroupPlugin(t, mgr, "telegram", client, pluginsdk.CapabilityPollCreate)
	srv.plugins = mgr
	now := time.Now()
	_ = db.SaveContact(ctx, &domain.Contact{ID: "ct1", DisplayName: "Grupo", CreatedAt: now, UpdatedAt: now})
	_ = db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch1", ContactID: "ct1", Provider: domain.ProviderTelegram, AccountID: "acc-tg-1", RemoteID: "tg-group"})
	_ = db.EnsureConversation(ctx, &domain.Conversation{ID: "ct1", ContactID: strPtrP("ct1"), Title: "Grupo", ActiveChannelID: strPtrP("ch1")})
	return srv, db, client
}

func strPtrP(s string) *string { return &s }

// S3: SendPoll crea la encuesta local y la despacha al plugin.
func TestSendPollCreatesMessageAndDispatches(t *testing.T) {
	srv, db, client := newPollServerFixture(t)
	ctx := context.Background()

	resp, err := srv.SendPoll(ctx, &conduitv1.SendPollRequest{
		ConversationId:   "ct1",
		Question:         "¿Plan?",
		Options:          []string{"Sí", "No"},
		SelectableCount:  2,
		IsQuiz:           true,
		CorrectOptionIds: []string{"0"},
		Explanation:      "porque sí",
		Title:            "Trivia",
		CloseAtUnix:      1_800_000_000,
	})
	if err != nil {
		t.Fatalf("SendPoll: %v", err)
	}
	if !resp.GetSuccess() || resp.GetMessage() == nil {
		t.Fatalf("respuesta inesperada: %+v", resp)
	}
	if client.lastSend == nil || client.lastSend.GetAccountId() != "acc-tg-1" || client.lastSend.GetRemoteChatId() != "tg-group" || !client.lastSend.GetIsQuiz() || client.lastSend.GetTitle() != "Trivia" {
		t.Fatalf("pedido al plugin inesperado: %+v", client.lastSend)
	}
	if resp.GetMessage().GetPoll() == nil || resp.GetMessage().GetPoll().GetQuestion() != "¿Plan?" {
		t.Fatalf("el mensaje local debe traer la encuesta: %+v", resp.GetMessage())
	}
	stored, err := db.GetPoll(ctx, resp.GetMessage().GetId())
	if err != nil || stored == nil {
		t.Fatalf("la encuesta debía quedar en las tablas: %v", err)
	}
	if stored.PollID != "poll-1" || !stored.IsQuiz || stored.Explanation != "porque sí" {
		t.Fatalf("encuesta guardada incompleta: %+v", stored)
	}
}

// S3: SendPoll valida la definición.
func TestSendPollValidation(t *testing.T) {
	srv, _, _ := newPollServerFixture(t)
	ctx := context.Background()
	cases := []*conduitv1.SendPollRequest{
		{ConversationId: "ct1", Question: "", Options: []string{"a", "b"}},
		{ConversationId: "ct1", Question: "q", Options: []string{"a"}},
		{ConversationId: "ct1", Question: "q", Options: []string{"a", "b"}, SelectableCount: 3},
		{ConversationId: "ct1", Question: "q", Options: []string{"a", "b"}, IsQuiz: true},
		{ConversationId: "", Question: "q", Options: []string{"a", "b"}},
	}
	for i, req := range cases {
		_, err := srv.SendPoll(ctx, req)
		if status.Code(err) != codes.InvalidArgument {
			t.Fatalf("caso %d: se esperaba InvalidArgument, obtuvo %v", i, err)
		}
	}
}

// S3: ClosePoll cierra en el proveedor y localmente.
func TestClosePollClosesProviderAndLocally(t *testing.T) {
	srv, db, client := newPollServerFixture(t)
	ctx := context.Background()
	poll, err := srv.SendPoll(ctx, &conduitv1.SendPollRequest{ConversationId: "ct1", Question: "q", Options: []string{"a", "b"}, SelectableCount: 1})
	if err != nil {
		t.Fatalf("SendPoll: %v", err)
	}
	resp, err := srv.ClosePoll(ctx, &conduitv1.ClosePollRequest{MessageId: poll.GetMessage().GetId()})
	if err != nil {
		t.Fatalf("ClosePoll: %v", err)
	}
	if !resp.GetPoll().GetIsClosed() || client.closeCalls != 1 {
		t.Fatalf("no se cerró: resp=%+v calls=%d", resp, client.closeCalls)
	}
	stored, _ := db.GetPoll(ctx, poll.GetMessage().GetId())
	if stored == nil || !stored.IsClosed {
		t.Fatalf("la encuesta local debía quedar cerrada: %+v", stored)
	}
	// Un voto tras cerrar se rechaza.
	_, err = srv.SendVote(ctx, &conduitv1.SendVoteRequest{MessageId: poll.GetMessage().GetId(), SelectedOptions: []string{"0"}})
	if status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("votar cerrada debía fallar con FailedPrecondition, obtuvo %v", err)
	}
}

// S3: GetPollVoters usa el proveedor si responde y cae a los votos locales si no.
func TestGetPollVotersFallsBackToLocal(t *testing.T) {
	srv, db, client := newPollServerFixture(t)
	ctx := context.Background()
	created, err := srv.SendPoll(ctx, &conduitv1.SendPollRequest{ConversationId: "ct1", Question: "q", Options: []string{"a", "b"}, SelectableCount: 1})
	if err != nil {
		t.Fatalf("SendPoll: %v", err)
	}
	msgID := created.GetMessage().GetId()
	if _, err := srv.SendVote(ctx, &conduitv1.SendVoteRequest{MessageId: msgID, SelectedOptions: []string{"0"}}); err != nil {
		t.Fatalf("SendVote: %v", err)
	}
	// El plugin no soporta voters: cae a los votos locales.
	resp, err := srv.GetPollVoters(ctx, &conduitv1.GetPollVotersRequest{MessageId: msgID, OptionId: "0"})
	if err != nil {
		t.Fatalf("GetPollVoters: %v", err)
	}
	if len(resp.GetVoters()) != 1 || resp.GetVoters()[0].GetUserId() != "me" {
		t.Fatalf("votantes locales esperados: %+v", resp.GetVoters())
	}
	// Si el proveedor responde, se usa su lista.
	client.votersResp = &conduitv1.PluginGetPollVotersResponse{Success: true, Voters: []*conduitv1.PollVoter{{UserId: "u1", DisplayName: "Ana"}}}
	resp, err = srv.GetPollVoters(ctx, &conduitv1.GetPollVotersRequest{MessageId: msgID, OptionId: "0"})
	if err != nil {
		t.Fatalf("GetPollVoters proveedor: %v", err)
	}
	if len(resp.GetVoters()) != 1 || resp.GetVoters()[0].GetDisplayName() != "Ana" {
		t.Fatalf("votantes del proveedor esperados: %+v", resp.GetVoters())
	}
	_ = db
}

// S3/B5: votar en múltiple no pisa metadata del mensaje fijado.
func TestSendVoteMultipleChoiceKeepsPinnedMetadata(t *testing.T) {
	srv, db, _ := newPollServerFixture(t)
	ctx := context.Background()
	created, err := srv.SendPoll(ctx, &conduitv1.SendPollRequest{ConversationId: "ct1", Question: "q", Options: []string{"a", "b"}, SelectableCount: 2})
	if err != nil {
		t.Fatalf("SendPoll: %v", err)
	}
	msgID := created.GetMessage().GetId()
	_ = db.SetMessagePinned(ctx, msgID, true)
	if _, err := srv.SendVote(ctx, &conduitv1.SendVoteRequest{MessageId: msgID, SelectedOptions: []string{"0", "1"}}); err != nil {
		t.Fatalf("SendVote: %v", err)
	}
	msg, err := db.FindMessageByID(ctx, msgID)
	if err != nil {
		t.Fatalf("FindMessageByID: %v", err)
	}
	if !msg.IsPinned {
		t.Fatal("el pin del mensaje no debe perderse al votar una encuesta")
	}
	poll, _ := db.GetPoll(ctx, msgID)
	if poll == nil || !poll.Options[0].Chosen || !poll.Options[1].Chosen {
		t.Fatalf("voto múltiple no registrado: %+v", poll)
	}
}

// Oleada 2: opción múltiple envía la selección completa, retractar envía [] y se propaga AccountId.
func TestSendVoteFullSelectionRetractAndAccountID(t *testing.T) {
	srv, db, client := newPollServerFixture(t)
	ctx := context.Background()
	created, err := srv.SendPoll(ctx, &conduitv1.SendPollRequest{
		ConversationId:  "ct1",
		Question:        "¿Cuáles?",
		Options:         []string{"A", "B", "C"},
		SelectableCount: 3,
		AllowRetract:    true,
	})
	if err != nil {
		t.Fatalf("SendPoll: %v", err)
	}
	msgID := created.GetMessage().GetId()

	waitVote := func() *conduitv1.PluginVoteRequest {
		t.Helper()
		select {
		case r := <-client.voteCh:
			return r
		case <-time.After(2 * time.Second):
			t.Fatal("timeout esperando dispatch de SendVote al plugin")
			return nil
		}
	}

	// 1. Seleccionar ["0"]
	if _, err := srv.SendVote(ctx, &conduitv1.SendVoteRequest{MessageId: msgID, SelectedOptions: []string{"0"}}); err != nil {
		t.Fatalf("SendVote [0]: %v", err)
	}
	r1 := waitVote()
	if r1.GetAccountId() != "acc-tg-1" || len(r1.GetSelectedOptions()) != 1 || r1.GetSelectedOptions()[0] != "0" {
		t.Fatalf("vote1 inesperado: acc=%q opts=%v", r1.GetAccountId(), r1.GetSelectedOptions())
	}

	// 2. Selección completa ["0", "1"]
	if _, err := srv.SendVote(ctx, &conduitv1.SendVoteRequest{MessageId: msgID, SelectedOptions: []string{"0", "1"}}); err != nil {
		t.Fatalf("SendVote [0,1]: %v", err)
	}
	r2 := waitVote()
	if len(r2.GetSelectedOptions()) != 2 || r2.GetSelectedOptions()[0] != "0" || r2.GetSelectedOptions()[1] != "1" {
		t.Fatalf("vote2 debía enviar selección completa [0 1]: %v", r2.GetSelectedOptions())
	}

	// 3. Quitar "0" dejando ["1"]
	if _, err := srv.SendVote(ctx, &conduitv1.SendVoteRequest{MessageId: msgID, SelectedOptions: []string{"1"}}); err != nil {
		t.Fatalf("SendVote [1]: %v", err)
	}
	r3 := waitVote()
	if len(r3.GetSelectedOptions()) != 1 || r3.GetSelectedOptions()[0] != "1" {
		t.Fatalf("vote3 debía enviar [1]: %v", r3.GetSelectedOptions())
	}

	// 4. Retirar todos los votos con []
	retractResp, err := srv.SendVote(ctx, &conduitv1.SendVoteRequest{MessageId: msgID, SelectedOptions: []string{}})
	if err != nil {
		t.Fatalf("SendVote retract: %v", err)
	}
	r4 := waitVote()
	if len(r4.GetSelectedOptions()) != 0 {
		t.Fatalf("vote4 (retract) debía enviar vacío: %v", r4.GetSelectedOptions())
	}
	for _, opt := range retractResp.GetPoll().GetOptions() {
		if opt.GetChosen() {
			t.Fatalf("ninguna opción debía seguir chosen tras retractar: %+v", retractResp.GetPoll())
		}
	}
	stored, _ := db.GetPoll(ctx, msgID)
	if stored == nil || stored.TotalVotes != 0 {
		t.Fatalf("total_votes debía volver a 0 tras retractar: %+v", stored)
	}
}

func TestGetPollVotersEnrichesContactNamesAndSelf(t *testing.T) {
	srv, db, client := newPollServerFixture(t)
	ctx := context.Background()

	// Contacto WhatsApp con teléfono y canal.
	if err := db.SaveContact(ctx, &domain.Contact{ID: "c-ximena", DisplayName: "Ximena Estilarte", Phone: "+5492664835815"}); err != nil {
		t.Fatalf("SaveContact WA: %v", err)
	}
	if err := db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch-ximena", ContactID: "c-ximena", Provider: "whatsapp", AccountID: "acc1", RemoteID: "5492664835815@s.whatsapp.net"}); err != nil {
		t.Fatalf("SaveChannel WA: %v", err)
	}
	// Contacto Telegram renombrado en Conduit.
	if err := db.SaveContact(ctx, &domain.Contact{ID: "c-tg", DisplayName: "Carlos Conduit"}); err != nil {
		t.Fatalf("SaveContact TG: %v", err)
	}
	if err := db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch-tg-user", ContactID: "c-tg", Provider: "telegram", AccountID: "acc-tg", RemoteID: "u987654"}); err != nil {
		t.Fatalf("SaveChannel TG: %v", err)
	}

	created, err := srv.SendPoll(ctx, &conduitv1.SendPollRequest{ConversationId: "ct1", Question: "q", Options: []string{"Si", "No"}, SelectableCount: 1})
	if err != nil {
		t.Fatalf("SendPoll: %v", err)
	}
	msgID := created.GetMessage().GetId()

	client.votersResp = &conduitv1.PluginGetPollVotersResponse{
		Success: true,
		Voters: []*conduitv1.PollVoter{
			{UserId: "me", DisplayName: "me"},
			{UserId: "5492664835815@s.whatsapp.net", DisplayName: "5492664835815"},
			{UserId: "u987654", DisplayName: "Carlos Telegram"},
		},
	}
	resp, err := srv.GetPollVoters(ctx, &conduitv1.GetPollVotersRequest{MessageId: msgID, OptionId: "0"})
	if err != nil {
		t.Fatalf("GetPollVoters: %v", err)
	}
	byID := map[string]string{}
	for _, v := range resp.GetVoters() {
		byID[v.GetUserId()] = v.GetDisplayName()
	}
	if byID["me"] != "Tú" {
		t.Fatalf("se esperaba me -> Tú, obtuve %q", byID["me"])
	}
	if byID["5492664835815@s.whatsapp.net"] != "Ximena Estilarte" {
		t.Fatalf("se esperaba WA -> Ximena Estilarte, obtuve %q", byID["5492664835815@s.whatsapp.net"])
	}
	if byID["u987654"] != "Carlos Conduit" {
		t.Fatalf("se esperaba que el nombre en Conduit prevalezca -> Carlos Conduit, obtuve %q", byID["u987654"])
	}
}
