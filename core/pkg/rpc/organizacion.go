package rpc

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// UpdateConversationState aplica archivado/silencio/fijado/no leído/TTL en
// SQLite y sincroniza el estado con el proveedor cuando el plugin lo soporta
// (best-effort, igual que borradores y acciones de chat).
func (s *Server) UpdateConversationState(ctx context.Context, req *conduitv1.UpdateConversationStateRequest) (*conduitv1.UpdateConversationStateResponse, error) {
	conversationID := strings.TrimSpace(req.GetConversationId())
	if conversationID == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}
	updated, err := s.db.UpdateConversationState(ctx, conversationID, req)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, status.Error(codes.NotFound, "conversación no encontrada")
		}
		return nil, status.Errorf(codes.Internal, "no se pudo actualizar el estado: %v", err)
	}
	s.dispatchConversationState(ctx, conversationID, req)
	return &conduitv1.UpdateConversationStateResponse{Success: true, Conversation: updated}, nil
}

func (s *Server) dispatchConversationState(ctx context.Context, conversationID string, req *conduitv1.UpdateConversationStateRequest) {
	channel, err := s.resolveConversationChannel(ctx, conversationID)
	if err != nil || channel == nil {
		return
	}
	client, ok := s.pluginClientForChannel(channel)
	if !ok {
		return
	}
	callCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	_, _ = client.UpdateConversationState(callCtx, &conduitv1.PluginConversationStateRequest{
		RemoteChatId:           channel.RemoteID,
		AccountId:              channel.AccountID,
		Archived:               req.GetArchived(),
		SetArchived:            req.GetSetArchived(),
		MutedUntilUnix:         req.GetMutedUntilUnix(),
		SetMuted:               req.GetSetMuted(),
		Pinned:                 req.GetPinned(),
		SetPinned:              req.GetSetPinned(),
		UnreadMarked:           req.GetUnreadMarked(),
		SetUnreadMarked:        req.GetSetUnreadMarked(),
		DisappearingTtlSeconds: req.GetDisappearingTtlSeconds(),
		SetDisappearingTtl:     req.GetSetDisappearingTtl(),
	})
}

// DeleteConversation elimina la conversación local (mensajes en cascada) y pide
// al proveedor borrar el chat (best-effort).
func (s *Server) DeleteConversation(ctx context.Context, req *conduitv1.DeleteConversationRequest) (*conduitv1.DeleteConversationResponse, error) {
	conversationID := strings.TrimSpace(req.GetConversationId())
	if conversationID == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}
	channel, _ := s.resolveConversationChannel(ctx, conversationID)
	if err := s.db.DeleteConversation(ctx, conversationID); err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudo eliminar la conversación: %v", err)
	}
	s.dispatchConversationDelete(ctx, channel, false)
	return &conduitv1.DeleteConversationResponse{Success: true}, nil
}

// ClearConversation borra los mensajes locales (conservando destacados si se pide)
// y vacía el historial en el proveedor (best-effort).
func (s *Server) ClearConversation(ctx context.Context, req *conduitv1.ClearConversationRequest) (*conduitv1.ClearConversationResponse, error) {
	conversationID := strings.TrimSpace(req.GetConversationId())
	if conversationID == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}
	channel, _ := s.resolveConversationChannel(ctx, conversationID)
	if _, err := s.db.ClearConversationMessages(ctx, conversationID, req.GetKeepStarred()); err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudo vaciar la conversación: %v", err)
	}
	s.dispatchConversationDelete(ctx, channel, true)
	return &conduitv1.ClearConversationResponse{Success: true}, nil
}

func (s *Server) dispatchConversationDelete(ctx context.Context, channel *domain.ContactChannel, clearOnly bool) {
	if channel == nil {
		return
	}
	client, ok := s.pluginClientForChannel(channel)
	if !ok {
		return
	}
	callCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	_, _ = client.DeleteConversation(callCtx, &conduitv1.PluginDeleteConversationRequest{
		RemoteChatId: channel.RemoteID,
		AccountId:    channel.AccountID,
		ClearOnly:    clearOnly,
	})
}

// providerNameForAccount resuelve el nombre del proveedor ('whatsapp', 'telegram'...)
// de una cuenta para ubicar su plugin.
func (s *Server) providerNameForAccount(ctx context.Context, accountID string) string {
	acc, err := s.db.GetAccountByID(ctx, accountID)
	if err != nil || acc == nil {
		return ""
	}
	switch acc.GetProvider() {
	case conduitv1.Provider_PROVIDER_WHATSAPP:
		return "whatsapp"
	case conduitv1.Provider_PROVIDER_TELEGRAM:
		return "telegram"
	case conduitv1.Provider_PROVIDER_DISCORD:
		return "discord"
	}
	return ""
}

// ListFolders lista las carpetas locales; si hay cuenta, refresca primero desde
// el plugin (Telegram DialogFilters) y persiste el resultado.
func (s *Server) ListFolders(ctx context.Context, req *conduitv1.ListFoldersRequest) (*conduitv1.ListFoldersResponse, error) {
	accountID := strings.TrimSpace(req.GetAccountId())
	if accountID != "" {
		if provider := s.providerNameForAccount(ctx, accountID); provider != "" {
			if inst, ok := s.pluginClientForProvider(provider); ok {
				callCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
				res, err := inst.ListFolders(callCtx, &conduitv1.PluginFolderListRequest{AccountId: accountID})
				cancel()
				if err == nil && res != nil {
					for _, f := range res.GetFolders() {
						if f == nil {
							continue
						}
						f.Provider = provider
						f.AccountId = accountID
						if strings.TrimSpace(f.Id) == "" {
							if existing, findErr := s.db.FindFolderByRemote(ctx, provider, accountID, f.GetRemoteId()); findErr == nil {
								f.Id = existing.Id
							} else {
								f.Id = uuid.NewString()
							}
						}
						_ = s.db.UpsertFolder(ctx, f)
					}
				}
			}
		}
	}
	folders, err := s.db.ListFolders(ctx, accountID)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudieron listar las carpetas: %v", err)
	}
	return &conduitv1.ListFoldersResponse{Folders: folders}, nil
}

// pluginClientForProvider devuelve el cliente RPC de un plugin en ejecución.
func (s *Server) pluginClientForProvider(provider string) (conduitv1.PluginServiceClient, bool) {
	if s.plugins == nil || provider == "" {
		return nil, false
	}
	inst, ok := s.plugins.GetInstance(provider)
	if !ok || inst == nil || inst.RPC == nil {
		return nil, false
	}
	return inst.RPC, true
}

// UpdateFolder crea o actualiza una carpeta local y la sincroniza con el
// proveedor (Telegram DialogFilters) cuando la cuenta lo soporta.
func (s *Server) UpdateFolder(ctx context.Context, req *conduitv1.UpdateFolderRequest) (*conduitv1.UpdateFolderResponse, error) {
	f := req.GetFolder()
	if f == nil || strings.TrimSpace(f.GetTitle()) == "" {
		return &conduitv1.UpdateFolderResponse{Success: false, ErrorMessage: "la carpeta necesita un título"}, nil
	}
	if strings.TrimSpace(f.Id) == "" {
		if f.GetRemoteId() != "" && f.GetAccountId() != "" {
			if existing, err := s.db.FindFolderByRemote(ctx, f.GetProvider(), f.GetAccountId(), f.GetRemoteId()); err == nil {
				f.Id = existing.Id
			}
		}
		if strings.TrimSpace(f.Id) == "" {
			f.Id = uuid.NewString()
		}
	}
	if err := s.db.UpsertFolder(ctx, f); err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudo guardar la carpeta: %v", err)
	}
	if provider := s.providerNameForAccount(ctx, f.GetAccountId()); provider != "" {
		if client, ok := s.pluginClientForProvider(provider); ok {
			callCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
			_, _ = client.UpdateFolder(callCtx, &conduitv1.PluginUpdateFolderRequest{Folder: f})
			cancel()
		}
	}
	stored, err := s.db.GetFolderByID(ctx, f.GetId())
	if err != nil {
		stored = f
	}
	return &conduitv1.UpdateFolderResponse{Folder: stored, Success: true}, nil
}

// DeleteFolder elimina una carpeta local y la borra en el proveedor si aplica.
func (s *Server) DeleteFolder(ctx context.Context, req *conduitv1.DeleteFolderRequest) (*conduitv1.DeleteFolderResponse, error) {
	id := strings.TrimSpace(req.GetId())
	if id == "" {
		return nil, status.Error(codes.InvalidArgument, "id es obligatorio")
	}
	folder, _ := s.db.GetFolderByID(ctx, id)
	if err := s.db.DeleteFolder(ctx, id); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, status.Error(codes.NotFound, "carpeta no encontrada")
		}
		return nil, status.Errorf(codes.Internal, "no se pudo borrar la carpeta: %v", err)
	}
	if folder != nil {
		if provider := folder.GetProvider(); provider != "" {
			if client, ok := s.pluginClientForProvider(provider); ok {
				callCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
				_, _ = client.UpdateFolder(callCtx, &conduitv1.PluginUpdateFolderRequest{Folder: folder, Delete: true})
				cancel()
			}
		}
	}
	return &conduitv1.DeleteFolderResponse{Success: true}, nil
}
