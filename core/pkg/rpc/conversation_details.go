package rpc

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// GetConversationDetails arma el panel de información de una conversación. Para un
// grupo devuelve los metadatos locales y el snapshot de miembros con su rol, y con
// refresh pide antes al proveedor una foto nueva. Si ese refresco falla se responde
// con los datos persistidos y el motivo en refresh_error, nunca con una lista vacía
// por un problema de red: el panel sigue siendo útil sin conexión.
func (s *Server) GetConversationDetails(ctx context.Context, req *conduitv1.GetConversationDetailsRequest) (*conduitv1.GetConversationDetailsResponse, error) {
	conversationID := strings.TrimSpace(req.GetConversationId())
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
		return nil, status.Error(codes.Internal, fmt.Sprintf("no se pudo leer la conversación: %v", err))
	}

	resp := &conduitv1.GetConversationDetailsResponse{Conversation: conv}
	if meta, err := s.db.GetGroupMeta(ctx, conversationID); err == nil {
		resp.Description = meta.Description
	}
	if !conv.GetIsGroup() {
		return resp, nil
	}

	provider := s.conversationProvider(ctx, conv)
	accountID := s.conversationAccountID(ctx, conv)
	resp.GroupInfoAvailable = s.hasGroupInfoCapability(provider)

	if req.GetRefresh() && resp.GroupInfoAvailable {
		selfRole, refreshErr := s.refreshGroupDetails(ctx, conv, provider, accountID)
		if refreshErr != nil {
			resp.RefreshError = refreshErr.Error()
		} else {
			resp.SelfRole = selfRole
		}
		// El refresco pudo traer título, avatar y descripción nuevos: la respuesta
		// se rearma con lo que quedó persistido para que el panel no muestre datos viejos.
		if refreshed, err := s.db.GetConversationByID(ctx, conversationID); err == nil {
			resp.Conversation = refreshed
		}
		if meta, err := s.db.GetGroupMeta(ctx, conversationID); err == nil {
			resp.Description = meta.Description
		}
	}

	stored, err := s.db.ListParticipants(ctx, conversationID)
	if err != nil {
		return nil, status.Error(codes.Internal, fmt.Sprintf("no se pudieron leer los participantes: %v", err))
	}

	participants := make([]*conduitv1.GroupParticipant, 0, len(stored))
	// El nombre que el usuario ya lleva en su lista de contactos manda sobre el que
	// reporta el proveedor: sin esto, un miembro guardado como "Ana" aparece con el
	// número de teléfono porque el proveedor no expone un nombre para él.
	for i := range stored {
		p := &stored[i]
		if p.ContactID == "" || p.ChannelID == "" {
			contactID, channelID := s.resolveParticipantChannel(ctx, p.Provider, p.AccountID, p.RemoteID)
			if p.ContactID == "" {
				p.ContactID = contactID
			}
			if p.ChannelID == "" {
				p.ChannelID = channelID
			}
		}
	}
	contactIDs := make([]string, 0, len(stored))
	for _, p := range stored {
		if p.ContactID != "" {
			contactIDs = append(contactIDs, p.ContactID)
		}
	}
	contactNames, err := s.db.ContactNamesByIDs(ctx, contactIDs)
	if err != nil {
		// El panel sigue siendo útil sin los nombres guardados: no se rompe por esto.
		contactNames = nil
	}
	for _, p := range stored {
		if resp.SelfRole == "" && p.IsSelf {
			resp.SelfRole = p.Role
		}
		displayName := p.DisplayName
		if name := strings.TrimSpace(contactNames[p.ContactID]); name != "" {
			displayName = name
		}
		participants = append(participants, &conduitv1.GroupParticipant{
			RemoteId:    p.RemoteID,
			ContactId:   p.ContactID,
			DisplayName: displayName,
			Phone:       p.Phone,
			AvatarUrl:   p.AvatarURL,
			Role:        p.Role,
			IsSelf:      p.IsSelf,
			Provider:    p.Provider,
			AccountId:   p.AccountID,
			ChannelId:   p.ChannelID,
			Handle:      p.Handle,
		})
	}
	resp.Participants = participants
	resp.MemberCount = int32(len(participants))
	return resp, nil
}

// conversationChannel devuelve el canal dueño del hilo: el activo y, si no hay, el del
// último mensaje. nil cuando el hilo todavía no tiene canal resuelto.
func (s *Server) conversationChannel(ctx context.Context, conv *conduitv1.ProtoConversation) *domain.ContactChannel {
	channelID := strings.TrimSpace(conv.GetActiveChannelId())
	if channelID == "" {
		channelID, _ = s.db.LatestChannelIDForConversation(ctx, conv.GetId())
	}
	if channelID == "" {
		return nil
	}
	channel, err := s.db.GetChannelByID(ctx, channelID)
	if err != nil {
		return nil
	}
	return channel
}

// conversationProvider resuelve el proveedor dueño de la conversación: el campo
// provider cuando viene completo, si no el canal del hilo y, como último recurso, el
// prefijo del id ("whatsapp_...", "telegram_..."). El nombre más largo gana para que un
// plugin con guion bajo en el id no se confunda con otro más corto.
func (s *Server) conversationProvider(ctx context.Context, conv *conduitv1.ProtoConversation) string {
	if provider := strings.ToLower(strings.TrimSpace(conv.GetProvider())); provider != "" {
		return provider
	}
	if channel := s.conversationChannel(ctx, conv); channel != nil && channel.Provider != "" {
		return string(channel.Provider)
	}
	best := ""
	if s.plugins != nil {
		for _, inst := range s.plugins.ListInstances() {
			if inst == nil || inst.Name == "" {
				continue
			}
			if strings.HasPrefix(conv.GetId(), inst.Name+"_") && len(inst.Name) > len(best) {
				best = inst.Name
			}
		}
	}
	if best != "" {
		return best
	}
	if i := strings.Index(conv.GetId(), "_"); i > 0 {
		return conv.GetId()[:i]
	}
	return ""
}

// groupChatID es el identificador del grupo en el proveedor.
func groupChatID(conv *conduitv1.ProtoConversation, provider string) string {
	if serverID := strings.TrimSpace(conv.GetServerId()); serverID != "" {
		return serverID
	}
	return strings.TrimPrefix(conv.GetId(), provider+"_")
}

// conversationAccountID resuelve la cuenta dueña del hilo a partir de su canal.
// Vacío cuando no se puede determinar.
func (s *Server) conversationAccountID(ctx context.Context, conv *conduitv1.ProtoConversation) string {
	channel := s.conversationChannel(ctx, conv)
	if channel == nil {
		return ""
	}
	return channel.AccountID
}

// groupInfoClient devuelve el cliente del plugin dueño del grupo. El segundo valor
// indica si el plugin declara la capacidad group_info y está corriendo.
func (s *Server) groupInfoClient(provider string) (conduitv1.PluginServiceClient, bool) {
	return s.pluginClientFor(provider, pluginsdk.CapabilityGroupInfo)
}

// pluginClientFor devuelve el cliente del plugin del proveedor junto con la marca de
// si declara la capacidad pedida. Una capacidad ausente nunca se consulta: el panel
// prefiere no ofrecer la acción antes que fallar con el error del proveedor.
func (s *Server) pluginClientFor(provider, capability string) (conduitv1.PluginServiceClient, bool) {
	if s.plugins == nil || provider == "" {
		return nil, false
	}
	inst, ok := s.plugins.GetInstance(provider)
	if !ok || inst == nil || inst.RPC == nil {
		return nil, false
	}
	return inst.RPC, hasCapability(inst.Manifest, capability)
}

func (s *Server) hasGroupInfoCapability(provider string) bool {
	_, available := s.groupInfoClient(provider)
	return available
}

// hasCapability compara sin importar mayúsculas ni espacios: las capacidades son
// texto libre declarado por cada plugin.
func hasCapability(manifest *conduitv1.PluginManifest, want string) bool {
	for _, capability := range manifest.GetCapabilities() {
		if strings.EqualFold(strings.TrimSpace(capability), want) {
			return true
		}
	}
	return false
}

// refreshGroupDetails pide al proveedor la foto actual del grupo, actualiza título,
// descripción y avatar, y reemplaza el snapshot de miembros. Devuelve el rol propio.
func (s *Server) refreshGroupDetails(ctx context.Context, conv *conduitv1.ProtoConversation, provider, accountID string) (string, error) {
	client, available := s.groupInfoClient(provider)
	if !available || client == nil {
		return "", fmt.Errorf("el plugin %q no expone información de grupos", provider)
	}

	info, err := client.GetGroupInfo(ctx, &conduitv1.PluginGetGroupInfoRequest{
		AccountId: accountID,
		ChatId:    groupChatID(conv, provider),
	})
	if err != nil {
		return "", err
	}
	if info == nil {
		return "", fmt.Errorf("el plugin %q devolvió una respuesta vacía", provider)
	}

	if err := s.persistGroupSnapshot(ctx, conv, provider, accountID,
		info.GetTitle(), info.GetDescription(), info.GetAvatarUrl(), info.GetParticipants()); err != nil {
		return "", err
	}
	return normalizeParticipantRole(info.GetSelfRole()), nil
}

// persistGroupSnapshot guarda la foto que reportó el proveedor: metadatos primero y el
// snapshot de miembros después. Es el único camino de escritura del snapshot, así un
// refresco de GetGroupInfo y una mutación confirmada dejan el mismo estado local.
func (s *Server) persistGroupSnapshot(ctx context.Context, conv *conduitv1.ProtoConversation, provider, accountID, title, description, avatarURL string, pluginParticipants []*conduitv1.PluginGroupParticipant) error {
	if err := s.db.UpdateGroupMetadata(ctx, conv.GetId(), title, description, avatarURL); err != nil {
		return err
	}

	participants := make([]domain.GroupParticipant, 0, len(pluginParticipants))
	for _, p := range pluginParticipants {
		remoteID := strings.TrimSpace(p.GetRemoteId())
		// Un miembro sin identificador no se puede vincular ni accionar: se omite en
		// lugar de tirar abajo el panel completo del grupo.
		if remoteID == "" {
			continue
		}
		participant := domain.GroupParticipant{
			ConversationID: conv.GetId(),
			RemoteID:       remoteID,
			Provider:       provider,
			AccountID:      accountID,
			DisplayName:    p.GetDisplayName(),
			Phone:          p.GetPhone(),
			Handle:         p.GetHandle(),
			AvatarURL:      p.GetAvatarUrl(),
			Role:           normalizeParticipantRole(p.GetRole()),
			IsSelf:         p.GetIsSelf(),
		}
		if !participant.IsSelf {
			participant.ContactID, participant.ChannelID = s.resolveParticipantChannel(ctx, provider, accountID, participant.RemoteID)
		}
		participants = append(participants, participant)
	}

	return s.db.ReplaceParticipants(ctx, conv.GetId(), participants)
}

// resolveParticipantChannel busca el contacto unificado y el canal 1:1 ya conocidos de
// un miembro. No crea contactos: un miembro desconocido queda sin canal y el panel
// deshabilita iniciar chat con el motivo visible, en lugar de ensuciar la lista de
// contactos con números que el usuario nunca guardó.
func (s *Server) resolveParticipantChannel(ctx context.Context, provider, accountID, remoteID string) (string, string) {
	if s.db == nil || strings.TrimSpace(remoteID) == "" || provider == "" {
		return "", ""
	}
	if accountID != "" {
		if channel, err := s.db.GetChannelByProviderAccountAndRemoteID(ctx, provider, accountID, remoteID); err == nil && channel != nil {
			return channel.ContactID, channel.ID
		}
	}
	channel, err := s.db.GetChannelByProviderAndRemoteID(ctx, provider, remoteID)
	if err != nil || channel == nil {
		return "", ""
	}
	return channel.ContactID, channel.ID
}

// normalizeParticipantRole acota el rol a los valores que el panel sabe pintar.
func normalizeParticipantRole(role string) string {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case domain.RoleOwner:
		return domain.RoleOwner
	case domain.RoleAdmin:
		return domain.RoleAdmin
	case domain.RoleMember:
		return domain.RoleMember
	default:
		return domain.RoleUnknown
	}
}
