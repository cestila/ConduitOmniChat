package main

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/eventbus"
	"github.com/cestila/ConduitOmniChat/core/pkg/storage"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/google/uuid"
)

// handleCallEvent persiste una llamada entrante/saliente/perdida como mensaje
// content_type="call" en la conversación del chat correspondiente.
func handleCallEvent(ctx context.Context, db *storage.DB, bus *eventbus.Bus, plugCfg pluginConfig, ev *conduitv1.PluginEvent) {
	chatTarget := strings.TrimSpace(ev.GetChatJid())
	if chatTarget == "" {
		chatTarget = strings.TrimSpace(ev.GetRemoteSenderId())
	}
	if chatTarget == "" {
		return
	}
	existingChan, _ := db.GetChannelByProviderAndRemoteID(ctx, string(plugCfg.Provider), chatTarget)
	var channelID string
	if existingChan != nil && existingChan.ID != "" {
		channelID = existingChan.ID
	} else {
		channelID = uuid.New().String()
		_ = db.SaveChannel(ctx, &domain.ContactChannel{
			ID:          channelID,
			ContactID:   "",
			Provider:    plugCfg.Provider,
			RemoteID:    chatTarget,
			Handle:      ev.GetSenderName(),
			IsPreferred: true,
		})
	}
	convID := db.ConversationIDByChannelID(ctx, channelID)
	if convID == "" {
		convID = fmt.Sprintf("%s:%s", plugCfg.Name, chatTarget)
		_ = db.EnsureConversation(ctx, &domain.Conversation{
			ID:              convID,
			ContactID:       nil,
			IsGroup:         strings.Contains(chatTarget, "@g.us") || strings.Contains(chatTarget, "@newsletter"),
			Title:           ev.GetChannelName(),
			LastMessageAt:   time.Unix(ev.GetSentAtUnix(), 0),
			ActiveChannelID: &channelID,
			ChannelType:     ev.GetChannelType(),
		})
	}
	summary := strings.TrimSpace(ev.GetBody())
	if summary == "" {
		summary = callSummary(ev.GetCallEventState(), ev.GetCallDurationSeconds(), ev.GetCallEventVideo())
	}
	senderType := domain.SenderContact
	if ev.GetSenderName() == "me" {
		senderType = domain.SenderMe
	}
	msg := &domain.Message{
		ID:               uuid.New().String(),
		ConversationID:   convID,
		ChannelID:        channelID,
		RemoteMessageID:  ev.GetRemoteMessageId(),
		SenderType:       senderType,
		SenderRemoteID:   ev.GetRemoteSenderId(),
		Body:             summary,
		ContentType:      domain.ContentType("call"),
		Status:           domain.StatusDelivered,
		SentAt:           time.Unix(ev.GetSentAtUnix(), 0),
		ReceivedAt:       time.Now(),
		CallEventSummary: summary,
		CallEventState:   ev.GetCallEventState(),
	}
	if msg.SentAt.IsZero() || msg.SentAt.Unix() <= 0 {
		msg.SentAt = time.Now()
	}
	_ = db.SaveMessage(ctx, msg)
	bus.Publish(eventbus.EventMessageReceived, msg)
}

// callSummary arma el texto legible de una llamada cuando el plugin no lo envía.
func callSummary(state string, durationSeconds int32, video bool) string {
	kind := "Llamada"
	if video {
		kind = "Videollamada"
	}
	switch strings.ToLower(strings.TrimSpace(state)) {
	case "missed":
		return kind + " perdida"
	case "incoming":
		return kind + " entrante"
	case "outgoing":
		return kind + " saliente"
	case "ended", "accepted":
		if durationSeconds > 0 {
			return fmt.Sprintf("%s · %d s", kind, durationSeconds)
		}
		return kind + " finalizada"
	default:
		return kind
	}
}

// handleStatusUpdateEvent guarda un estado/historia capturado para la vista separada.
func handleStatusUpdateEvent(ctx context.Context, db *storage.DB, plugCfg pluginConfig, ev *conduitv1.PluginEvent) {
	st := ev.GetStatus()
	if st == nil {
		return
	}
	provider := st.GetProvider()
	if provider == "" {
		provider = string(plugCfg.Provider)
	}
	accountID := st.GetAccountId()
	if accountID == "" {
		accountID = resolveAccountIDForProvider(ctx, db, plugCfg.Proto)
	}
	record := domain.StatusUpdate{
		ID:              st.GetId(),
		Provider:        provider,
		AccountID:       accountID,
		RemoteJID:       st.GetRemoteJid(),
		SenderName:      st.GetSenderName(),
		AvatarURL:       st.GetAvatarUrl(),
		Text:            st.GetText(),
		ContentType:     st.GetContentType(),
		MediaPath:       st.GetMediaPath(),
		BackgroundColor: st.GetBackgroundColor(),
		PostedAtUnix:    st.GetPostedAtUnix(),
		ExpiresAtUnix:   st.GetExpiresAtUnix(),
		Viewed:          st.GetViewed(),
		IsOwn:           st.GetIsOwn(),
	}
	if record.ID == "" {
		record.ID = fmt.Sprintf("%s:%s:%d", provider, record.RemoteJID, record.PostedAtUnix)
	}
	if record.ContentType == "" {
		record.ContentType = "text"
	}
	_ = db.SaveStatusUpdate(ctx, &record)
}
