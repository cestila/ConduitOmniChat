package rpc

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/eventbus"
	"github.com/cestila/ConduitOmniChat/core/pkg/storage"
	"github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
)

const (
	scheduledMessageMaxAttempts = 3
	phase5PluginTimeout         = 20 * time.Second
)

// resolveAccountProviderAndClient resuelve proveedor y cliente del plugin para una
// cuenta, verificando la capacidad pedida antes de invocar cualquier RPC.
func (s *Server) resolveAccountProviderAndClient(ctx context.Context, accountID, capability string) (string, conduitv1.PluginServiceClient, error) {
	accountID = strings.TrimSpace(accountID)
	if accountID == "" {
		return "", nil, status.Error(codes.InvalidArgument, "account_id es obligatorio")
	}
	if s.db == nil {
		return "", nil, status.Error(codes.Internal, "almacenamiento no disponible")
	}
	accounts, err := s.db.ListAccounts(ctx)
	if err != nil {
		return "", nil, status.Errorf(codes.Internal, "no se pudieron listar las cuentas: %v", err)
	}
	provider := resolveAccountProvider(accounts, accountID)
	if provider == "" {
		return "", nil, status.Errorf(codes.NotFound, "cuenta no encontrada: %s", accountID)
	}
	client, ok := s.pluginClientFor(provider, capability)
	if !ok || client == nil {
		return provider, nil, status.Errorf(codes.FailedPrecondition, "el plugin %q no admite esta operación", provider)
	}
	return provider, client, nil
}

// phase5GroupTarget valida que la conversación sea un grupo, resuelve el plugin con
// la capacidad pedida y, opcionalmente, exige rol owner/admin.
func (s *Server) phase5GroupTarget(ctx context.Context, conversationID, capability string, requireAdmin bool) (*groupAdminTarget, error) {
	conversationID = strings.TrimSpace(conversationID)
	if conversationID == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}
	if s.db == nil {
		return nil, status.Error(codes.Internal, "almacenamiento no disponible")
	}
	conv, err := s.db.GetConversationByID(ctx, conversationID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, status.Error(codes.NotFound, "conversación no encontrada")
		}
		return nil, status.Errorf(codes.Internal, "no se pudo leer la conversación: %v", err)
	}
	if !conv.GetIsGroup() {
		return nil, status.Error(codes.FailedPrecondition, "la conversación no es un grupo")
	}
	provider := s.conversationProvider(ctx, conv)
	if provider == "" {
		return nil, status.Error(codes.FailedPrecondition, "no se pudo resolver el proveedor del grupo")
	}
	client, ok := s.pluginClientFor(provider, capability)
	if !ok || client == nil {
		// Compatibilidad: un plugin group_admin también puede editar info del grupo.
		if capability == pluginsdk.CapabilityGroupManage {
			client, ok = s.pluginClientFor(provider, pluginsdk.CapabilityGroupAdmin)
		}
		if !ok || client == nil {
			return nil, status.Errorf(codes.FailedPrecondition, "el plugin %q no admite esta operación de grupo", provider)
		}
	}
	if requireAdmin {
		role, err := s.selfGroupRole(ctx, conversationID)
		if err != nil {
			return nil, status.Errorf(codes.Internal, "no se pudieron leer los participantes: %v", err)
		}
		if role != domain.RoleOwner && role != domain.RoleAdmin {
			return nil, status.Error(codes.PermissionDenied, "sólo el dueño o un administrador del grupo puede realizar esta acción")
		}
	}
	return &groupAdminTarget{
		conversation: conv,
		client:       client,
		provider:     provider,
		accountID:    s.conversationAccountID(ctx, conv),
		chatID:       groupChatID(conv, provider),
	}, nil
}

func (s *Server) publishGroupUpdated(ctx context.Context, convID, title, description, avatarURL, selfRole string, memberCount int32, remoteChatID, provider string) {
	if s.bus == nil {
		return
	}
	s.bus.Publish(eventbus.EventGroupUpdated, &conduitv1.GroupUpdatedEvent{
		ConversationId: convID,
		Title:          title,
		Description:    description,
		AvatarUrl:      avatarURL,
		SelfRole:       selfRole,
		MemberCount:    memberCount,
		RemoteChatId:   remoteChatID,
		Provider:       provider,
	})
}

// CreateGroup crea un grupo en el proveedor y registra su conversación local.
func (s *Server) CreateGroup(ctx context.Context, req *conduitv1.CreateGroupRequest) (*conduitv1.CreateGroupResponse, error) {
	title := strings.TrimSpace(req.GetTitle())
	if title == "" {
		return nil, status.Error(codes.InvalidArgument, "el título del grupo es obligatorio")
	}
	participants := make([]string, 0, len(req.GetParticipantRemoteIds()))
	for _, p := range req.GetParticipantRemoteIds() {
		if p = strings.TrimSpace(p); p != "" {
			participants = append(participants, p)
		}
	}
	if len(participants) == 0 {
		return nil, status.Error(codes.InvalidArgument, "un grupo necesita al menos un participante")
	}
	provider, client, err := s.resolveAccountProviderAndClient(ctx, req.GetAccountId(), pluginsdk.CapabilityGroupCreate)
	if err != nil {
		return nil, err
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	resp, err := client.CreateGroup(outCtx, &conduitv1.PluginCreateGroupRequest{
		AccountId:            req.GetAccountId(),
		Title:                title,
		Description:          strings.TrimSpace(req.GetDescription()),
		ParticipantRemoteIds: participants,
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó crear el grupo: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó crear el grupo sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return nil, status.Error(codes.FailedPrecondition, reason)
	}
	remoteChatID := strings.TrimSpace(resp.GetRemoteChatId())
	if remoteChatID == "" {
		return nil, status.Error(codes.FailedPrecondition, "el proveedor no devolvió el id del grupo creado")
	}
	now := time.Now()
	channelID := uuid.New().String()
	if existing, _ := s.db.GetChannelByProviderAndRemoteID(ctx, provider, remoteChatID); existing != nil && existing.ID != "" {
		channelID = existing.ID
	} else {
		if err := s.db.SaveChannel(ctx, &domain.ContactChannel{
			ID:          channelID,
			ContactID:   "",
			Provider:    domain.Provider(provider),
			AccountID:   req.GetAccountId(),
			RemoteID:    remoteChatID,
			Handle:      title,
			IsPreferred: true,
		}); err != nil {
			return nil, status.Errorf(codes.Internal, "no se pudo guardar el canal del grupo: %v", err)
		}
	}
	convID := fmt.Sprintf("%s:%s", provider, remoteChatID)
	groupTitle := strings.TrimSpace(resp.GetTitle())
	if groupTitle == "" {
		groupTitle = title
	}
	if err := s.db.EnsureConversation(ctx, &domain.Conversation{
		ID:              convID,
		ContactID:       nil,
		IsGroup:         true,
		Title:           groupTitle,
		LastMessageAt:   now,
		ActiveChannelID: &channelID,
		ServerID:        remoteChatID,
		ChannelType:     "group",
		Description:     strings.TrimSpace(req.GetDescription()),
	}); err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudo guardar la conversación del grupo: %v", err)
	}
	s.publishGroupUpdated(ctx, convID, groupTitle, strings.TrimSpace(req.GetDescription()), "", domain.RoleOwner, int32(len(participants)+1), remoteChatID, provider)
	details, err := s.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: convID})
	if err != nil {
		return &conduitv1.CreateGroupResponse{Success: true, Conversation: &conduitv1.ProtoConversation{Id: convID, IsGroup: true, Title: groupTitle, ServerId: remoteChatID}}, nil
	}
	return &conduitv1.CreateGroupResponse{Success: true, Conversation: details.GetConversation()}, nil
}

// UpdateGroupInfo edita título/descripción/avatar del grupo tras confirmación del proveedor.
func (s *Server) UpdateGroupInfo(ctx context.Context, req *conduitv1.UpdateGroupInfoRequest) (*conduitv1.UpdateGroupInfoResponse, error) {
	if !req.GetSetTitle() && !req.GetSetDescription() && strings.TrimSpace(req.GetAvatarPath()) == "" {
		return nil, status.Error(codes.InvalidArgument, "no hay cambios para actualizar en el grupo")
	}
	if req.GetSetTitle() && strings.TrimSpace(req.GetTitle()) == "" {
		return nil, status.Error(codes.InvalidArgument, "el título del grupo no puede quedar vacío")
	}
	target, err := s.phase5GroupTarget(ctx, req.GetConversationId(), pluginsdk.CapabilityGroupManage, true)
	if err != nil {
		return nil, err
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	resp, err := target.client.UpdateGroupInfo(outCtx, &conduitv1.PluginUpdateGroupInfoRequest{
		AccountId:      target.accountID,
		RemoteChatId:   target.chatID,
		Title:          strings.TrimSpace(req.GetTitle()),
		Description:    strings.TrimSpace(req.GetDescription()),
		SetTitle:       req.GetSetTitle(),
		SetDescription: req.GetSetDescription(),
		AvatarPath:     strings.TrimSpace(req.GetAvatarPath()),
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó la edición del grupo: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó la edición del grupo sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return nil, status.Error(codes.FailedPrecondition, reason)
	}
	conv := target.conversation
	newTitle := conv.GetTitle()
	if req.GetSetTitle() {
		newTitle = strings.TrimSpace(req.GetTitle())
	}
	oldDesc := ""
	if details, derr := s.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: conv.GetId()}); derr == nil {
		oldDesc = details.GetDescription()
	}
	newDesc := oldDesc
	if req.GetSetDescription() {
		newDesc = strings.TrimSpace(req.GetDescription())
	}
	if err := s.db.UpdateGroupMetadata(ctx, conv.GetId(), newTitle, newDesc, conv.GetAvatarUrl()); err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudo actualizar el grupo: %v", err)
	}
	role, _ := s.selfGroupRole(ctx, conv.GetId())
	parts, _ := s.db.ListParticipants(ctx, conv.GetId())
	s.publishGroupUpdated(ctx, conv.GetId(), newTitle, newDesc, conv.GetAvatarUrl(), role, int32(len(parts)), target.chatID, target.provider)
	details, err := s.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: conv.GetId()})
	if err != nil {
		return &conduitv1.UpdateGroupInfoResponse{Success: true, Conversation: conv}, nil
	}
	return &conduitv1.UpdateGroupInfoResponse{Success: true, Conversation: details.GetConversation()}, nil
}

// ManageInviteLink obtiene, revoca o une al enlace de invitación del grupo.
func (s *Server) ManageInviteLink(ctx context.Context, req *conduitv1.ManageInviteLinkRequest) (*conduitv1.ManageInviteLinkResponse, error) {
	action := strings.ToLower(strings.TrimSpace(req.GetAction()))
	var (
		provider  string
		accountID string
		chatID    string
		client    conduitv1.PluginServiceClient
		err       error
	)
	switch action {
	case "join":
		link := strings.TrimSpace(req.GetLink())
		if link == "" {
			return nil, status.Error(codes.InvalidArgument, "link es obligatorio para unirse al grupo")
		}
		provider, client, err = s.resolveAccountProviderAndClient(ctx, req.GetAccountId(), pluginsdk.CapabilityInviteLinks)
		if err != nil {
			return nil, err
		}
		accountID = req.GetAccountId()
	case "get", "revoke":
		var target *groupAdminTarget
		target, err = s.phase5GroupTarget(ctx, req.GetConversationId(), pluginsdk.CapabilityInviteLinks, action == "revoke")
		if err != nil {
			return nil, err
		}
		provider, accountID, chatID, client = target.provider, target.accountID, target.chatID, target.client
	default:
		return nil, status.Error(codes.InvalidArgument, `action debe ser "get", "revoke" o "join"`)
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	resp, err := client.ManageInviteLink(outCtx, &conduitv1.PluginManageInviteLinkRequest{
		AccountId:    accountID,
		RemoteChatId: chatID,
		Action:       action,
		Link:         strings.TrimSpace(req.GetLink()),
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó la operación de enlace: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó la operación de enlace sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return nil, status.Error(codes.FailedPrecondition, reason)
	}
	_ = provider
	return &conduitv1.ManageInviteLinkResponse{Success: true, Link: resp.GetLink()}, nil
}

// ManageGroupMember ejecuta ban/unban/mute/unmute sobre un miembro del grupo.
func (s *Server) ManageGroupMember(ctx context.Context, req *conduitv1.ManageGroupMemberRequest) (*conduitv1.ManageGroupMemberResponse, error) {
	action := strings.ToLower(strings.TrimSpace(req.GetAction()))
	switch action {
	case "ban", "unban", "mute", "unmute":
	default:
		return nil, status.Error(codes.InvalidArgument, `action debe ser "ban", "unban", "mute" o "unmute"`)
	}
	remoteID := strings.TrimSpace(req.GetRemoteId())
	if remoteID == "" {
		return nil, status.Error(codes.InvalidArgument, "remote_id es obligatorio")
	}
	if req.GetDurationSeconds() < 0 {
		return nil, status.Error(codes.InvalidArgument, "duration_seconds no puede ser negativo")
	}
	target, err := s.phase5GroupTarget(ctx, req.GetConversationId(), pluginsdk.CapabilityGroupModeration, true)
	if err != nil {
		return nil, err
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	resp, err := target.client.ManageGroupMember(outCtx, &conduitv1.PluginManageGroupMemberRequest{
		AccountId:       target.accountID,
		RemoteChatId:    target.chatID,
		RemoteId:        remoteID,
		Action:          action,
		DurationSeconds: req.GetDurationSeconds(),
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó la moderación: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó la moderación sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return nil, status.Error(codes.FailedPrecondition, reason)
	}
	s.publishGroupUpdated(ctx, target.conversation.GetId(), target.conversation.GetTitle(), "", target.conversation.GetAvatarUrl(), "", 0, target.chatID, target.provider)
	return &conduitv1.ManageGroupMemberResponse{Success: true}, nil
}

// ListForumTopics lista los temas de un foro de Telegram.
func (s *Server) ListForumTopics(ctx context.Context, req *conduitv1.ListForumTopicsRequest) (*conduitv1.ListForumTopicsResponse, error) {
	target, err := s.phase5GroupTarget(ctx, req.GetConversationId(), pluginsdk.CapabilityForumTopics, false)
	if err != nil {
		return nil, err
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	resp, err := target.client.ManageForumTopics(outCtx, &conduitv1.PluginForumTopicsRequest{
		AccountId:    target.accountID,
		RemoteChatId: target.chatID,
		Action:       "list",
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó listar los temas: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó listar los temas sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return &conduitv1.ListForumTopicsResponse{ErrorMessage: reason}, nil
	}
	return &conduitv1.ListForumTopicsResponse{Topics: resp.GetTopics()}, nil
}

// ManageForumTopic crea, edita, cierra, reabre, fija o elimina un tema de foro.
func (s *Server) ManageForumTopic(ctx context.Context, req *conduitv1.ManageForumTopicRequest) (*conduitv1.ManageForumTopicResponse, error) {
	action := strings.ToLower(strings.TrimSpace(req.GetAction()))
	switch action {
	case "create", "edit", "close", "reopen", "pin", "delete":
	default:
		return nil, status.Error(codes.InvalidArgument, `action debe ser "create", "edit", "close", "reopen", "pin" o "delete"`)
	}
	if action == "create" && strings.TrimSpace(req.GetTitle()) == "" {
		return nil, status.Error(codes.InvalidArgument, "title es obligatorio para crear un tema")
	}
	if action != "create" && strings.TrimSpace(req.GetTopicId()) == "" {
		return nil, status.Error(codes.InvalidArgument, "topic_id es obligatorio")
	}
	target, err := s.phase5GroupTarget(ctx, req.GetConversationId(), pluginsdk.CapabilityForumTopics, true)
	if err != nil {
		return nil, err
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	closed := action == "close"
	pinned := req.GetPinned()
	if action == "pin" {
		pinned = true
	}
	resp, err := target.client.ManageForumTopics(outCtx, &conduitv1.PluginForumTopicsRequest{
		AccountId:    target.accountID,
		RemoteChatId: target.chatID,
		Action:       action,
		TopicId:      strings.TrimSpace(req.GetTopicId()),
		Title:        strings.TrimSpace(req.GetTitle()),
		IconEmoji:    strings.TrimSpace(req.GetIconEmoji()),
		Closed:       closed,
		Pinned:       pinned,
		Hidden:       req.GetHidden(),
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó la operación del tema: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó la operación del tema sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return nil, status.Error(codes.FailedPrecondition, reason)
	}
	out := &conduitv1.ManageForumTopicResponse{Success: true, Topics: resp.GetTopics()}
	for _, topic := range resp.GetTopics() {
		if topic.GetId() == strings.TrimSpace(req.GetTopicId()) {
			out.Topic = topic
			break
		}
	}
	if out.Topic == nil && len(resp.GetTopics()) > 0 {
		out.Topic = resp.GetTopics()[0]
	}
	return out, nil
}

// GetPostComments devuelve los comentarios de una publicación de canal.
func (s *Server) GetPostComments(ctx context.Context, req *conduitv1.GetPostCommentsRequest) (*conduitv1.GetPostCommentsResponse, error) {
	conversationID := strings.TrimSpace(req.GetConversationId())
	if conversationID == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}
	channel, err := s.resolveConversationChannel(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	provider := strings.ToLower(string(channel.Provider))
	client, ok := s.pluginClientFor(provider, pluginsdk.CapabilityPostComments)
	if !ok || client == nil {
		return &conduitv1.GetPostCommentsResponse{ErrorMessage: fmt.Sprintf("el plugin %q no soporta comentarios de canal", provider)}, nil
	}
	remoteMessageID := strings.TrimSpace(req.GetMessageId())
	if msg, err := s.db.FindMessageByID(ctx, req.GetMessageId()); err == nil && msg != nil && msg.RemoteMessageID != "" {
		remoteMessageID = msg.RemoteMessageID
	}
	limit := req.GetLimit()
	if limit <= 0 {
		limit = 50
	}
	if limit > 100 {
		limit = 100
	}
	if req.GetOffset() < 0 {
		return nil, status.Error(codes.InvalidArgument, "offset no puede ser negativo")
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	resp, err := client.GetPostComments(outCtx, &conduitv1.PluginPostCommentsRequest{
		AccountId:       channel.AccountID,
		RemoteChatId:    channel.RemoteID,
		RemoteMessageId: remoteMessageID,
		Limit:           limit,
		Offset:          req.GetOffset(),
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó leer los comentarios: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó leer los comentarios sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return &conduitv1.GetPostCommentsResponse{ErrorMessage: reason}, nil
	}
	out := &conduitv1.GetPostCommentsResponse{HasMore: resp.GetHasMore(), DiscussionChatId: resp.GetDiscussionChatId()}
	for _, c := range resp.GetComments() {
		out.Comments = append(out.Comments, &conduitv1.ProtoMessage{
			Id:              "comment-" + c.GetRemoteMessageId(),
			ConversationId:  conversationID,
			RemoteMessageId: c.GetRemoteMessageId(),
			SenderType:      "contact",
			Body:            c.GetBody(),
			SentAtUnix:      c.GetSentAtUnix(),
		})
	}
	return out, nil
}

// ListBotCommands devuelve los comandos disponibles para el autocompletado del compositor.
func (s *Server) ListBotCommands(ctx context.Context, req *conduitv1.ListBotCommandsRequest) (*conduitv1.ListBotCommandsResponse, error) {
	commands := []*conduitv1.BotCommand{
		{Command: "start", Description: "Iniciar la conversación con el bot", Source: "builtin"},
		{Command: "help", Description: "Mostrar la ayuda disponible", Source: "builtin"},
		{Command: "clear", Description: "Limpiar el historial de la conversación", Source: "builtin"},
		{Command: "search", Description: "Buscar mensajes en esta conversación", Source: "builtin"},
		{Command: "mute", Description: "Silenciar la conversación", Source: "builtin"},
		{Command: "unmute", Description: "Quitar el silencio de la conversación", Source: "builtin"},
		{Command: "pin", Description: "Fijar la conversación", Source: "builtin"},
		{Command: "unpin", Description: "Desfijar la conversación", Source: "builtin"},
		{Command: "poll", Description: "Crear una encuesta", Source: "builtin"},
		{Command: "location", Description: "Compartir una ubicación", Source: "builtin"},
		{Command: "contact", Description: "Compartir un contacto", Source: "builtin"},
		{Command: "schedule", Description: "Programar un mensaje", Source: "builtin"},
		{Command: "interactive", Description: "Enviar botones o lista interactiva", Source: "builtin"},
		{Command: "block", Description: "Bloquear al contacto", Source: "builtin"},
		{Command: "unblock", Description: "Desbloquear al contacto", Source: "builtin"},
		{Command: "settings", Description: "Abrir la configuración", Source: "builtin"},
	}
	return &conduitv1.ListBotCommandsResponse{Commands: commands}, nil
}

// SendInteractiveMessage envía una tarjeta con botones o lista interactiva y la guarda localmente.
func (s *Server) SendInteractiveMessage(ctx context.Context, req *conduitv1.SendInteractiveMessageRequest) (*conduitv1.SendInteractiveMessageResponse, error) {
	conversationID := strings.TrimSpace(req.GetConversationId())
	if conversationID == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}
	kind := strings.ToLower(strings.TrimSpace(req.GetKind()))
	if kind != "buttons" && kind != "list" {
		return nil, status.Error(codes.InvalidArgument, `kind debe ser "buttons" o "list"`)
	}
	body := strings.TrimSpace(req.GetBody())
	if body == "" {
		return nil, status.Error(codes.InvalidArgument, "el cuerpo del mensaje interactivo es obligatorio")
	}
	if kind == "buttons" && len(req.GetButtons()) == 0 {
		return nil, status.Error(codes.InvalidArgument, "los botones son obligatorios para kind=buttons")
	}
	if kind == "list" && len(req.GetSections()) == 0 {
		return nil, status.Error(codes.InvalidArgument, "las secciones son obligatorias para kind=list")
	}
	channel, err := s.resolveConversationChannel(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	provider := strings.ToLower(string(channel.Provider))
	client, ok := s.pluginClientFor(provider, pluginsdk.CapabilityInteractive)
	if !ok || client == nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el plugin %q no envía mensajes interactivos", provider)
	}
	pluginReq := &conduitv1.PluginInteractiveRequest{
		AccountId:    channel.AccountID,
		RemoteChatId: channel.RemoteID,
		Kind:         kind,
		Body:         body,
		Title:        strings.TrimSpace(req.GetTitle()),
		Footer:       strings.TrimSpace(req.GetFooter()),
	}
	for _, b := range req.GetButtons() {
		pluginReq.Buttons = append(pluginReq.Buttons, &conduitv1.PluginInteractiveButton{Id: b.GetId(), Text: b.GetText()})
	}
	for _, sec := range req.GetSections() {
		ps := &conduitv1.PluginInteractiveSection{Title: sec.GetTitle()}
		for _, row := range sec.GetRows() {
			ps.Rows = append(ps.Rows, &conduitv1.PluginInteractiveRow{Id: row.GetId(), Title: row.GetTitle(), Description: row.GetDescription()})
		}
		pluginReq.Sections = append(pluginReq.Sections, ps)
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	resp, err := client.SendInteractiveMessage(outCtx, pluginReq)
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó el mensaje interactivo: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó el mensaje interactivo sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return &conduitv1.SendInteractiveMessageResponse{ErrorMessage: reason}, nil
	}
	now := time.Now()
	msgID := uuid.New().String()
	remoteID := strings.TrimSpace(resp.GetRemoteMessageId())
	if remoteID == "" {
		remoteID = "interactive-" + msgID
	}
	// Guardar las filas de botones/servicios como ButtonRows para que la GUI las pinte.
	var rows []domain.ButtonRow
	if kind == "buttons" {
		btnRow := domain.ButtonRow{}
		for _, b := range req.GetButtons() {
			btnRow.Buttons = append(btnRow.Buttons, domain.Button{ID: b.GetId(), Text: b.GetText(), Type: "quick_reply"})
		}
		if len(btnRow.Buttons) > 0 {
			rows = append(rows, btnRow)
		}
	} else {
		for _, sec := range req.GetSections() {
			btnRow := domain.ButtonRow{}
			for _, row := range sec.GetRows() {
				btnRow.Buttons = append(btnRow.Buttons, domain.Button{ID: row.GetId(), Text: row.GetTitle(), Type: "quick_reply"})
			}
			if len(btnRow.Buttons) > 0 {
				rows = append(rows, btnRow)
			}
		}
	}
	shortTitle := strings.TrimSpace(req.GetTitle())
	content := body
	if shortTitle != "" {
		content = shortTitle + "\n" + body
	}
	msg := &domain.Message{
		ID:              msgID,
		ConversationID:  conversationID,
		ChannelID:       channel.ID,
		RemoteMessageID: remoteID,
		SenderType:      domain.SenderMe,
		Body:            content,
		ContentType:     domain.ContentTypeText,
		Status:          domain.StatusSent,
		SentAt:          now,
		ButtonRows:      rows,
	}
	if err := s.db.SaveMessage(ctx, msg); err != nil {
		return nil, status.Errorf(codes.Internal, "error al guardar mensaje interactivo: %v", err)
	}
	s.bus.Publish(eventbus.EventMessageSent, msg)
	return &conduitv1.SendInteractiveMessageResponse{Success: true, Message: domainMsgToProto(msg)}, nil
}

// ListScheduledMessages lista los envíos programados pendientes.
func (s *Server) ListScheduledMessages(ctx context.Context, req *conduitv1.ListScheduledMessagesRequest) (*conduitv1.ListScheduledMessagesResponse, error) {
	if s.db == nil {
		return nil, status.Error(codes.Internal, "almacenamiento no disponible")
	}
	list, err := s.db.ListScheduledMessages(ctx, strings.TrimSpace(req.GetConversationId()))
	if err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudieron listar los mensajes programados: %v", err)
	}
	resp := &conduitv1.ListScheduledMessagesResponse{}
	for _, m := range list {
		resp.Messages = append(resp.Messages, scheduledMessageToProto(m))
	}
	return resp, nil
}

// CancelScheduledMessage borra un envío programado pendiente.
func (s *Server) CancelScheduledMessage(ctx context.Context, req *conduitv1.CancelScheduledMessageRequest) (*conduitv1.CancelScheduledMessageResponse, error) {
	id := strings.TrimSpace(req.GetId())
	if id == "" {
		return nil, status.Error(codes.InvalidArgument, "id es obligatorio")
	}
	if err := s.db.DeleteScheduledMessage(ctx, id); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return &conduitv1.CancelScheduledMessageResponse{Success: false, ErrorMessage: "mensaje programado no encontrado"}, nil
		}
		return nil, status.Errorf(codes.Internal, "no se pudo cancelar el mensaje programado: %v", err)
	}
	return &conduitv1.CancelScheduledMessageResponse{Success: true}, nil
}

func scheduledMessageToProto(m storage.ScheduledMessage) *conduitv1.ScheduledMessage {
	return &conduitv1.ScheduledMessage{
		Id:               m.ID,
		ConversationId:   m.ConversationID,
		Body:             m.Body,
		ScheduleAtUnix:   m.ScheduleAtUnix,
		Silent:           m.Silent,
		ReplyToMessageId: scheduledReplyToID(m.RequestJSON),
	}
}

func scheduledReplyToID(requestJSON string) string {
	var probe struct {
		ReplyToMessageId string `json:"replyToMessageId"`
	}
	_ = json.Unmarshal([]byte(requestJSON), &probe)
	return probe.ReplyToMessageId
}

// RunScheduledMessages corre el scheduler de envíos programados hasta que se cancele ctx.
func (s *Server) RunScheduledMessages(ctx context.Context) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			_, _ = s.ProcessDueScheduledMessages(ctx, now)
		}
	}
}

// ProcessDueScheduledMessages procesa los envíos cuya hora ya pasó. Devuelve cuántos
// se enviaron; un fallo se reintenta hasta scheduledMessageMaxAttempts.
func (s *Server) ProcessDueScheduledMessages(ctx context.Context, now time.Time) (int, error) {
	if s.db == nil {
		return 0, status.Error(codes.Internal, "almacenamiento no disponible")
	}
	due, err := s.db.DueScheduledMessages(ctx, now.Unix())
	if err != nil {
		return 0, err
	}
	processed := 0
	for _, m := range due {
		var req conduitv1.SendMessageRequest
		if unmarshalErr := protojson.Unmarshal([]byte(m.RequestJSON), &req); unmarshalErr != nil {
			_ = s.db.MarkScheduledAttempt(ctx, m.ID, m.Attempts+1, unmarshalErr.Error(), true)
			continue
		}
		req.ScheduleAtUnix = 0
		if _, sendErr := s.SendMessage(ctx, &req); sendErr != nil {
			attempts := m.Attempts + 1
			_ = s.db.MarkScheduledAttempt(ctx, m.ID, attempts, sendErr.Error(), attempts >= scheduledMessageMaxAttempts)
			continue
		}
		_ = s.db.DeleteScheduledMessage(ctx, m.ID)
		processed++
	}
	return processed, nil
}

// BlockContact bloquea o desbloquea un contacto en su proveedor.
func (s *Server) BlockContact(ctx context.Context, req *conduitv1.BlockContactRequest) (*conduitv1.BlockContactResponse, error) {
	if s.db == nil {
		return nil, status.Error(codes.Internal, "almacenamiento no disponible")
	}
	contactID := strings.TrimSpace(req.GetContactId())
	if contactID == "" {
		if conv, err := s.db.GetConversationByID(ctx, strings.TrimSpace(req.GetConversationId())); err == nil && conv != nil {
			contactID = strings.TrimSpace(conv.GetContactId())
		}
	}
	if contactID == "" {
		return nil, status.Error(codes.InvalidArgument, "contact_id o conversation_id es obligatorio")
	}
	contact, err := s.db.GetContactByID(ctx, contactID)
	if err != nil || contact == nil {
		return nil, status.Error(codes.NotFound, "contacto no encontrado")
	}
	if len(contact.Channels) == 0 {
		return nil, status.Error(codes.FailedPrecondition, "el contacto no tiene canales de proveedor")
	}
	var channel *domain.ContactChannel
	for i := range contact.Channels {
		if contact.Channels[i].IsPreferred {
			channel = &contact.Channels[i]
			break
		}
	}
	if channel == nil {
		channel = &contact.Channels[0]
	}
	provider := strings.ToLower(string(channel.Provider))
	client, ok := s.pluginClientFor(provider, pluginsdk.CapabilityBlockContact)
	if !ok || client == nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el plugin %q no admite bloquear contactos", provider)
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	resp, err := client.BlockContact(outCtx, &conduitv1.PluginBlockContactRequest{
		AccountId: channel.AccountID,
		RemoteId:  channel.RemoteID,
		Blocked:   req.GetBlocked(),
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó el bloqueo: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó el bloqueo sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return nil, status.Error(codes.FailedPrecondition, reason)
	}
	return &conduitv1.BlockContactResponse{Success: true}, nil
}

// UpdateOwnProfile edita el perfil propio de la cuenta a través de su plugin.
func (s *Server) UpdateOwnProfile(ctx context.Context, req *conduitv1.UpdateOwnProfileRequest) (*conduitv1.UpdateOwnProfileResponse, error) {
	if !req.GetSetDisplayName() && !req.GetSetBio() && !req.GetSetAvatar() {
		return nil, status.Error(codes.InvalidArgument, "no hay cambios de perfil para aplicar")
	}
	if req.GetSetDisplayName() && strings.TrimSpace(req.GetDisplayName()) == "" {
		return nil, status.Error(codes.InvalidArgument, "el nombre no puede quedar vacío")
	}
	_, client, err := s.resolveAccountProviderAndClient(ctx, req.GetAccountId(), pluginsdk.CapabilityProfileEdit)
	if err != nil {
		return nil, err
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	resp, err := client.UpdateOwnProfile(outCtx, &conduitv1.PluginUpdateOwnProfileRequest{
		AccountId:      req.GetAccountId(),
		DisplayName:    strings.TrimSpace(req.GetDisplayName()),
		Bio:            strings.TrimSpace(req.GetBio()),
		AvatarPath:     strings.TrimSpace(req.GetAvatarPath()),
		SetDisplayName: req.GetSetDisplayName(),
		SetBio:         req.GetSetBio(),
		SetAvatar:      req.GetSetAvatar(),
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó la edición del perfil: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó la edición del perfil sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return nil, status.Error(codes.FailedPrecondition, reason)
	}
	return &conduitv1.UpdateOwnProfileResponse{
		Success:     true,
		DisplayName: strings.TrimSpace(req.GetDisplayName()),
		Bio:         strings.TrimSpace(req.GetBio()),
	}, nil
}

// SubmitAuthStep entrega al plugin un paso de autenticación interactiva (código o 2FA).
func (s *Server) SubmitAuthStep(ctx context.Context, req *conduitv1.SubmitAuthStepRequest) (*conduitv1.SubmitAuthStepResponse, error) {
	stepID := strings.TrimSpace(req.GetStepId())
	if stepID == "" {
		return nil, status.Error(codes.InvalidArgument, "step_id es obligatorio")
	}
	value := strings.TrimSpace(req.GetValue())
	if value == "" {
		return nil, status.Error(codes.InvalidArgument, "value es obligatorio")
	}
	_, client, err := s.resolveAccountProviderAndClient(ctx, req.GetAccountId(), pluginsdk.CapabilityAuthInteractive)
	if err != nil {
		return nil, err
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	resp, err := client.SubmitAuthStep(outCtx, &conduitv1.PluginSubmitAuthStepRequest{
		AccountId: req.GetAccountId(),
		StepId:    stepID,
		Value:     value,
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó el paso de autenticación: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó el paso de autenticación sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return &conduitv1.SubmitAuthStepResponse{Success: false, ErrorMessage: reason}, nil
	}
	return &conduitv1.SubmitAuthStepResponse{Success: true, NextStep: resp.GetNextStep(), Message: resp.GetMessage()}, nil
}
