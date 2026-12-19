package rpc

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// groupAdminTarget reúne todo lo que una mutación de grupo necesita resolver antes de
// hablar con el proveedor: la conversación local, su plugin y el id del grupo remoto.
type groupAdminTarget struct {
	conversation *conduitv1.ProtoConversation
	client       conduitv1.PluginServiceClient
	provider     string
	accountID    string
	chatID       string
}

// AddGroupMember agrega un miembro al grupo llamando al plugin. El panel se rearma
// con el snapshot que confirma el proveedor, nunca con optimistic updates.
func (s *Server) AddGroupMember(ctx context.Context, req *conduitv1.AddGroupMemberRequest) (*conduitv1.GetConversationDetailsResponse, error) {
	remoteID := strings.TrimSpace(req.GetRemoteId())
	if remoteID == "" {
		return nil, status.Error(codes.InvalidArgument, "remote_id es obligatorio para agregar un miembro")
	}
	return s.applyGroupAdmin(ctx, req.GetConversationId(), conduitv1.GroupAdminOp_GROUP_ADMIN_OP_ADD, remoteID, strings.TrimSpace(req.GetDisplayName()))
}

// RemoveGroupMember quita un miembro del grupo previa confirmación del proveedor.
func (s *Server) RemoveGroupMember(ctx context.Context, req *conduitv1.RemoveGroupMemberRequest) (*conduitv1.GetConversationDetailsResponse, error) {
	remoteID := strings.TrimSpace(req.GetRemoteId())
	if remoteID == "" {
		return nil, status.Error(codes.InvalidArgument, "remote_id es obligatorio para quitar un miembro")
	}
	return s.applyGroupAdmin(ctx, req.GetConversationId(), conduitv1.GroupAdminOp_GROUP_ADMIN_OP_REMOVE, remoteID, "")
}

// SetGroupMemberRole traduce el rol pedido por el panel a la operación del proveedor:
// "admin" promueve, "member" degrada y cualquier otro valor no llega al plugin.
func (s *Server) SetGroupMemberRole(ctx context.Context, req *conduitv1.SetGroupMemberRoleRequest) (*conduitv1.GetConversationDetailsResponse, error) {
	remoteID := strings.TrimSpace(req.GetRemoteId())
	if remoteID == "" {
		return nil, status.Error(codes.InvalidArgument, "remote_id es obligatorio para cambiar el rol de un miembro")
	}
	var op conduitv1.GroupAdminOp
	switch strings.ToLower(strings.TrimSpace(req.GetRole())) {
	case domain.RoleAdmin:
		op = conduitv1.GroupAdminOp_GROUP_ADMIN_OP_PROMOTE
	case domain.RoleMember:
		op = conduitv1.GroupAdminOp_GROUP_ADMIN_OP_DEMOTE
	default:
		return nil, status.Error(codes.InvalidArgument, `el rol debe ser "admin" o "member"`)
	}
	return s.applyGroupAdmin(ctx, req.GetConversationId(), op, remoteID, "")
}

// LeaveGroup sale del grupo y conserva el hilo local: el snapshot de miembros se vacía
// y la conversación queda marcada como salida, con el historial legible.
func (s *Server) LeaveGroup(ctx context.Context, req *conduitv1.LeaveGroupRequest) (*conduitv1.GetConversationDetailsResponse, error) {
	return s.applyGroupAdmin(ctx, req.GetConversationId(), conduitv1.GroupAdminOp_GROUP_ADMIN_OP_LEAVE, "", "")
}

// applyGroupAdmin valida el gate local (grupo, capability y rol propio), ejecuta la
// operación en el proveedor y sólo después escribe el estado local. Un rechazo del
// proveedor deja participantes, metadatos y marca de salida intactos. displayName es
// el nombre que eligió el usuario al agregar a alguien: el proveedor no lo impone, así
// que sólo se usa como respaldo cuando su snapshot no trae nombre para ese miembro.
func (s *Server) applyGroupAdmin(ctx context.Context, conversationID string, op conduitv1.GroupAdminOp, remoteID, displayName string) (*conduitv1.GetConversationDetailsResponse, error) {
	// Salir del grupo es un derecho de cualquier miembro; administrar miembros exige owner/admin.
	requireAdmin := op != conduitv1.GroupAdminOp_GROUP_ADMIN_OP_LEAVE
	target, err := s.resolveGroupAdminTarget(ctx, conversationID, requireAdmin)
	if err != nil {
		return nil, err
	}

	resp, err := target.client.GroupAdmin(ctx, &conduitv1.PluginGroupAdminRequest{
		AccountId: target.accountID,
		ChatId:    target.chatID,
		Op:        op,
		RemoteId:  remoteID,
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó la acción: %s", status.Convert(err).Message())
	}
	if resp == nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el plugin %q devolvió una respuesta vacía", target.provider)
	}
	if !resp.GetSuccess() {
		reason := strings.TrimSpace(resp.GetErrorMessage())
		if reason == "" {
			reason = "el proveedor rechazó la acción sin indicar el motivo"
		}
		return nil, status.Errorf(codes.FailedPrecondition, "%s", reason)
	}

	if op == conduitv1.GroupAdminOp_GROUP_ADMIN_OP_LEAVE {
		if err := s.applyGroupLeave(ctx, target, resp); err != nil {
			return nil, status.Errorf(codes.Internal, "no se pudo guardar la salida del grupo: %v", err)
		}
	} else {
		if op == conduitv1.GroupAdminOp_GROUP_ADMIN_OP_ADD && displayName != "" {
			// El nombre que eligió el usuario no viaja al proveedor: se usa como respaldo
			// cuando el snapshot confirmado no trae nombre para el miembro agregado, para
			// que el panel no muestre la fila sin nombre.
			for _, p := range resp.GetParticipants() {
				if p.GetRemoteId() == remoteID && strings.TrimSpace(p.GetDisplayName()) == "" {
					p.DisplayName = displayName
				}
			}
		}
		if err := s.persistGroupSnapshot(ctx, target.conversation, target.provider, target.accountID,
			resp.GetTitle(), resp.GetDescription(), resp.GetAvatarUrl(), resp.GetParticipants()); err != nil {
			return nil, status.Errorf(codes.Internal, "no se pudo actualizar el snapshot del grupo: %v", err)
		}
	}

	return s.GetConversationDetails(ctx, &conduitv1.GetConversationDetailsRequest{ConversationId: target.conversation.GetId()})
}

// applyGroupLeave marca la salida y vacía el snapshot en ese orden, en un solo paso
// lógico: el usuario ya no pertenece al grupo, pero el hilo y sus mensajes no se tocan.
func (s *Server) applyGroupLeave(ctx context.Context, target *groupAdminTarget, resp *conduitv1.PluginGroupAdminResponse) error {
	// Salida + limpieza de participantes + metadatos que devolvió el proveedor en
	// una única transacción (el proveedor puede completar título/avatar, nunca
	// borrar los metadatos locales).
	return s.db.ApplyGroupLeave(ctx, target.conversation.GetId(), time.Now(), resp.GetTitle(), resp.GetDescription(), resp.GetAvatarUrl())
}

// resolveGroupAdminTarget impone el gate de S1/S5 antes de cualquier llamada al
// proveedor: la conversación tiene que ser un grupo, el plugin declarar group_admin y
// el rol propio ser owner/admin según el snapshot persistido.
func (s *Server) resolveGroupAdminTarget(ctx context.Context, conversationID string, requireAdmin bool) (*groupAdminTarget, error) {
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
		return nil, status.Error(codes.Internal, fmt.Sprintf("no se pudo leer la conversación: %v", err))
	}
	if !conv.GetIsGroup() {
		return nil, status.Error(codes.FailedPrecondition, "la conversación no es un grupo")
	}

	provider := s.conversationProvider(ctx, conv)
	client, available := s.pluginClientFor(provider, pluginsdk.CapabilityGroupAdmin)
	if !available || client == nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el plugin %q no admite administrar miembros de grupos", provider)
	}

	if requireAdmin {
		role, err := s.selfGroupRole(ctx, conversationID)
		if err != nil {
			return nil, status.Error(codes.Internal, fmt.Sprintf("no se pudieron leer los participantes: %v", err))
		}
		if role != domain.RoleOwner && role != domain.RoleAdmin {
			return nil, status.Error(codes.PermissionDenied, "sólo el dueño o un administrador del grupo puede administrar sus miembros")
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

// selfGroupRole lee el rol propio del snapshot persistido, igual que el panel de grupo.
// Sin miembro propio reconocible el rol es unknown y la acción queda bloqueada.
func (s *Server) selfGroupRole(ctx context.Context, conversationID string) (string, error) {
	participants, err := s.db.ListParticipants(ctx, conversationID)
	if err != nil {
		return "", err
	}
	for _, p := range participants {
		if p.IsSelf {
			return normalizeParticipantRole(p.Role), nil
		}
	}
	return domain.RoleUnknown, nil
}

// SearchDirectory devuelve candidatos para agregar a un grupo: contactos guardados de
// la misma cuenta y proveedor, más el directorio del proveedor cuando el plugin declara
// contact_directory. Un directorio ausente o que falla deja los contactos guardados y
// se informa en error: la búsqueda nunca se cae entera por el directorio (S2).
const (
	searchDirectoryDefaultLimit = 50
	searchDirectoryMaxLimit     = 100
)

func (s *Server) SearchDirectory(ctx context.Context, req *conduitv1.SearchDirectoryRequest) (*conduitv1.SearchDirectoryResponse, error) {
	accountID := strings.TrimSpace(req.GetAccountId())
	if accountID == "" {
		return nil, status.Error(codes.InvalidArgument, "account_id es obligatorio")
	}
	if s.db == nil {
		return nil, status.Error(codes.Internal, "almacenamiento no disponible")
	}

	contacts, err := s.db.ListContacts(ctx)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error listando contactos: %v", err)
	}

	provider, err := s.directoryProvider(ctx, accountID, contacts)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudo resolver el proveedor de la cuenta: %v", err)
	}

	resp := &conduitv1.SearchDirectoryResponse{}
	if provider == "" {
		resp.Error = "no se pudo determinar el proveedor de la cuenta; no se pueden buscar candidatos"
		return resp, nil
	}

	entries, seen := savedDirectoryEntries(contacts, provider, accountID, req.GetQuery())
	resp.Entries = entries

	client, available := s.pluginClientFor(provider, pluginsdk.CapabilityContactDirectory)
	if !available || client == nil {
		resp.Error = fmt.Sprintf("el plugin %q no ofrece el directorio de contactos; se muestran sólo los contactos guardados", provider)
		return resp, nil
	}

	// El límite se acota antes de salir hacia el plugin y antes de truncar la
	// respuesta: un 0 o negativo no puede pedir "todo" al proveedor.
	limit := int(req.GetLimit())
	if limit <= 0 {
		limit = searchDirectoryDefaultLimit
	}
	if limit > searchDirectoryMaxLimit {
		limit = searchDirectoryMaxLimit
	}
	directory, err := client.SearchDirectory(ctx, &conduitv1.PluginSearchDirectoryRequest{
		AccountId: accountID,
		Query:     req.GetQuery(),
		Limit:     int32(limit),
	})
	if err != nil {
		resp.Error = fmt.Sprintf("el directorio del proveedor no está disponible: %s", status.Convert(err).Message())
		return resp, nil
	}
	if directory == nil {
		resp.Error = fmt.Sprintf("el plugin %q devolvió un directorio vacío", provider)
		return resp, nil
	}
	if reason := strings.TrimSpace(directory.GetErrorMessage()); reason != "" {
		resp.Error = fmt.Sprintf("el directorio del proveedor no está disponible: %s", reason)
		return resp, nil
	}

	for _, entry := range directory.GetEntries() {
		remoteID := strings.TrimSpace(entry.GetRemoteId())
		// Un candidato sin id no se puede agregar: se descarta en lugar de romper la lista.
		if remoteID == "" {
			continue
		}
		if _, exists := seen[remoteID]; exists {
			continue
		}
		seen[remoteID] = struct{}{}
		resp.Entries = append(resp.Entries, &conduitv1.DirectoryEntry{
			RemoteId:       remoteID,
			DisplayName:    entry.GetDisplayName(),
			Phone:          entry.GetPhone(),
			Handle:         entry.GetHandle(),
			AvatarUrl:      entry.GetAvatarUrl(),
			IsKnownContact: entry.GetIsKnownContact(),
		})
	}

	if len(resp.Entries) > limit {
		resp.Entries = resp.Entries[:limit]
	}
	return resp, nil
}

// directoryProvider resuelve el proveedor dueño de la cuenta. La tabla de cuentas es la
// fuente principal; si la cuenta no está registrada todavía se usa el canal guardado de
// algún contacto con esa misma cuenta, para que el selector siga siendo útil.
func (s *Server) directoryProvider(ctx context.Context, accountID string, contacts []domain.Contact) (string, error) {
	accounts, err := s.db.ListAccounts(ctx)
	if err != nil {
		return "", err
	}
	if provider := resolveAccountProvider(accounts, accountID); provider != "" {
		return provider, nil
	}
	for i := range contacts {
		for _, channel := range contacts[i].Channels {
			if channel.AccountID == accountID && channel.Provider != "" {
				return strings.ToLower(string(channel.Provider)), nil
			}
		}
	}
	return "", nil
}

// savedDirectoryEntries arma los candidatos que ya son contactos guardados de la misma
// cuenta y proveedor, filtrados por la consulta. Devuelve además el índice de remote_id
// vistos para deduplicar la mezcla con el directorio.
func savedDirectoryEntries(contacts []domain.Contact, provider, accountID, query string) ([]*conduitv1.DirectoryEntry, map[string]struct{}) {
	entries := make([]*conduitv1.DirectoryEntry, 0)
	seen := make(map[string]struct{})
	for i := range contacts {
		contact := &contacts[i]
		for _, channel := range contact.Channels {
			if strings.ToLower(string(channel.Provider)) != provider || channel.AccountID != accountID || channel.RemoteID == "" {
				continue
			}
			if !matchesDirectoryQuery(query, contact.DisplayName, contact.Phone, channel.RemoteID, channel.Handle) {
				continue
			}
			if _, exists := seen[channel.RemoteID]; exists {
				break
			}
			seen[channel.RemoteID] = struct{}{}
			entries = append(entries, &conduitv1.DirectoryEntry{
				RemoteId:       channel.RemoteID,
				ContactId:      contact.ID,
				DisplayName:    contact.DisplayName,
				Phone:          contact.Phone,
				Handle:         channel.Handle,
				AvatarUrl:      contact.AvatarURL,
				IsKnownContact: true,
			})
			// Un contacto con varios canales del mismo proveedor se ofrece una sola vez.
			break
		}
	}
	return entries, seen
}

// matchesDirectoryQuery compara sin mayúsculas contra los datos visibles de un candidato.
// Una consulta vacía no filtra nada.
func matchesDirectoryQuery(query string, fields ...string) bool {
	query = strings.ToLower(strings.TrimSpace(query))
	if query == "" {
		return true
	}
	for _, field := range fields {
		if strings.Contains(strings.ToLower(field), query) {
			return true
		}
	}
	return false
}
