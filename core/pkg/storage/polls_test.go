package storage

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func newPollDB(t *testing.T) *DB {
	t.Helper()
	db, err := NewDB(filepath.Join(t.TempDir(), "polls.db"))
	require.NoError(t, err)
	t.Cleanup(func() { db.Close() })
	ctx := context.Background()
	require.NoError(t, db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch", Provider: domain.ProviderTelegram, RemoteID: "tg-1"}))
	require.NoError(t, db.EnsureConversation(ctx, &domain.Conversation{ID: "conv", Title: "Chat", ActiveChannelID: strPtr("ch")}))
	return db
}

func basePoll() *domain.Poll {
	return &domain.Poll{
		Question:        "¿Plan?",
		SelectableCount: 2,
		Options: []domain.PollOption{
			{ID: "0", Text: "Sí", VoteCount: 1, Voters: []string{"Ana"}},
			{ID: "1", Text: "No", VoteCount: 0},
		},
		AllowMultiple:    true,
		PollID:           "poll-prov-1",
		IsAnonymous:      true,
		AllowRetract:     true,
		CorrectOptionIDs: []string{"0"},
		Explanation:      "porque sí",
		CloseAtUnix:      1_800_000_000,
		IsQuiz:           true,
		CreatorIsMe:      true,
	}
}

// S3: la encuesta se guarda en tablas normalizadas y metadata no se toca.
func TestSaveMessageStoresPollInTablesAndKeepsMetadata(t *testing.T) {
	db := newPollDB(t)
	ctx := context.Background()
	msg := &domain.Message{
		ID: "m-poll", ConversationID: "conv", ChannelID: "ch", RemoteMessageID: "r-poll",
		SenderType: domain.SenderMe, Body: "¿Plan?", ContentType: domain.ContentTypePoll,
		Status: domain.StatusSent, SentAt: time.Now(), IsPinned: true, Poll: basePoll(),
	}
	require.NoError(t, db.SaveMessage(ctx, msg))

	// metadata conserva is_pinned y NO contiene la encuesta.
	var meta string
	require.NoError(t, db.conn.QueryRow("SELECT coalesce(metadata, '') FROM messages WHERE id = 'm-poll'").Scan(&meta))
	assert.Contains(t, meta, "is_pinned")
	assert.NotContains(t, meta, `"question"`)

	poll, err := db.GetPoll(ctx, "m-poll")
	require.NoError(t, err)
	require.NotNil(t, poll)
	assert.Equal(t, "poll-prov-1", poll.PollID)
	assert.Equal(t, 2, poll.SelectableCount)
	assert.True(t, poll.IsQuiz && poll.IsAnonymous && poll.AllowRetract && poll.AllowMultiple)
	assert.Equal(t, []string{"0"}, poll.CorrectOptionIDs)
	assert.Equal(t, "porque sí", poll.Explanation)
	assert.Equal(t, int64(1_800_000_000), poll.CloseAtUnix)
	assert.True(t, poll.CreatorIsMe)
	require.Len(t, poll.Options, 2)
	assert.Equal(t, []string{"Ana"}, poll.Options[0].Voters)
	assert.Equal(t, 1, poll.Options[0].VoteCount)
}

// S3/B5: votar y actualizar desde el proveedor no pisa is_pinned del mensaje.
func TestPollUpdatesNeverClobberMessageMetadata(t *testing.T) {
	db := newPollDB(t)
	ctx := context.Background()
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m-b5", ConversationID: "conv", ChannelID: "ch", RemoteMessageID: "r-b5",
		SenderType: domain.SenderContact, Body: "x", ContentType: domain.ContentTypePoll,
		Status: domain.StatusDelivered, SentAt: time.Now(), IsPinned: true, Poll: basePoll(),
	}))
	require.NoError(t, db.AddPollVote(ctx, "m-b5", "0", "me", "me"))
	require.NoError(t, db.UpsertPollSnapshot(ctx, "m-b5", "poll-prov-1", true, basePoll()))

	var meta string
	require.NoError(t, db.conn.QueryRow("SELECT coalesce(metadata, '') FROM messages WHERE id = 'm-b5'").Scan(&meta))
	assert.Contains(t, meta, "is_pinned", "is_pinned debe sobrevivir a votos y poll_update")
	assert.NotContains(t, meta, `"question"`)
}

// S3: votos múltiples, retiro, limpieza por votante y cierre.
func TestPollVoteOperationsAndClose(t *testing.T) {
	db := newPollDB(t)
	ctx := context.Background()
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m-votes", ConversationID: "conv", ChannelID: "ch", RemoteMessageID: "r-votes",
		SenderType: domain.SenderMe, Body: "¿Plan?", ContentType: domain.ContentTypePoll,
		Status: domain.StatusSent, SentAt: time.Now(), Poll: basePoll(),
	}))

	require.NoError(t, db.AddPollVote(ctx, "m-votes", "0", "me", "me"))
	require.NoError(t, db.AddPollVote(ctx, "m-votes", "1", "me", "me"))
	poll, err := db.GetPoll(ctx, "m-votes")
	require.NoError(t, err)
	assert.True(t, poll.Options[0].Chosen && poll.Options[1].Chosen)
	assert.Equal(t, 3, poll.TotalVotes) // 0: 1 voto previo + me; 1: me

	require.NoError(t, db.RemovePollVote(ctx, "m-votes", "1", "me"))
	poll, _ = db.GetPoll(ctx, "m-votes")
	assert.False(t, poll.Options[1].Chosen)

	require.NoError(t, db.ClearVotesForVoter(ctx, "m-votes", "me"))
	poll, _ = db.GetPoll(ctx, "m-votes")
	assert.False(t, poll.Options[0].Chosen || poll.Options[1].Chosen)
	assert.Equal(t, 1, poll.TotalVotes, "queda sólo el voto de Ana")

	require.NoError(t, db.SetPollClosed(ctx, "m-votes", true))
	poll, _ = db.GetPoll(ctx, "m-votes")
	assert.True(t, poll.IsClosed)
}

// S3: votantes por opción con paginación y has_more.
func TestGetPollVotersListsAndPaginates(t *testing.T) {
	db := newPollDB(t)
	ctx := context.Background()
	p := basePoll()
	p.Options[0].Voters = []string{"Ana", "Beto", "Carla"}
	p.Options[0].VoteCount = 3
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m-voters", ConversationID: "conv", ChannelID: "ch", RemoteMessageID: "r-voters",
		SenderType: domain.SenderContact, Body: "¿Plan?", ContentType: domain.ContentTypePoll,
		Status: domain.StatusDelivered, SentAt: time.Now(), Poll: p,
	}))

	voters, hasMore, err := db.GetPollVoters(ctx, "m-voters", "0", 2, 0)
	require.NoError(t, err)
	assert.True(t, hasMore)
	assert.Equal(t, []string{"Ana", "Beto"}, []string{voters[0].DisplayName, voters[1].DisplayName})

	voters, hasMore, err = db.GetPollVoters(ctx, "m-voters", "1", 10, 0)
	require.NoError(t, err)
	assert.False(t, hasMore)
	assert.Empty(t, voters)
}

// S3: una base legacy con encuestas sólo en metadata las migra a las tablas.
func TestLegacyPollMetadataMigratesToTables(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy-polls.db")
	db, err := NewDB(dbPath)
	require.NoError(t, err)
	ctx := context.Background()
	require.NoError(t, db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch", Provider: domain.ProviderWhatsApp, RemoteID: "wa-1"}))
	require.NoError(t, db.EnsureConversation(ctx, &domain.Conversation{ID: "conv", Title: "Chat"}))
	legacy := map[string]any{
		"question": "¿Vieja?", "selectable_count": 1, "is_closed": false, "total_votes": 1, "is_quiz": false,
		"options":   []map[string]any{{"id": "0", "text": "A", "vote_count": 1, "voters": []string{"Ana"}}, {"id": "1", "text": "B"}},
		"is_pinned": true,
	}
	raw, _ := json.Marshal(legacy)
	_, err = db.conn.Exec(`INSERT INTO messages (id, conversation_id, channel_id, remote_message_id, sender_type, body, content_type, status, sent_at, metadata)
		VALUES ('m-legacy', 'conv', 'ch', 'r-legacy', 'contact', '¿Vieja?', 'poll', 'delivered', '2026-01-01 00:00:00', ?)`, string(raw))
	require.NoError(t, err)
	require.NoError(t, db.Close())

	reopened, err := NewDB(dbPath)
	require.NoError(t, err)
	defer reopened.Close()

	poll, err := reopened.GetPoll(ctx, "m-legacy")
	require.NoError(t, err)
	require.NotNil(t, poll, "la encuesta legacy debe estar en las tablas tras migrar")
	assert.Equal(t, "¿Vieja?", poll.Question)
	require.Len(t, poll.Options, 2)
	assert.Equal(t, 1, poll.Options[0].VoteCount)

	var meta string
	require.NoError(t, reopened.conn.QueryRow("SELECT coalesce(metadata, '') FROM messages WHERE id = 'm-legacy'").Scan(&meta))
	assert.Contains(t, meta, "is_pinned", "la migración no debe borrar el resto de la metadata")
}

// Oleada 2: un snapshot parcial no debe sobrescribir creator_is_me, correct_option_ids,
// explanation, poll_id ni raw_id con valores por defecto.
func TestUpsertPollSnapshotPreservesMetadataOnPartialUpdate(t *testing.T) {
	db := newPollDB(t)
	ctx := context.Background()
	initial := basePoll()
	initial.Options[0].RawID = []byte{0x0a}
	initial.Options[1].RawID = []byte{0x0b}
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m-partial", ConversationID: "conv", ChannelID: "ch", RemoteMessageID: "r-partial",
		SenderType: domain.SenderMe, Body: "¿Plan?", ContentType: domain.ContentTypePoll,
		Status: domain.StatusSent, SentAt: time.Now(), Poll: initial,
	}))

	partial := &domain.Poll{
		Question: "¿Plan?",
		Options: []domain.PollOption{
			{ID: "0", Text: "Sí", VoteCount: 2, Voters: []string{"Ana", "Beto"}},
			{ID: "1", Text: "No", VoteCount: 1, Voters: []string{"Carla"}},
		},
		TotalVotes: 3,
	}
	require.NoError(t, db.UpsertPollSnapshot(ctx, "m-partial", "", false, partial))

	got, err := db.GetPoll(ctx, "m-partial")
	require.NoError(t, err)
	require.NotNil(t, got)
	assert.Equal(t, "poll-prov-1", got.PollID)
	assert.True(t, got.CreatorIsMe)
	assert.True(t, got.IsQuiz)
	assert.True(t, got.IsAnonymous)
	assert.True(t, got.AllowMultiple)
	assert.True(t, got.AllowRetract)
	assert.Equal(t, 2, got.SelectableCount)
	assert.Equal(t, []string{"0"}, got.CorrectOptionIDs)
	assert.Equal(t, "porque sí", got.Explanation)
	assert.Equal(t, int64(1_800_000_000), got.CloseAtUnix)
	assert.Equal(t, 3, got.TotalVotes)
	require.Len(t, got.Options, 2)
	assert.Equal(t, []byte{0x0a}, got.Options[0].RawID)
	assert.Equal(t, []byte{0x0b}, got.Options[1].RawID)
}
