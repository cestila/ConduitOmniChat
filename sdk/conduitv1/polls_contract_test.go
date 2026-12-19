package conduitv1

import "testing"

// S1/S2: el contrato de encuestas 2.0 expone los RPCs nuevos y los campos
// extendidos de ProtoPoll/ProtoPollOption.
func TestPollContractExtendedFieldsRoundTrip(t *testing.T) {
	poll := &ProtoPoll{
		Question:              "¿Plan?",
		Options:               []*ProtoPollOption{{Id: "0", Text: "Sí", RawId: []byte{1, 2, 3}, MediaRef: "m1"}},
		SelectableCount:       2,
		IsClosed:              false,
		TotalVotes:            3,
		IsQuiz:                true,
		PollId:                "poll-1",
		IsAnonymous:           true,
		AllowMultiple:         true,
		AllowRetract:          true,
		HideResultsUntilClose: true,
		ShuffleOptions:        true,
		CorrectOptionIds:      []string{"0"},
		Explanation:           "porque sí",
		CloseAtUnix:           1_700_000_000,
		CreatorIsMe:           true,
	}
	if len(poll.Options[0].RawId) != 3 || poll.Options[0].MediaRef != "m1" {
		t.Fatalf("opciones extendidas mal: %+v", poll.Options[0])
	}
	if poll.PollId != "poll-1" || !poll.IsAnonymous || !poll.AllowRetract || poll.Explanation != "porque sí" || poll.CloseAtUnix != 1_700_000_000 || !poll.CreatorIsMe {
		t.Fatalf("ProtoPoll extendido mal: %+v", poll)
	}
}

// S1/S2: los mensajes y servidores nuevos compilan contra el contrato.
func TestPollRPCServiceContract(t *testing.T) {
	var conduit ConduitServiceServer = UnimplementedConduitServiceServer{}
	var plugin PluginServiceServer = UnimplementedPluginServiceServer{}
	_ = conduit
	_ = plugin
	req := &SendPollRequest{ConversationId: "c", Question: "q", Options: []string{"a"}, SelectableCount: 1, IsQuiz: true, CorrectOptionIds: []string{"0"}, Explanation: "e", CloseAtUnix: 1, AllowRetract: true, HideResultsUntilClose: true, ShuffleOptions: true, Title: "t", ReplyToMessageId: "m"}
	if req.GetQuestion() != "q" || req.GetTitle() != "t" {
		t.Fatalf("SendPollRequest mal: %+v", req)
	}
	v := &PollVoter{UserId: "u", DisplayName: "Ana", VotedAtUnix: 5}
	if v.GetDisplayName() != "Ana" {
		t.Fatalf("PollVoter mal: %+v", v)
	}
}
