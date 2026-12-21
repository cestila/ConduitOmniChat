package rpc

import (
	"context"
	"strings"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/eventbus"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// SaveDraft guarda el borrador local de una conversación y, si el plugin lo
// soporta, lo sincroniza con el proveedor (best-effort, como el resto de acciones).
func (s *Server) SaveDraft(ctx context.Context, req *conduitv1.SaveDraftRequest) (*conduitv1.SaveDraftResponse, error) {
	conversationID := strings.TrimSpace(req.GetConversationId())
	if conversationID == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}
	if err := s.db.SaveDraft(ctx, conversationID, req.GetBody(), req.GetReplyToMessageId()); err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudo guardar el borrador: %v", err)
	}
	if strings.TrimSpace(req.GetBody()) == "" {
		s.dispatchDraftToPlugin(ctx, conversationID, "", true)
	} else {
		s.dispatchDraftToPlugin(ctx, conversationID, req.GetReplyToMessageId(), false, req.GetBody())
	}
	return &conduitv1.SaveDraftResponse{Success: true}, nil
}

// ClearDraft borra el borrador local de una conversación.
func (s *Server) ClearDraft(ctx context.Context, req *conduitv1.ClearDraftRequest) (*conduitv1.ClearDraftResponse, error) {
	conversationID := strings.TrimSpace(req.GetConversationId())
	if conversationID == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}
	if err := s.db.ClearDraft(ctx, conversationID); err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudo borrar el borrador: %v", err)
	}
	s.dispatchDraftToPlugin(ctx, conversationID, "", true)
	return &conduitv1.ClearDraftResponse{Success: true}, nil
}

// dispatchDraftToPlugin sincroniza el borrador con el plugin (Telegram lo guarda
// en la nube). Los argumentos son body o replyTo; clear=true borra en el proveedor.
func (s *Server) dispatchDraftToPlugin(ctx context.Context, conversationID, replyTo string, clear bool, body ...string) {
	channel, err := s.resolveConversationChannel(ctx, conversationID)
	if err != nil || channel == nil {
		return
	}
	client, ok := s.pluginClientForChannel(channel)
	if !ok {
		return
	}
	accountID := channel.AccountID
	remoteChatID := channel.RemoteID
	bodyText := ""
	if len(body) > 0 {
		bodyText = body[0]
	}
	go func() {
		outCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if clear {
			_, _ = client.ClearDraft(outCtx, &conduitv1.PluginClearDraftRequest{
				AccountId:    accountID,
				RemoteChatId: remoteChatID,
			})
			return
		}
		_, _ = client.SaveDraft(outCtx, &conduitv1.PluginSaveDraftRequest{
			AccountId:        accountID,
			RemoteChatId:     remoteChatID,
			Body:             bodyText,
			ReplyToMessageId: replyTo,
		})
	}()
}

// ListDrafts lista los borradores locales guardados.
func (s *Server) ListDrafts(ctx context.Context, req *conduitv1.ListDraftsRequest) (*conduitv1.ListDraftsResponse, error) {
	drafts, err := s.db.ListDrafts(ctx)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudieron listar los borradores: %v", err)
	}
	resp := &conduitv1.ListDraftsResponse{}
	for _, d := range drafts {
		resp.Drafts = append(resp.Drafts, &conduitv1.Draft{
			ConversationId:   d.ConversationID,
			Body:             d.Body,
			ReplyToMessageId: d.ReplyToMessageID,
			UpdatedAtUnix:    d.UpdatedAtUnix,
		})
	}
	return resp, nil
}

// SendChatAction emite una acción de chat saliente (typing, grabando, subiendo).
func (s *Server) SendChatAction(ctx context.Context, req *conduitv1.SendChatActionRequest) (*conduitv1.SendChatActionResponse, error) {
	conversationID := strings.TrimSpace(req.GetConversationId())
	action := strings.TrimSpace(req.GetAction())
	if conversationID == "" || action == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id y action son obligatorios")
	}
	channel, err := s.resolveConversationChannel(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	client, ok := s.pluginClientForChannel(channel)
	if !ok {
		return nil, status.Errorf(codes.FailedPrecondition, "el plugin %q no está disponible para enviar acciones de chat", channel.Provider)
	}
	outCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	resp, callErr := client.SendChatAction(outCtx, &conduitv1.PluginChatActionRequest{
		AccountId:    channel.AccountID,
		RemoteChatId: channel.RemoteID,
		Action:       action,
	})
	if callErr != nil {
		return &conduitv1.SendChatActionResponse{Success: false, ErrorMessage: status.Convert(callErr).Message()}, nil
	}
	if resp != nil && !resp.GetSuccess() {
		return &conduitv1.SendChatActionResponse{Success: false, ErrorMessage: resp.GetErrorMessage()}, nil
	}
	return &conduitv1.SendChatActionResponse{Success: true}, nil
}

// ForwardMessage reenvía mensajes al chat destino. Prefiere el reenvío nativo
// del proveedor (conserva el autor/metadatos); si el plugin no lo soporta o
// falla, reenvía el contenido como mensajes nuevos.
func (s *Server) ForwardMessage(ctx context.Context, req *conduitv1.ForwardMessageRequest) (*conduitv1.ForwardMessageResponse, error) {
	if len(req.GetMessageIds()) == 0 {
		return nil, status.Error(codes.InvalidArgument, "message_ids es obligatorio")
	}
	targetConvID := strings.TrimSpace(req.GetTargetConversationId())
	if targetConvID == "" {
		return nil, status.Error(codes.InvalidArgument, "target_conversation_id es obligatorio")
	}
	targetChannel, err := s.resolveConversationChannel(ctx, targetConvID)
	if err != nil {
		return nil, err
	}

	var sources []*domain.Message
	var remoteIDs []string
	for _, id := range req.GetMessageIds() {
		msg, findErr := s.findPollMessage(ctx, id)
		if findErr != nil {
			continue
		}
		sources = append(sources, msg)
		if msg.RemoteMessageID != "" {
			remoteIDs = append(remoteIDs, msg.RemoteMessageID)
		}
	}
	if len(sources) == 0 {
		return nil, status.Error(codes.NotFound, "no se encontraron los mensajes a reenviar")
	}

	// Chat de origen (para que el plugin arme el reenvío nativo desde allí).
	sourceChatID := ""
	if first, err := s.db.GetChannelByID(ctx, sources[0].ChannelID); err == nil && first != nil {
		sourceChatID = first.RemoteID
	}

	// 1. Reenvío nativo por el plugin (si responde bien).
	var newRemoteIDs []string
	nativeOK := false
	if client, ok := s.pluginClientForChannel(targetChannel); ok && len(remoteIDs) > 0 {
		outCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		resp, callErr := client.ForwardMessage(outCtx, &conduitv1.PluginForwardMessageRequest{
			AccountId:          targetChannel.AccountID,
			RemoteChatId:       targetChannel.RemoteID,
			RemoteMessageIds:   remoteIDs,
			DropAuthor:         req.GetDropAuthor(),
			Silent:             req.GetSilent(),
			RemoteSourceChatId: sourceChatID,
		})
		cancel()
		if callErr == nil && resp != nil && resp.GetSuccess() && len(resp.GetRemoteMessageIds()) > 0 {
			nativeOK = true
			newRemoteIDs = resp.GetRemoteMessageIds()
		}
	}

	// 2. Fallback local: reenvía el contenido como mensajes nuevos.
	resp := &conduitv1.ForwardMessageResponse{Success: true}
	for i, src := range sources {
		now := time.Now()
		remoteID := ""
		if nativeOK && i < len(newRemoteIDs) {
			remoteID = newRemoteIDs[i]
		}
		if !nativeOK {
			sendResp, sendErr := s.SendMessage(ctx, &conduitv1.SendMessageRequest{
				ConversationId:  targetConvID,
				Body:            forwardFallbackBody(src),
				TargetChannelId: targetChannel.ID,
			})
			if sendErr != nil {
				return nil, sendErr
			}
			resp.Messages = append(resp.Messages, sendResp.GetMessage())
			continue
		}
		copyMsg := &domain.Message{
			ID:              uuid.New().String(),
			ConversationID:  targetConvID,
			ChannelID:       targetChannel.ID,
			RemoteMessageID: remoteID,
			SenderType:      domain.SenderMe,
			Body:            forwardFallbackBody(src),
			ContentType:     src.ContentType,
			Status:          domain.StatusSent,
			SentAt:          now,
			Poll:            src.Poll,
			Location:        src.Location,
			SharedContact:   src.SharedContact,
			IsForwarded:     true,
			ForwardedFrom:   forwardAuthor(src),
		}
		if err := s.db.SaveMessage(ctx, copyMsg); err != nil {
			return nil, status.Errorf(codes.Internal, "no se pudo guardar el mensaje reenviado: %v", err)
		}
		s.bus.Publish(eventbus.EventMessageSent, copyMsg)
		resp.Messages = append(resp.Messages, domainMsgToProto(copyMsg))
	}
	return resp, nil
}

// forwardFallbackBody elige el texto visible para reenviar un mensaje.
func forwardFallbackBody(msg *domain.Message) string {
	if strings.TrimSpace(msg.Body) != "" {
		return msg.Body
	}
	if msg.Poll != nil {
		return msg.Poll.Question
	}
	if msg.Location != nil {
		if msg.Location.Title != "" {
			return msg.Location.Title
		}
		return "Ubicación compartida"
	}
	if msg.SharedContact != nil {
		return msg.SharedContact.DisplayName
	}
	return ""
}

// forwardAuthor arma la etiqueta del autor original de un reenvío.
func forwardAuthor(src *domain.Message) string {
	if src == nil {
		return ""
	}
	if strings.TrimSpace(src.SenderRemoteID) != "" {
		return src.SenderRemoteID
	}
	if src.SenderType == domain.SenderMe {
		return "me"
	}
	return ""
}
