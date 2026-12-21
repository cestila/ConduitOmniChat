package storage

import (
	"context"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// B20: marcar leídos los salientes hasta el max_id informado por Telegram.
func TestMarkOutgoingReadUpTo(t *testing.T) {
	db := newPollDB(t)
	ctx := context.Background()
	now := time.Now()
	for _, remote := range []string{"10", "20", "30"} {
		require.NoError(t, db.SaveMessage(ctx, &domain.Message{
			ID: "out-" + remote, ConversationID: "conv", ChannelID: "ch", RemoteMessageID: remote,
			SenderType: domain.SenderMe, Body: "x", ContentType: domain.ContentTypeText,
			Status: domain.StatusDelivered, SentAt: now,
		}))
	}
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "in-15", ConversationID: "conv", ChannelID: "ch", RemoteMessageID: "15",
		SenderType: domain.SenderContact, Body: "y", ContentType: domain.ContentTypeText,
		Status: domain.StatusDelivered, SentAt: now,
	}))

	// Segundo chat de Telegram: su mensaje 10 NO debe marcarse al leer tg-1 hasta 20.
	require.NoError(t, db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch2", Provider: domain.ProviderTelegram, RemoteID: "tg-2"}))
	require.NoError(t, db.EnsureConversation(ctx, &domain.Conversation{ID: "conv2", Title: "Otro chat", ActiveChannelID: strPtr("ch2")}))
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "other-10", ConversationID: "conv2", ChannelID: "ch2", RemoteMessageID: "10",
		SenderType: domain.SenderMe, Body: "otro", ContentType: domain.ContentTypeText,
		Status: domain.StatusDelivered, SentAt: now,
	}))

	updates, err := db.MarkOutgoingReadUpTo(ctx, "telegram", "tg-1", 20)
	require.NoError(t, err)
	require.Len(t, updates, 2)
	ids := map[string]bool{}
	for _, u := range updates {
		ids[u.MessageID] = true
	}
	assert.True(t, ids["out-10"] && ids["out-20"])
	assert.False(t, ids["out-30"], "30 > max 20 no debe marcarse")
	assert.False(t, ids["in-15"], "un mensaje entrante no se toca")
	assert.False(t, ids["other-10"], "un mensaje de otro chat no se toca")

	msg, err := db.FindMessageByID(ctx, "out-20")
	require.NoError(t, err)
	assert.Equal(t, domain.StatusRead, msg.Status)

	other, err := db.FindMessageByID(ctx, "other-10")
	require.NoError(t, err)
	assert.Equal(t, domain.StatusDelivered, other.Status)

	// Sin remoteChatID no debe tocar ningún mensaje.
	empty, err := db.MarkOutgoingReadUpTo(ctx, "telegram", "", 100)
	require.NoError(t, err)
	assert.Empty(t, empty)
}
