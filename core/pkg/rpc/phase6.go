package rpc

import (
	"context"
	"strings"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/storage"
	"github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// ListStatuses devuelve los estados/historias vigentes. Cuando se pide una cuenta
// cuyo plugin declara `stories`, se refrescan desde el proveedor y se persisten;
// si el plugin no los expone se sirve la caché local en modo solo lectura.
func (s *Server) ListStatuses(ctx context.Context, req *conduitv1.ListStatusesRequest) (*conduitv1.ListStatusesResponse, error) {
	if s.db == nil {
		return nil, status.Error(codes.Internal, "almacenamiento no disponible")
	}
	accountID := strings.TrimSpace(req.GetAccountId())
	nowUnix := time.Now().Unix()
	provider := ""
	if accountID != "" {
		accounts, err := s.db.ListAccounts(ctx)
		if err != nil {
			return nil, status.Errorf(codes.Internal, "no se pudieron listar las cuentas: %v", err)
		}
		provider = resolveAccountProvider(accounts, accountID)
	}
	if provider != "" {
		if client, ok := s.pluginClientFor(provider, pluginsdk.CapabilityStories); ok && client != nil {
			outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
			defer cancel()
			resp, err := client.ListStatuses(outCtx, &conduitv1.PluginListStatusesRequest{AccountId: accountID})
			if err == nil && resp != nil {
				for _, st := range resp.GetStatuses() {
					if st == nil {
						continue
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
						record.ID = provider + ":" + record.RemoteJID + ":" + st.GetId()
					}
					if record.ContentType == "" {
						record.ContentType = "text"
					}
					_ = s.db.SaveStatusUpdate(ctx, &record)
				}
			}
		}
	}
	list, err := s.db.ListStatusUpdates(ctx, provider, accountID, nowUnix)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudieron listar los estados: %v", err)
	}
	resp := &conduitv1.ListStatusesResponse{}
	for _, st := range list {
		resp.Statuses = append(resp.Statuses, storage.StatusUpdateToProto(st))
	}
	return resp, nil
}

// SendEventRsvp envía la respuesta (going/not_going/maybe) de un evento de grupo.
func (s *Server) SendEventRsvp(ctx context.Context, req *conduitv1.SendEventRsvpRequest) (*conduitv1.SendEventRsvpResponse, error) {
	conversationID := strings.TrimSpace(req.GetConversationId())
	if conversationID == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}
	response := strings.ToLower(strings.TrimSpace(req.GetResponse()))
	switch response {
	case "going", "not_going", "maybe":
	default:
		return nil, status.Error(codes.InvalidArgument, `response debe ser "going", "not_going" o "maybe"`)
	}
	if s.db == nil {
		return nil, status.Error(codes.Internal, "almacenamiento no disponible")
	}
	channel, err := s.resolveConversationChannel(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	provider := strings.ToLower(string(channel.Provider))
	client, ok := s.pluginClientFor(provider, pluginsdk.CapabilityGroupEvents)
	if !ok || client == nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el plugin %q no admite RSVP de eventos", provider)
	}
	remoteMessageID := strings.TrimSpace(req.GetMessageId())
	if msg, err := s.db.FindMessageByID(ctx, req.GetMessageId()); err == nil && msg != nil && msg.RemoteMessageID != "" {
		remoteMessageID = msg.RemoteMessageID
	}
	outCtx, cancel := context.WithTimeout(ctx, phase5PluginTimeout)
	defer cancel()
	resp, err := client.SendEventRsvp(outCtx, &conduitv1.PluginEventRsvpRequest{
		AccountId:       channel.AccountID,
		RemoteChatId:    channel.RemoteID,
		RemoteMessageId: remoteMessageID,
		Response:        response,
	})
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "el proveedor rechazó el RSVP: %s", status.Convert(err).Message())
	}
	if resp == nil || !resp.GetSuccess() {
		reason := "el proveedor rechazó el RSVP sin indicar el motivo"
		if resp != nil && strings.TrimSpace(resp.GetErrorMessage()) != "" {
			reason = strings.TrimSpace(resp.GetErrorMessage())
		}
		return &conduitv1.SendEventRsvpResponse{Success: false, ErrorMessage: reason}, nil
	}
	return &conduitv1.SendEventRsvpResponse{Success: true}, nil
}
