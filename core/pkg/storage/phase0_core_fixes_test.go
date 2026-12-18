package storage

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func newCoreFixDB(t *testing.T) *DB {
	t.Helper()
	db, err := NewDB(filepath.Join(t.TempDir(), "core_fixes.db"))
	require.NoError(t, err)
	t.Cleanup(func() { db.Close() })
	ctx := context.Background()
	require.NoError(t, db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch", Provider: domain.ProviderWhatsApp, RemoteID: "wa", Handle: "wa", IsPreferred: true}))
	require.NoError(t, db.EnsureConversation(ctx, &domain.Conversation{ID: "conv", Title: "Chat"}))
	return db
}

// B18: la consulta FTS5 del usuario no rompe la sintaxis del MATCH.
func TestSearchMessagesEscapesFTS5Syntax(t *testing.T) {
	db := newCoreFixDB(t)
	ctx := context.Background()
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m1", ConversationID: "conv", ChannelID: "ch", RemoteMessageID: "r1",
		SenderType: domain.SenderContact, Body: `hola "mundo" (2026) OR NOT`, ContentType: domain.ContentTypeText,
		Status: domain.StatusDelivered, SentAt: time.Now(),
	}))

	for _, q := range []string{`"mundo"`, `(2026)`, `NOT`, `hola`, `"mundo" OR`, `OR`} {
		results, err := db.SearchMessages(ctx, q, 10)
		require.NoError(t, err, "query %q no debe romper FTS5", q)
		assert.NotNil(t, results)
	}
	results, err := db.SearchMessages(ctx, `"mundo"`, 10)
	require.NoError(t, err)
	require.Len(t, results, 1)
	assert.Equal(t, "m1", results[0].ID)

	empty, err := db.SearchMessages(ctx, "   ", 10)
	require.NoError(t, err)
	assert.Empty(t, empty)
}

// B15: FindMessageByID devuelve sender_remote_id (lo necesita PinMessage en grupos).
func TestFindMessageByIDReturnsSenderRemoteID(t *testing.T) {
	db := newCoreFixDB(t)
	ctx := context.Background()
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m-g", ConversationID: "conv", ChannelID: "ch", RemoteMessageID: "r1",
		SenderType: domain.SenderContact, SenderRemoteID: "participante-9", Body: "hola",
		ContentType: domain.ContentTypeText, Status: domain.StatusDelivered, SentAt: time.Now(),
	}))

	msg, err := db.FindMessageByID(ctx, "m-g")
	require.NoError(t, err)
	assert.Equal(t, "participante-9", msg.SenderRemoteID)
}

// B15: los mensajes fijados incluyen adjuntos, reacciones y cita.
func TestGetPinnedMessagesIncludesAttachmentsReactionsAndReply(t *testing.T) {
	db := newCoreFixDB(t)
	ctx := context.Background()
	now := time.Now()
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m-parent", ConversationID: "conv", ChannelID: "ch", RemoteMessageID: "r-parent",
		SenderType: domain.SenderContact, Body: "original", ContentType: domain.ContentTypeText,
		Status: domain.StatusDelivered, SentAt: now.Add(-time.Minute),
	}))
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m-pin", ConversationID: "conv", ChannelID: "ch", RemoteMessageID: "r-pin",
		SenderType: domain.SenderContact, Body: "fijado", ContentType: domain.ContentTypeText,
		Status: domain.StatusDelivered, SentAt: now, IsPinned: true,
		ReplyToMessageID: strPtr("m-parent"),
	}))
	require.NoError(t, db.SaveAttachment(ctx, &domain.Attachment{
		ID: "att-pin", MessageID: "m-pin", FileName: "foto.jpg", MimeType: "image/jpeg",
		DownloadStatus: domain.MediaRemoteOnly,
	}))
	require.NoError(t, db.AddReaction(ctx, "m-pin", "u1", "👍"))

	pinned, err := db.GetPinnedMessagesByConversation(ctx, "conv")
	require.NoError(t, err)
	require.Len(t, pinned, 1)
	m := pinned[0]
	assert.Equal(t, "m-pin", m.Id)
	require.Len(t, m.Attachments, 1)
	assert.Equal(t, "att-pin", m.Attachments[0].Id)
	require.Len(t, m.Reactions, 1)
	assert.Equal(t, "👍", m.Reactions[0].Emoji)
	assert.Equal(t, "m-parent", m.ReplyToMessageId)
	assert.Equal(t, "original", m.ReplyToBody)
}
