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
			voters := s.enrichPollVoters(ctx, msg.ConversationID, channel, resp.GetVoters())
			return &conduitv1.GetPollVotersResponse{
				Success: true,
				Voters:  voters,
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
	voters = s.enrichPollVoters(ctx, msg.ConversationID, channel, voters)
	return &conduitv1.GetPollVotersResponse{Success: true, Voters: voters, HasMore: hasMore}, nil
}

// isRawVoterLabel indica si un texto parece un identificador crudo (JID, LID,
// ID de Telegram tipo u12345, teléfono o "me") en vez de un nombre legible.
func isRawVoterLabel(label, userID string) bool {
	trimmed := strings.TrimSpace(label)
	if trimmed == "" || trimmed == strings.TrimSpace(userID) || strings.EqualFold(trimmed, "me") {
		return true
	}
	if strings.Contains(trimmed, "@") {
		return true
	}
	if len(trimmed) > 1 && (trimmed[0] == 'u' || trimmed[0] == 'U') && isAllDigits(trimmed[1:]) {
		return true
	}
	digits := 0
	for _, r := range trimmed {
		switch {
		case r >= '0' && r <= '9':
			digits++
		case r == '+' || r == '-' || r == ' ' || r == '(' || r == ')':
		default:
			return false
		}
	}
	return digits > 0
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func voterDigits(raw string) string {
	s := strings.TrimSpace(raw)
	if idx := strings.IndexByte(s, '@'); idx > 0 {
		s = s[:idx]
	}
	if idx := strings.IndexByte(s, ':'); idx > 0 {
		s = s[:idx]
	}
	if len(s) > 1 && (s[0] == 'u' || s[0] == 'U') && isAllDigits(s[1:]) {
		return s[1:]
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			b.WriteByte(s[i])
		} else if s[i] != '+' && s[i] != '-' && s[i] != ' ' && s[i] != '(' && s[i] != ')' {
			return ""
		}
	}
	return b.String()
}

func voterCandidates(raw string) (remoteIDs []string, phones []string) {
	seenID := map[string]bool{}
	seenPhone := map[string]bool{}
	addID := func(v string) {
		v = strings.TrimSpace(v)
		if v != "" && !seenID[v] {
			seenID[v] = true
			remoteIDs = append(remoteIDs, v)
		}
	}
	addPhone := func(v string) {
		v = strings.TrimSpace(v)
		if v != "" && !seenPhone[v] {
			seenPhone[v] = true
			phones = append(phones, v)
		}
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	addID(trimmed)
	if idx := strings.IndexByte(trimmed, '@'); idx > 0 {
		user := trimmed[:idx]
		domainPart := trimmed[idx:]
		if colon := strings.IndexByte(user, ':'); colon > 0 {
			user = user[:colon]
			addID(user + domainPart)
		}
		addID(user)
		if isAllDigits(user) && len(user) >= 7 {
			addPhone("+" + user)
			addID(user + "@s.whatsapp.net")
		}
	} else if len(trimmed) > 1 && (trimmed[0] == 'u' || trimmed[0] == 'U') && isAllDigits(trimmed[1:]) {
		addID("u" + trimmed[1:])
		addID(trimmed[1:])
	} else if d := voterDigits(trimmed); len(d) >= 7 {
		addPhone("+" + d)
		addID(d)
		addID(d + "@s.whatsapp.net")
		addID("u" + d)
	}
	return remoteIDs, phones
}

// enrichPollVoters reemplaza identificadores crudos (JID, LID, u<id>, "me") por
// nombres de contacto de Conduit o de los participantes del grupo.
func (s *Server) enrichPollVoters(ctx context.Context, conversationID string, channel *domain.ContactChannel, voters []*conduitv1.PollVoter) []*conduitv1.PollVoter {
	if len(voters) == 0 {
		return voters
	}
	provider := ""
	if channel != nil {
		provider = string(channel.Provider)
	}
	participantNames := map[string]string{}
	if parts, err := s.db.ListParticipants(ctx, conversationID); err == nil {
		for _, p := range parts {
			name := strings.TrimSpace(p.DisplayName)
			if isRawVoterLabel(name, p.RemoteID) {
				continue
			}
			ids, _ := voterCandidates(p.RemoteID)
			for _, key := range ids {
				if participantNames[key] == "" {
					participantNames[key] = name
				}
			}
		}
	}
	lookupContactName := func(remoteIDs, phones []string) string {
		for _, rid := range remoteIDs {
			var ch *domain.ContactChannel
			if provider != "" {
				ch, _ = s.db.GetChannelByProviderAndRemoteID(ctx, provider, rid)
			}
			if ch == nil {
				ch, _ = s.db.FindChannelByRemoteIDAcrossProviders(ctx, rid)
			}
			if ch != nil && ch.ContactID != "" {
				if c, err := s.db.GetContactByID(ctx, ch.ContactID); err == nil && c != nil {
					if name := strings.TrimSpace(c.DisplayName); !isRawVoterLabel(name, rid) {
						return name
					}
				}
			}
		}
		for _, phone := range phones {
			if c, err := s.db.FindContactByPhone(ctx, phone); err == nil && c != nil {
				if name := strings.TrimSpace(c.DisplayName); !isRawVoterLabel(name, phone) {
					return name
				}
			}
		}
		return ""
	}
	out := make([]*conduitv1.PollVoter, 0, len(voters))
	for _, v := range voters {
		if v == nil {
			continue
		}
		userID := strings.TrimSpace(v.GetUserId())
		displayName := strings.TrimSpace(v.GetDisplayName())
		if strings.EqualFold(userID, "me") || strings.EqualFold(displayName, "me") {
			out = append(out, &conduitv1.PollVoter{
				UserId:      userID,
				DisplayName: "Tú",
				VotedAtUnix: v.GetVotedAtUnix(),
			})
			continue
		}
		remoteIDs, phones := voterCandidates(userID)
		if displayName != "" && displayName != userID {
			extraIDs, extraPhones := voterCandidates(displayName)
			remoteIDs = append(remoteIDs, extraIDs...)
			phones = append(phones, extraPhones...)
		}
		if name := lookupContactName(remoteIDs, phones); name != "" {
			displayName = name
		} else if isRawVoterLabel(displayName, userID) {
			for _, key := range remoteIDs {
				if pName := participantNames[key]; pName != "" {
					displayName = pName
					break
				}
			}
		}
		if displayName == "" {
			displayName = userID
		}
		out = append(out, &conduitv1.PollVoter{
			UserId:      userID,
			DisplayName: displayName,
			VotedAtUnix: v.GetVotedAtUnix(),
		})
	}
	return out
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
