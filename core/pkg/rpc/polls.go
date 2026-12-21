package rpc

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/eventbus"
	"github.com/cestila/ConduitOmniChat/core/pkg/storage"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// resolveConversationChannel elige el canal del proveedor de una conversación:
// el canal activo (sticky), o el preferido del contacto, o el primero que tenga.
func (s *Server) resolveConversationChannel(ctx context.Context, conversationID string) (*domain.ContactChannel, error) {
	conv, err := s.db.GetConversationByID(ctx, conversationID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, status.Error(codes.NotFound, "conversación no encontrada")
		}
		return nil, status.Errorf(codes.Internal, "no se pudo leer la conversación: %v", err)
	}
	if conv.ActiveChannelId != "" {
		if ch, err := s.db.GetChannelByID(ctx, conv.ActiveChannelId); err == nil && ch != nil {
			return ch, nil
		}
	}
	if conv.ContactId != "" {
		channels, _ := s.db.GetChannelsByContactID(ctx, conv.ContactId)
		for _, ch := range channels {
			if ch.IsPreferred {
				c := ch
				return &c, nil
			}
		}
		if len(channels) > 0 {
			c := channels[0]
			return &c, nil
		}
	}
	channels, _ := s.db.GetChannelsByContactID(ctx, conversationID)
	if len(channels) > 0 {
		c := channels[0]
		return &c, nil
	}
	return nil, status.Error(codes.FailedPrecondition, "la conversación no tiene un canal de proveedor asociado")
}

// pluginClientForChannel devuelve la instancia del plugin dueño del canal.
func (s *Server) pluginClientForChannel(channel *domain.ContactChannel) (conduitv1.PluginServiceClient, bool) {
	if channel == nil || s.plugins == nil {
		return nil, false
	}
	inst, ok := s.plugins.GetInstance(string(channel.Provider))
	if !ok || inst == nil || inst.RPC == nil {
		return nil, false
	}
	return inst.RPC, true
}

// normalizePollRequest valida la definición de encuesta y la convierte a domain.Poll.
func normalizePollRequest(question string, options []string, selectableCount int32, isQuiz bool, correctIDs []string, explanation string, closeAt int64, isAnonymous, allowRetract, hideResults, shuffle bool) (*domain.Poll, error) {
	question = strings.TrimSpace(question)
	if question == "" {
		return nil, status.Error(codes.InvalidArgument, "la pregunta de la encuesta es obligatoria")
	}
	if len(options) < 2 {
		return nil, status.Error(codes.InvalidArgument, "una encuesta necesita al menos dos opciones")
	}
	pollOptions := make([]domain.PollOption, 0, len(options))
	for i, text := range options {
		text = strings.TrimSpace(text)
		if text == "" {
			return nil, status.Errorf(codes.InvalidArgument, "la opción %d está vacía", i)
		}
		pollOptions = append(pollOptions, domain.PollOption{ID: fmt.Sprintf("%d", i), Text: text})
	}
	if selectableCount <= 0 {
		selectableCount = 1
	}
	if int(selectableCount) > len(pollOptions) {
		return nil, status.Errorf(codes.InvalidArgument, "selectable_count (%d) no puede superar la cantidad de opciones (%d)", selectableCount, len(pollOptions))
	}
	if isQuiz {
		if len(correctIDs) == 0 {
			return nil, status.Error(codes.InvalidArgument, "una encuesta quiz necesita al menos una opción correcta")
		}
		for _, id := range correctIDs {
			if !validOptionIndex(id, len(pollOptions)) {
				return nil, status.Errorf(codes.InvalidArgument, "opción correcta inválida: %q", id)
			}
		}
	} else {
		correctIDs = nil
	}
	return &domain.Poll{
		Question:              question,
		Options:               pollOptions,
		SelectableCount:       int(selectableCount),
		IsQuiz:                isQuiz,
		IsAnonymous:           isAnonymous,
		AllowMultiple:         selectableCount > 1,
		AllowRetract:          allowRetract,
		HideResultsUntilClose: hideResults,
		ShuffleOptions:        shuffle,
		CorrectOptionIDs:      correctIDs,
		Explanation:           strings.TrimSpace(explanation),
		CloseAtUnix:           closeAt,
		CreatorIsMe:           true,
	}, nil
}

func validOptionIndex(id string, count int) bool {
	for i := 0; i < count; i++ {
		if id == fmt.Sprintf("%d", i) {
			return true
		}
	}
	return false
}

// SendPoll crea una encuesta o quiz en la conversación y la envía al proveedor.
func (s *Server) SendPoll(ctx context.Context, req *conduitv1.SendPollRequest) (*conduitv1.SendPollResponse, error) {
	conversationID := strings.TrimSpace(req.GetConversationId())
	if conversationID == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}
	poll, err := normalizePollRequest(req.GetQuestion(), req.GetOptions(), req.GetSelectableCount(),
		req.GetIsQuiz(), req.GetCorrectOptionIds(), req.GetExplanation(), req.GetCloseAtUnix(),
		req.GetIsAnonymous(), req.GetAllowRetract(), req.GetHideResultsUntilClose(), req.GetShuffleOptions())
	if err != nil {
		return nil, err
	}

	channel, err := s.resolveConversationChannel(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	client, ok := s.pluginClientForChannel(channel)
	if !ok {
		return nil, status.Errorf(codes.FailedPrecondition, "el plugin %q no está disponible para crear encuestas", channel.Provider)
	}

	outCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	resp, err := client.SendPoll(outCtx, &conduitv1.PluginSendPollRequest{
		AccountId:             channel.AccountID,
		RemoteChatId:          channel.RemoteID,
		Question:              poll.Question,
		Options:               req.GetOptions(),
		SelectableCount:       int32(poll.SelectableCount),
		IsAnonymous:           poll.IsAnonymous,
		IsQuiz:                poll.IsQuiz,
		CorrectOptionIds:      poll.CorrectOptionIDs,
		Explanation:           poll.Explanation,
		CloseAtUnix:           poll.CloseAtUnix,
		AllowRetract:          poll.AllowRetract,
		HideResultsUntilClose: poll.HideResultsUntilClose,
		ShuffleOptions:        poll.ShuffleOptions,
		Title:                 req.GetTitle(),
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó la encuesta: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó la encuesta sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return nil, status.Error(codes.FailedPrecondition, reason)
	}

	now := time.Now()
	msgID := uuid.New().String()
	remoteID := strings.TrimSpace(resp.GetRemoteMessageId())
	if remoteID == "" {
		remoteID = "poll-" + msgID
	}
	// La encuesta local combina la definición pedida (flags de quiz, explicación,
	// cierre) con lo que confirmó el proveedor (id remoto, opciones, votos).
	if resp.GetPoll() != nil {
		remote := storage.PollProtoToDomain(resp.GetPoll())
		if remote.Question != "" {
			poll.Question = remote.Question
		}
		if len(remote.Options) > 0 {
			poll.Options = remote.Options
		}
		if remote.SelectableCount > 0 {
			poll.SelectableCount = remote.SelectableCount
		}
		if len(remote.CorrectOptionIDs) > 0 {
			poll.CorrectOptionIDs = remote.CorrectOptionIDs
		}
		if remote.Explanation != "" {
			poll.Explanation = remote.Explanation
		}
		if remote.CloseAtUnix > 0 {
			poll.CloseAtUnix = remote.CloseAtUnix
		}
		poll.IsQuiz = poll.IsQuiz || remote.IsQuiz
		poll.IsAnonymous = poll.IsAnonymous || remote.IsAnonymous
		poll.AllowRetract = poll.AllowRetract || remote.AllowRetract
		poll.TotalVotes = remote.TotalVotes
		if remote.PollID != "" {
			poll.PollID = remote.PollID
		}
	}
	if poll.PollID == "" {
		poll.PollID = remoteID
	}
	poll.CreatorIsMe = true

	msg := &domain.Message{
		ID:              msgID,
		ConversationID:  conversationID,
		ChannelID:       channel.ID,
		RemoteMessageID: remoteID,
		SenderType:      domain.SenderMe,
		Body:            poll.Question,
		ContentType:     domain.ContentTypePoll,
		Status:          domain.StatusSent,
		SentAt:          now,
		Poll:            poll,
	}
	if replyTo := strings.TrimSpace(req.GetReplyToMessageId()); replyTo != "" {
		msg.ReplyToMessageID = &replyTo
	}
	if err := s.db.SaveMessage(ctx, msg); err != nil {
		return nil, status.Errorf(codes.Internal, "la encuesta se envió pero no se pudo guardar: %v", err)
	}
	s.bus.Publish(eventbus.EventMessageSent, msg)

	return &conduitv1.SendPollResponse{
		Success: true,
		Message: domainMsgToProto(msg),
	}, nil
}

// ClosePoll cierra una encuesta existente (creador o admin) en el proveedor y localmente.
func (s *Server) ClosePoll(ctx context.Context, req *conduitv1.ClosePollRequest) (*conduitv1.ClosePollResponse, error) {
	msg, err := s.findPollMessage(ctx, req.GetMessageId())
	if err != nil {
		return nil, err
	}
	poll, err := s.db.GetPoll(ctx, msg.ID)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error leyendo encuesta: %v", err)
	}
	if poll == nil {
		return nil, status.Error(codes.FailedPrecondition, "el mensaje no es una encuesta")
	}
	if poll.IsClosed {
		return &conduitv1.ClosePollResponse{Success: true, Poll: storage.PollDomainToProto(poll)}, nil
	}

	channel, _ := s.db.GetChannelByID(ctx, msg.ChannelID)
	if client, ok := s.pluginClientForChannel(channel); ok && channel != nil {
		outCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		resp, callErr := client.ClosePoll(outCtx, &conduitv1.PluginClosePollRequest{
			RemoteChatId:    channel.RemoteID,
			RemoteMessageId: msg.RemoteMessageID,
		})
		if callErr != nil {
			return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó cerrar la encuesta: %s", status.Convert(callErr).Message())
		}
		if resp != nil && !resp.GetSuccess() {
			reason := strings.TrimSpace(resp.GetErrorMessage())
			if reason == "" {
				reason = "el proveedor rechazó cerrar la encuesta"
			}
			return nil, status.Error(codes.FailedPrecondition, reason)
		}
	}

	if err := s.db.SetPollClosed(ctx, msg.ID, true); err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudo cerrar la encuesta: %v", err)
	}
	poll.IsClosed = true
	msg.Poll = poll
	s.bus.Publish(eventbus.EventMessageUpdated, msg)
	return &conduitv1.ClosePollResponse{Success: true, Poll: storage.PollDomainToProto(poll)}, nil
}

// GetPollVoters lista quién votó, por opción. Prefiere el proveedor y cae a los
// votos locales guardados cuando la consulta al proveedor no está disponible.
func (s *Server) GetPollVoters(ctx context.Context, req *conduitv1.GetPollVotersRequest) (*conduitv1.GetPollVotersResponse, error) {
	msg, err := s.findPollMessage(ctx, req.GetMessageId())
	if err != nil {
		return nil, err
	}
	poll, err := s.db.GetPoll(ctx, msg.ID)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error leyendo encuesta: %v", err)
	}
	if poll == nil {
		return nil, status.Error(codes.FailedPrecondition, "el mensaje no es una encuesta")
	}
	limit := int(req.GetLimit())
	if limit <= 0 {
		limit = 50
	}
	offset := int(req.GetOffset())
	if offset < 0 {
		offset = 0
	}

	channel, _ := s.db.GetChannelByID(ctx, msg.ChannelID)
	if client, ok := s.pluginClientForChannel(channel); ok && channel != nil {
		outCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		resp, callErr := client.GetPollVoters(outCtx, &conduitv1.PluginGetPollVotersRequest{
			RemoteChatId:    channel.RemoteID,
			RemoteMessageId: msg.RemoteMessageID,
			OptionId:        req.GetOptionId(),
			Limit:           int32(limit),
			Offset:          int32(offset),
		})
		if callErr == nil && resp != nil && resp.GetSuccess() && len(resp.GetVoters()) > 0 {
			return &conduitv1.GetPollVotersResponse{
				Success: true,
				Voters:  resp.GetVoters(),
				HasMore: resp.GetHasMore(),
			}, nil
		}
	}

	rows, hasMore, err := s.db.GetPollVoters(ctx, msg.ID, req.GetOptionId(), limit, offset)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error leyendo votantes: %v", err)
	}
	var voters []*conduitv1.PollVoter
	for _, v := range rows {
		voters = append(voters, &conduitv1.PollVoter{
			UserId:      v.UserID,
			DisplayName: v.DisplayName,
			VotedAtUnix: v.VotedAtUnix,
		})
	}
	return &conduitv1.GetPollVotersResponse{Success: true, Voters: voters, HasMore: hasMore}, nil
}

// findPollMessage resuelve un mensaje por id local o remoto.
func (s *Server) findPollMessage(ctx context.Context, messageID string) (*domain.Message, error) {
	messageID = strings.TrimSpace(messageID)
	if messageID == "" {
		return nil, status.Error(codes.InvalidArgument, "message_id es obligatorio")
	}
	msg, err := s.db.FindMessageByID(ctx, messageID)
	if err != nil || msg == nil {
		if found, fErr := s.db.FindMessageByRemoteID(ctx, "", messageID); fErr == nil && found != nil {
			return found, nil
		}
		return nil, status.Errorf(codes.NotFound, "mensaje %s no encontrado", messageID)
	}
	return msg, nil
}
