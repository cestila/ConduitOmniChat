package rpc

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/buildinfo"
	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/eventbus"
	"github.com/cestila/ConduitOmniChat/core/pkg/identity"
	"github.com/cestila/ConduitOmniChat/core/pkg/plugininstall"
	"github.com/cestila/ConduitOmniChat/core/pkg/pluginmgr"
	"github.com/cestila/ConduitOmniChat/core/pkg/storage"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

// resolvedAttachment es un adjunto local ya validado, listo para persistir y enviar.
type resolvedAttachment struct {
	path            string
	name            string
	mimeType        string
	size            int64
	width           int
	height          int
	durationSeconds int
	waveform        []int
	isVoice         bool
	isAnimated      bool
	viewOnce        bool
	hasSpoiler      bool
	albumID         string
}

// resolveOutgoingAttachments valida los archivos locales que envía el cliente.
// Falla rápido si un archivo no existe: es un error del cliente, no del proveedor.
func resolveOutgoingAttachments(atts []*conduitv1.OutgoingAttachment) ([]resolvedAttachment, error) {
	resolved := make([]resolvedAttachment, 0, len(atts))
	for _, a := range atts {
		path := strings.TrimSpace(a.GetFilePath())
		if path == "" {
			return nil, status.Error(codes.InvalidArgument, "cada adjunto necesita file_path")
		}
		info, err := os.Stat(path)
		if err != nil || info.IsDir() {
			return nil, status.Errorf(codes.InvalidArgument, "adjunto inexistente o inválido: %s", path)
		}
		name := strings.TrimSpace(a.GetFileName())
		if name == "" {
			name = filepath.Base(path)
		}
		mimeType := strings.TrimSpace(a.GetMimeType())
		if mimeType == "" {
			mimeType = detectMimeType(path)
		}
		size := a.GetFileSize()
		if size <= 0 {
			size = info.Size()
		}
		waveform := make([]int, 0, len(a.GetWaveform()))
		for _, v := range a.GetWaveform() {
			waveform = append(waveform, int(v))
		}
		resolved = append(resolved, resolvedAttachment{
			path: path, name: name, mimeType: mimeType, size: size,
			width: int(a.GetWidth()), height: int(a.GetHeight()),
			durationSeconds: int(a.GetDurationSeconds()), waveform: waveform,
			isVoice: a.GetIsVoice(), isAnimated: a.GetIsAnimated(),
			viewOnce: a.GetViewOnce(), hasSpoiler: a.GetHasSpoiler(),
			albumID: a.GetAlbumId(),
		})
	}
	return resolved, nil
}

// detectMimeType infiere el MIME por extensión y, si no alcanza, por los primeros bytes.
func detectMimeType(path string) string {
	if byExt := mime.TypeByExtension(strings.ToLower(filepath.Ext(path))); byExt != "" {
		return stripMimeParams(byExt)
	}
	f, err := os.Open(path)
	if err != nil {
		return "application/octet-stream"
	}
	defer f.Close()
	buf := make([]byte, 512)
	n, _ := f.Read(buf)
	if n == 0 {
		return "application/octet-stream"
	}
	return stripMimeParams(http.DetectContentType(buf[:n]))
}

// stripMimeParams quita parámetros como "; charset=utf-8" para clasificar por prefijo.
func stripMimeParams(mimeType string) string {
	if i := strings.Index(mimeType, ";"); i > 0 {
		return strings.TrimSpace(mimeType[:i])
	}
	return mimeType
}

// contentTypeForAttachment clasifica un MIME en el ContentType del dominio.
func contentTypeForAttachment(mimeType string) domain.ContentType {
	switch {
	case strings.HasPrefix(mimeType, "image/"):
		return domain.ContentTypeImage
	case strings.HasPrefix(mimeType, "audio/"):
		return domain.ContentTypeAudio
	case strings.HasPrefix(mimeType, "video/"):
		return domain.ContentTypeVideo
	default:
		return domain.ContentTypeDocument
	}
}

// outgoingProtoAttachments traduce los adjuntos resueltos al contrato del plugin.
func outgoingProtoAttachments(atts []resolvedAttachment) []*conduitv1.OutgoingAttachment {
	out := make([]*conduitv1.OutgoingAttachment, 0, len(atts))
	for _, a := range atts {
		waveform := make([]int32, 0, len(a.waveform))
		for _, v := range a.waveform {
			waveform = append(waveform, int32(v))
		}
		out = append(out, &conduitv1.OutgoingAttachment{
			FilePath:        a.path,
			FileName:        a.name,
			MimeType:        a.mimeType,
			FileSize:        a.size,
			Width:           int32(a.width),
			Height:          int32(a.height),
			DurationSeconds: int32(a.durationSeconds),
			Waveform:        waveform,
			IsVoice:         a.isVoice,
			IsAnimated:      a.isAnimated,
			ViewOnce:        a.viewOnce,
			HasSpoiler:      a.hasSpoiler,
			AlbumId:         a.albumID,
		})
	}
	return out
}

// Server implementa la interfaz gRPC ConduitServiceServer.
type Server struct {
	conduitv1.UnimplementedConduitServiceServer
	db        *storage.DB
	bus       *eventbus.Bus
	graph     *identity.Graph
	plugins   *pluginmgr.Manager
	startTime time.Time

	// downloader es el motor de descargas de adjuntos a demanda (compartido con la autodescarga).
	downloader *Downloader

	historyMu       sync.Mutex
	historyCooldown map[string]time.Time

	// installer y loader permiten instalar plugins desde GitHub Releases y cargarlos en caliente.
	// pluginToggleMu serializa TogglePlugin: leer el ajuste, escribirlo y arrancar
	// o detener el plugin deben ocurrir como una sola operación atómica.
	pluginToggleMu sync.Mutex
	// pluginPaths recuerda el binario de los plugins deshabilitados en caliente
	// para poder volver a cargarlos cuando se reactivan sin reiniciar conduitd.
	pluginPaths map[string]string

	installer     PluginInstaller
	loader        PluginLoader
	stopper       PluginStopper
	disabler      PluginStopper
	registry      *pluginmgr.RegistryClient
	manifestStore *pluginmgr.ManifestStore
	tuiVersion    string
	stickersDir   string
}

// PluginInstaller descarga e instala plugins (lo implementa plugininstall.Installer).
type PluginInstaller interface {
	Install(ctx context.Context, spec, version string) (plugininstall.Result, error)
	PrepareUpdate(ctx context.Context, spec, version string) (*plugininstall.PreparedInstall, error)
	Remove(id string) (string, error)
	IsManagedPath(binaryPath string) bool
	Resolve(spec string) (id, repo string, err error)
}

// PluginLoader lanza un plugin recién instalado sin reiniciar el daemon.
type PluginLoader func(ctx context.Context, path string) error

// PluginStopper detiene un plugin en ejecución por id.
type PluginStopper func(id string) error

// SetPluginInstaller inyecta el instalador usado por InstallPlugin.
func (s *Server) SetPluginInstaller(i PluginInstaller) { s.installer = i }

// SetPluginLoader inyecta el callback que carga en caliente un plugin instalado.
func (s *Server) SetPluginLoader(l PluginLoader) { s.loader = l }

// SetPluginStopper inyecta el callback que detiene un plugin en ejecución.
func (s *Server) SetPluginStopper(fn PluginStopper) { s.stopper = fn }

// SetPluginDisabler inyecta el callback que detiene y marca como deshabilitado un plugin en caliente.
func (s *Server) SetPluginDisabler(fn PluginStopper) { s.disabler = fn }

// SetRegistryClient inyecta el cliente del registro remoto de plugins.
func (s *Server) SetRegistryClient(r *pluginmgr.RegistryClient) { s.registry = r }

// SetManifestStore inyecta el almacén local plugins-manifest.json.
func (s *Server) SetManifestStore(m *pluginmgr.ManifestStore) { s.manifestStore = m }

// SetTUIVersion establece la versión detectada de conduit-tui para GetStatus.
func (s *Server) SetTUIVersion(v string) { s.tuiVersion = strings.TrimSpace(v) }

// SetStickersDir establece el directorio persistente donde se guardan los stickers favoritos.
func (s *Server) SetStickersDir(dir string) { s.stickersDir = strings.TrimSpace(dir) }

// NewServer inicializa una nueva instancia del servidor gRPC.
func NewServer(db *storage.DB, bus *eventbus.Bus, graph *identity.Graph, plugins *pluginmgr.Manager) *Server {
	return &Server{
		db:         db,
		bus:        bus,
		graph:      graph,
		plugins:    plugins,
		startTime:  time.Now(),
		downloader: NewDownloader(db, bus, plugins),
	}
}

// SetDownloader reemplaza el motor de descargas, para compartir la misma instancia con la
// autodescarga que corre antes de crear el servidor gRPC.
func (s *Server) SetDownloader(d *Downloader) {
	if d != nil {
		s.downloader = d
	}
}

// SendMessage almacena y enruta un mensaje de salida.
func (s *Server) SendMessage(ctx context.Context, req *conduitv1.SendMessageRequest) (*conduitv1.SendMessageResponse, error) {
	if req.ConversationId == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}

	// Salió del grupo: el historial sigue legible, pero ya no se puede escribir en él.
	if s.db != nil {
		// El bloqueo es fail-closed: si no se puede leer la marca de salida no se envía,
		// porque el estado del hilo es desconocido y el mensaje viajaría igual al proveedor.
		_, left, err := s.db.ConversationLeftAt(ctx, req.ConversationId)
		switch {
		case err == nil && left:
			return nil, status.Error(codes.FailedPrecondition, "saliste de este grupo: no se pueden enviar mensajes")
		case err != nil && !errors.Is(err, sql.ErrNoRows):
			return nil, status.Errorf(codes.Internal, "no se pudo verificar la salida del grupo: %v", err)
		}
	}

	attachments, err := resolveOutgoingAttachments(req.GetAttachments())
	if err != nil {
		return nil, err
	}
	var outgoingLocation *domain.Location
	if loc := req.GetLocation(); loc != nil {
		if loc.GetLatitude() < -90 || loc.GetLatitude() > 90 || loc.GetLongitude() < -180 || loc.GetLongitude() > 180 {
			return nil, status.Error(codes.InvalidArgument, "coordenadas de ubicación inválidas")
		}
		if loc.GetLatitude() == 0 && loc.GetLongitude() == 0 {
			return nil, status.Error(codes.InvalidArgument, "la ubicación necesita coordenadas")
		}
		outgoingLocation = &domain.Location{
			Latitude:  loc.GetLatitude(),
			Longitude: loc.GetLongitude(),
			Title:     strings.TrimSpace(loc.GetTitle()),
			Address:   strings.TrimSpace(loc.GetAddress()),
		}
	}
	var outgoingContact *domain.SharedContact
	if contact := req.GetSharedContact(); contact != nil {
		name := strings.TrimSpace(contact.GetDisplayName())
		phone := strings.TrimSpace(contact.GetPhoneNumber())
		if name == "" && phone == "" {
			return nil, status.Error(codes.InvalidArgument, "el contacto compartido necesita nombre o teléfono")
		}
		outgoingContact = &domain.SharedContact{
			DisplayName: name,
			PhoneNumber: phone,
			Vcard:       contact.GetVcard(),
		}
	}
	if strings.TrimSpace(req.Body) == "" && len(attachments) == 0 && outgoingLocation == nil && outgoingContact == nil {
		return nil, status.Error(codes.InvalidArgument, "el mensaje necesita texto, un adjunto, una ubicación o un contacto")
	}

	contentType := domain.ContentTypeText
	if len(attachments) > 0 {
		contentType = contentTypeForAttachment(attachments[0].mimeType)
	} else if outgoingLocation != nil {
		contentType = domain.ContentType("location")
	} else if outgoingContact != nil {
		contentType = domain.ContentType("contact")
	}

	if req.GetScheduleAtUnix() > 0 {
		if req.GetScheduleAtUnix() <= time.Now().Unix() {
			return nil, status.Error(codes.InvalidArgument, "schedule_at_unix debe estar en el futuro")
		}
		clone := proto.Clone(req).(*conduitv1.SendMessageRequest)
		clone.ScheduleAtUnix = 0
		payload, err := protojson.Marshal(clone)
		if err != nil {
			return nil, status.Errorf(codes.Internal, "no se pudo serializar el mensaje programado: %v", err)
		}
		scheduled := storage.ScheduledMessage{
			ID:             uuid.New().String(),
			ConversationID: req.GetConversationId(),
			Body:           req.GetBody(),
			ScheduleAtUnix: req.GetScheduleAtUnix(),
			Silent:         req.GetSilent(),
			RequestJSON:    string(payload),
			CreatedAt:      time.Now().Unix(),
		}
		if err := s.db.SaveScheduledMessage(ctx, &scheduled); err != nil {
			return nil, status.Errorf(codes.Internal, "no se pudo programar el mensaje: %v", err)
		}
		return &conduitv1.SendMessageResponse{Scheduled: scheduledMessageToProto(scheduled)}, nil
	}

	msgID := uuid.New().String()
	now := time.Now()

	// Asegurar que exista la conversación (si el usuario abrió chat desde la lista de contactos)
	conv, _ := s.db.GetConversationByID(ctx, req.ConversationId)
	if conv == nil {
		// Verificar si el ConversationId corresponde a un Contacto existente
		contact, err := s.db.GetContactByID(ctx, req.ConversationId)
		if err == nil && contact != nil {
			var activeChanID *string
			if len(contact.Channels) > 0 {
				activeChanID = &contact.Channels[0].ID
			}
			_ = s.db.EnsureConversation(ctx, &domain.Conversation{
				ID:              contact.ID,
				ContactID:       &contact.ID,
				IsGroup:         false,
				Title:           contact.DisplayName,
				LastMessageAt:   now,
				ActiveChannelID: activeChanID,
			})
		} else {
			// Conversación directa nueva
			_ = s.db.EnsureConversation(ctx, &domain.Conversation{
				ID:            req.ConversationId,
				Title:         req.ConversationId,
				LastMessageAt: now,
			})
		}
		conv, _ = s.db.GetConversationByID(ctx, req.ConversationId)
	}

	channelID := req.TargetChannelId
	var targetChannel *domain.ContactChannel
	if channelID != "" {
		targetChannel, _ = s.db.GetChannelByID(ctx, channelID)
		if targetChannel == nil {
			return nil, status.Errorf(codes.InvalidArgument, "canal no encontrado: %s", channelID)
		}
		if conv != nil && conv.ContactId != "" && targetChannel.ContactID != "" && targetChannel.ContactID != conv.ContactId {
			return nil, status.Errorf(codes.InvalidArgument, "el canal %s no pertenece al contacto de la conversación", channelID)
		}
	} else {
		// Obtener canal activo de la conversación o canal preferido del contacto
		if conv != nil {
			if conv.ActiveChannelId != "" {
				channelID = conv.ActiveChannelId
				targetChannel, _ = s.db.GetChannelByID(ctx, channelID)
			}
			if targetChannel == nil && conv.ContactId != "" {
				channels, _ := s.db.GetChannelsByContactID(ctx, conv.ContactId)
				for _, ch := range channels {
					if ch.IsPreferred {
						targetChannel = &ch
						channelID = ch.ID
						break
					}
				}
				if targetChannel == nil && len(channels) > 0 {
					targetChannel = &channels[0]
					channelID = targetChannel.ID
				}
			}
		}
	}

	// Si aún no tenemos canal válido pero hay un contacto asociado, asegurar canal de WhatsApp
	if targetChannel == nil {
		channels, _ := s.db.GetChannelsByContactID(ctx, req.ConversationId)
		if len(channels) > 0 {
			targetChannel = &channels[0]
			channelID = targetChannel.ID
		}
	}

	// Fallback si la conversación no tiene channel_id vinculado todavía
	if channelID == "" {
		if targetChannel != nil {
			channelID = targetChannel.ID
		} else {
			// Crear un canal por defecto para evitar violación de FK
			fallbackChan := &domain.ContactChannel{
				ID:          uuid.New().String(),
				Provider:    domain.ProviderWhatsApp,
				RemoteID:    req.ConversationId,
				Handle:      req.ConversationId,
				IsPreferred: true,
			}
			_ = s.db.SaveChannel(ctx, fallbackChan)
			channelID = fallbackChan.ID
			targetChannel = fallbackChan
		}
	}

	bodyText := req.Body
	if strings.TrimSpace(bodyText) == "" && outgoingLocation != nil {
		bodyText = outgoingLocation.Title
		if bodyText == "" {
			bodyText = fmt.Sprintf("Ubicación: %.6f, %.6f", outgoingLocation.Latitude, outgoingLocation.Longitude)
		}
	} else if strings.TrimSpace(bodyText) == "" && outgoingContact != nil {
		bodyText = outgoingContact.DisplayName
		if bodyText == "" {
			bodyText = outgoingContact.PhoneNumber
		}
	}
	domainMsg := &domain.Message{
		ID:              msgID,
		ConversationID:  req.ConversationId,
		ChannelID:       channelID,
		RemoteMessageID: fmt.Sprintf("out-%s", msgID),
		SenderType:      domain.SenderMe,
		Body:            bodyText,
		ContentType:     contentType,
		Status:          domain.StatusPending,
		SentAt:          now,
		Location:        outgoingLocation,
		SharedContact:   outgoingContact,
	}

	replyToRemoteID := ""
	if req.ReplyToMessageId != "" {
		if parentMsg, err := s.db.FindMessageByID(ctx, req.ReplyToMessageId); err == nil && parentMsg != nil {
			domainMsg.ReplyToMessageID = &parentMsg.ID
			domainMsg.ReplyToSender = string(parentMsg.SenderType)
			domainMsg.ReplyToBody = parentMsg.Body
			replyToRemoteID = parentMsg.RemoteMessageID
		} else {
			replyToRemoteID = req.ReplyToMessageId
			if pID, err := s.db.FindMessageIDByRemoteID(ctx, channelID, req.ReplyToMessageId); err == nil && pID != "" {
				domainMsg.ReplyToMessageID = &pID
				if pMsg, err := s.db.FindMessageByID(ctx, pID); err == nil && pMsg != nil {
					domainMsg.ReplyToSender = string(pMsg.SenderType)
					domainMsg.ReplyToBody = pMsg.Body
				}
			}
		}
	}

	// Varios adjuntos en un mismo envío forman un álbum (mismo album_id).
	albumID := ""
	if len(attachments) > 1 {
		albumID = uuid.New().String()
	}
	domainMsg.AlbumID = albumID
	for i := range attachments {
		if attachments[i].albumID == "" {
			attachments[i].albumID = albumID
		}
	}
	// Los adjuntos salientes ya viven en disco: se persisten como cacheados junto al mensaje.
	for _, a := range attachments {
		localPath := a.path
		domainMsg.Attachments = append(domainMsg.Attachments, domain.Attachment{
			ID:              uuid.New().String(),
			MessageID:       msgID,
			FileName:        a.name,
			MimeType:        a.mimeType,
			FileSize:        a.size,
			LocalPath:       &localPath,
			DownloadStatus:  domain.MediaCached,
			Width:           a.width,
			Height:          a.height,
			DurationSeconds: a.durationSeconds,
			Waveform:        a.waveform,
			IsVoice:         a.isVoice,
			IsAnimated:      a.isAnimated,
			ViewOnce:        a.viewOnce,
			HasSpoiler:      a.hasSpoiler,
			AlbumID:         a.albumID,
		})
	}

	// Resolver instancia del plugin antes de persistir para evitar carreras de datos
	// entre el guardado inicial y la goroutine que envía al proveedor.
	var dispatchInst *pluginmgr.Instance
	var dispatchPluginName string
	var missingPluginErr string
	if targetChannel != nil && s.plugins != nil {
		pluginName := string(targetChannel.Provider)
		if inst, ok := s.plugins.GetInstance(pluginName); ok {
			dispatchInst = inst
			dispatchPluginName = pluginName
		} else {
			missingPluginErr = fmt.Sprintf("plugin '%s' is not running", pluginName)
			fmt.Printf("⚠️ No se encontró plugin instanciado para '%s'\n", pluginName)
			domainMsg.Status = domain.StatusFailed
		}
	}

	if err := s.db.SaveMessage(ctx, domainMsg); err != nil {
		return nil, status.Errorf(codes.Internal, "error al guardar mensaje: %v", err)
	}

	// El canal usado para enviar pasa a ser la última cuenta usada en chats 1 a 1.
	if conv != nil && !conv.IsGroup && channelID != "" {
		_ = s.db.SetConversationActiveChannel(ctx, req.ConversationId, channelID)
	}

	// Publicar evento en el bus antes de despachar en paralelo.
	s.bus.Publish(eventbus.EventMessageSent, domainMsg)
	protoResp := domainMsgToProto(domainMsg)

	if missingPluginErr != "" {
		s.bus.Publish(eventbus.EventMessageStatus, &conduitv1.MessageStatusEvent{
			MessageId:      domainMsg.ID,
			ConversationId: domainMsg.ConversationID,
			Status:         string(domain.StatusFailed),
			Error:          missingPluginErr,
		})
	}

	if dispatchInst != nil {
		msgID := domainMsg.ID
		convID := domainMsg.ConversationID
		remoteRecipientID := targetChannel.RemoteID
		accountID := targetChannel.AccountID
		protoAtts := outgoingProtoAttachments(attachments)
		hasAttachments := len(attachments) > 0
		contentTypeStr := string(contentType)
		silent := req.GetSilent()
		var protoLoc *conduitv1.ProtoLocation
		if outgoingLocation != nil {
			protoLoc = &conduitv1.ProtoLocation{
				Latitude: outgoingLocation.Latitude, Longitude: outgoingLocation.Longitude,
				Title: outgoingLocation.Title, Address: outgoingLocation.Address,
			}
		}
		var protoContact *conduitv1.ProtoSharedContact
		if outgoingContact != nil {
			protoContact = &conduitv1.ProtoSharedContact{
				DisplayName: outgoingContact.DisplayName, PhoneNumber: outgoingContact.PhoneNumber,
				Vcard: outgoingContact.Vcard,
			}
		}
		go func() {
			// Subir media puede tardar mucho más que enviar texto.
			timeout := 10 * time.Second
			if hasAttachments {
				timeout = 2 * time.Minute
			}
			outCtx, cancel := context.WithTimeout(context.Background(), timeout)
			defer cancel()
			resp, err := dispatchInst.RPC.SendOutgoingMessage(outCtx, &conduitv1.OutgoingMessageRequest{
				RemoteRecipientId: remoteRecipientID,
				Body:              bodyText,
				ReplyToRemoteId:   replyToRemoteID,
				Attachments:       protoAtts,
				ContentType:       contentTypeStr,
				AccountId:         accountID,
				Location:          protoLoc,
				SharedContact:     protoContact,
				Silent:            silent,
			})
			if err != nil {
				fmt.Printf("⚠️ Error enviando mensaje a plugin %s: %v\n", dispatchPluginName, err)
				_ = s.db.UpdateOutgoingMessageStatusByID(context.Background(), msgID, domain.StatusFailed, "")
				s.bus.Publish(eventbus.EventMessageStatus, &conduitv1.MessageStatusEvent{
					MessageId:      msgID,
					ConversationId: convID,
					Status:         string(domain.StatusFailed),
					Error:          err.Error(),
				})
			} else if !resp.Success {
				fmt.Printf("⚠️ Plugin %s rechazó el envío de mensaje: %s\n", dispatchPluginName, resp.ErrorMessage)
				_ = s.db.UpdateOutgoingMessageStatusByID(context.Background(), msgID, domain.StatusFailed, "")
				s.bus.Publish(eventbus.EventMessageStatus, &conduitv1.MessageStatusEvent{
					MessageId:      msgID,
					ConversationId: convID,
					Status:         string(domain.StatusFailed),
					Error:          resp.ErrorMessage,
				})
			} else {
				_ = s.db.UpdateOutgoingMessageStatusByID(context.Background(), msgID, domain.StatusSent, resp.RemoteMessageId)
				s.bus.Publish(eventbus.EventMessageStatus, &conduitv1.MessageStatusEvent{
					MessageId:       msgID,
					ConversationId:  convID,
					Status:          string(domain.StatusSent),
					RemoteMessageId: resp.RemoteMessageId,
				})
			}
		}()
	}

	return &conduitv1.SendMessageResponse{
		Message: protoResp,
	}, nil
}

func domainMsgToProto(msg *domain.Message) *conduitv1.ProtoMessage {
	if msg == nil {
		return nil
	}
	var protoAtts []*conduitv1.ProtoAttachment
	for _, a := range msg.Attachments {
		protoAtts = append(protoAtts, storage.ProtoAttachmentFromDomain(a))
	}
	replyToID := ""
	if msg.ReplyToMessageID != nil {
		replyToID = *msg.ReplyToMessageID
	}
	var protoReactions []*conduitv1.ProtoReaction
	for _, r := range msg.Reactions {
		protoReactions = append(protoReactions, &conduitv1.ProtoReaction{
			Emoji:      r.Emoji,
			Count:      int32(r.Count),
			Senders:    r.Senders,
			IncludesMe: r.IncludesMe,
		})
	}
	var protoPoll *conduitv1.ProtoPoll
	if msg.Poll != nil {
		protoPoll = storage.PollDomainToProto(msg.Poll)
	}
	var protoButtonRows []*conduitv1.ProtoButtonRow
	if len(msg.ButtonRows) > 0 {
		protoButtonRows = storage.ButtonRowsDomainToProto(msg.ButtonRows)
	}
	var protoLoc *conduitv1.ProtoLocation
	if msg.Location != nil {
		protoLoc = &conduitv1.ProtoLocation{
			Latitude:  msg.Location.Latitude,
			Longitude: msg.Location.Longitude,
			Title:     msg.Location.Title,
			Address:   msg.Location.Address,
		}
	}
	var protoContact *conduitv1.ProtoSharedContact
	if msg.SharedContact != nil {
		protoContact = &conduitv1.ProtoSharedContact{
			DisplayName: msg.SharedContact.DisplayName,
			PhoneNumber: msg.SharedContact.PhoneNumber,
			Vcard:       msg.SharedContact.Vcard,
		}
	}
	var protoEvent *conduitv1.ProtoEvent
	if msg.Event != nil {
		protoEvent = &conduitv1.ProtoEvent{
			Id:           msg.Event.ID,
			Name:         msg.Event.Name,
			Description:  msg.Event.Description,
			StartAtUnix:  msg.Event.StartAtUnix,
			EndAtUnix:    msg.Event.EndAtUnix,
			LocationName: msg.Event.LocationName,
			Latitude:     msg.Event.Latitude,
			Longitude:    msg.Event.Longitude,
			JoinLink:     msg.Event.JoinLink,
			IsCanceled:   msg.Event.IsCanceled,
			RsvpResponse: msg.Event.RsvpResponse,
		}
	}
	var editedAtUnix int64
	if msg.EditedAt != nil {
		editedAtUnix = msg.EditedAt.Unix()
	}
	var expiresAtUnix int64
	if msg.ExpiresAt != nil {
		expiresAtUnix = msg.ExpiresAt.Unix()
	}
	return &conduitv1.ProtoMessage{
		Id:               msg.ID,
		ConversationId:   msg.ConversationID,
		ChannelId:        msg.ChannelID,
		RemoteMessageId:  msg.RemoteMessageID,
		SenderType:       string(msg.SenderType),
		Body:             msg.Body,
		ContentType:      string(msg.ContentType),
		Status:           string(msg.Status),
		SentAtUnix:       msg.SentAt.Unix(),
		Attachments:      protoAtts,
		ReplyToMessageId: replyToID,
		ReplyToSender:    msg.ReplyToSender,
		ReplyToBody:      msg.ReplyToBody,
		Reactions:        protoReactions,
		Poll:             protoPoll,
		ButtonRows:       protoButtonRows,
		IsEdited:         msg.IsEdited,
		EditedAtUnix:     editedAtUnix,
		IsPinned:         msg.IsPinned,
		Location:         protoLoc,
		SharedContact:    protoContact,
		IsForwarded:      msg.IsForwarded,
		ForwardedFrom:    msg.ForwardedFrom,
		TextEntities:     storage.TextEntitiesToProto(msg.TextEntities),
		AlbumId:          msg.AlbumID,
		ViewOnce:         msg.ViewOnce,
		HasSpoiler:       msg.HasSpoiler,
		ExpiresAtUnix:    expiresAtUnix,
		CallEventSummary: msg.CallEventSummary,
		CallEventState:   msg.CallEventState,
		Event:            protoEvent,
	}
}

// StreamEvents emite un flujo reactivo de eventos hacia los clientes conectados.
func (s *Server) StreamEvents(req *conduitv1.StreamEventsRequest, stream conduitv1.ConduitService_StreamEventsServer) error {
	subReceived := s.bus.Subscribe(eventbus.EventMessageReceived)
	subSent := s.bus.Subscribe(eventbus.EventMessageSent)
	subUpdated := s.bus.Subscribe(eventbus.EventMessageUpdated)
	subDeleted := s.bus.Subscribe(eventbus.EventMessageDeleted)
	subRead := s.bus.Subscribe(eventbus.EventConversationRead)
	subSync := s.bus.Subscribe(eventbus.EventSyncProgress)
	subContact := s.bus.Subscribe(eventbus.EventContactUpdated)
	subStatus := s.bus.Subscribe(eventbus.EventMessageStatus)
	subChannel := s.bus.Subscribe(eventbus.EventChannelConnected)
	subConvDeleted := s.bus.Subscribe(eventbus.EventConversationDeleted)
	subTyping := s.bus.Subscribe(eventbus.EventTyping)
	subPresence := s.bus.Subscribe(eventbus.EventPresence)
	subGroupUpdated := s.bus.Subscribe(eventbus.EventGroupUpdated)
	subAuthStep := s.bus.Subscribe(eventbus.EventAuthStepRequired)
	defer s.bus.Unsubscribe(eventbus.EventMessageReceived, subReceived)
	defer s.bus.Unsubscribe(eventbus.EventMessageSent, subSent)
	defer s.bus.Unsubscribe(eventbus.EventMessageUpdated, subUpdated)
	defer s.bus.Unsubscribe(eventbus.EventMessageDeleted, subDeleted)
	defer s.bus.Unsubscribe(eventbus.EventConversationRead, subRead)
	defer s.bus.Unsubscribe(eventbus.EventSyncProgress, subSync)
	defer s.bus.Unsubscribe(eventbus.EventContactUpdated, subContact)
	defer s.bus.Unsubscribe(eventbus.EventMessageStatus, subStatus)
	defer s.bus.Unsubscribe(eventbus.EventChannelConnected, subChannel)
	defer s.bus.Unsubscribe(eventbus.EventConversationDeleted, subConvDeleted)
	defer s.bus.Unsubscribe(eventbus.EventTyping, subTyping)
	defer s.bus.Unsubscribe(eventbus.EventPresence, subPresence)
	defer s.bus.Unsubscribe(eventbus.EventGroupUpdated, subGroupUpdated)
	defer s.bus.Unsubscribe(eventbus.EventAuthStepRequired, subAuthStep)

	for {
		select {
		case ev := <-subTyping:
			if te, ok := ev.Payload.(*conduitv1.TypingEvent); ok {
				if err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload:       &conduitv1.EventEnvelope_Typing{Typing: te},
				}); err != nil {
					return err
				}
			}
		case ev := <-subPresence:
			if pe, ok := ev.Payload.(*conduitv1.PresenceEvent); ok {
				if err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload:       &conduitv1.EventEnvelope_Presence{Presence: pe},
				}); err != nil {
					return err
				}
			}
		case ev := <-subGroupUpdated:
			if ge, ok := ev.Payload.(*conduitv1.GroupUpdatedEvent); ok {
				if err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload:       &conduitv1.EventEnvelope_GroupUpdated{GroupUpdated: ge},
				}); err != nil {
					return err
				}
			}
		case ev := <-subAuthStep:
			if ae, ok := ev.Payload.(*conduitv1.AuthStepRequiredEvent); ok {
				if err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload:       &conduitv1.EventEnvelope_AuthStepRequired{AuthStepRequired: ae},
				}); err != nil {
					return err
				}
			}
		case <-stream.Context().Done():
			return nil
		case ev := <-subReceived:
			if msg, ok := ev.Payload.(*domain.Message); ok {
				err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload: &conduitv1.EventEnvelope_MessageReceived{
						MessageReceived: domainMsgToProto(msg),
					},
				})
				if err != nil {
					return err
				}
			}
		case ev := <-subSent:
			if msg, ok := ev.Payload.(*domain.Message); ok {
				err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload: &conduitv1.EventEnvelope_MessageSent{
						MessageSent: domainMsgToProto(msg),
					},
				})
				if err != nil {
					return err
				}
			}
		case ev := <-subUpdated:
			if msg, ok := ev.Payload.(*domain.Message); ok {
				err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload: &conduitv1.EventEnvelope_MessageUpdated{
						MessageUpdated: domainMsgToProto(msg),
					},
				})
				if err != nil {
					return err
				}
			}
		case ev := <-subDeleted:
			if msgID, ok := ev.Payload.(string); ok {
				err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload: &conduitv1.EventEnvelope_MessageDeleted{
						MessageDeleted: msgID,
					},
				})
				if err != nil {
					return err
				}
			}
		case ev := <-subRead:
			if readEv, ok := ev.Payload.(*conduitv1.ConversationReadEvent); ok {
				err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload: &conduitv1.EventEnvelope_ConversationRead{
						ConversationRead: readEv,
					},
				})
				if err != nil {
					return err
				}
			}
		case ev := <-subSync:
			if syncPayload, ok := ev.Payload.(string); ok {
				err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload: &conduitv1.EventEnvelope_ChannelStatusUpdate{
						ChannelStatusUpdate: syncPayload,
					},
				})
				if err != nil {
					return err
				}
			}
		case ev := <-subStatus:
			var statusEv *conduitv1.MessageStatusEvent
			switch p := ev.Payload.(type) {
			case *conduitv1.MessageStatusEvent:
				statusEv = p
			case *domain.Message:
				statusEv = &conduitv1.MessageStatusEvent{
					MessageId:       p.ID,
					ConversationId:  p.ConversationID,
					Status:          string(p.Status),
					RemoteMessageId: p.RemoteMessageID,
				}
			}
			if statusEv != nil {
				err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload: &conduitv1.EventEnvelope_MessageStatusUpdated{
						MessageStatusUpdated: statusEv,
					},
				})
				if err != nil {
					return err
				}
			}
		case ev := <-subChannel:
			if msg, ok := ev.Payload.(string); ok {
				err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload: &conduitv1.EventEnvelope_ChannelStatusUpdate{
						ChannelStatusUpdate: msg,
					},
				})
				if err != nil {
					return err
				}
			}
		case ev := <-subConvDeleted:
			// Se transporta por el campo genérico channel_status_update (sin cambiar el proto):
			// Type = "conversation.deleted" y el payload es el JSON de eventbus.ConversationDeleted.
			if deleted, ok := ev.Payload.(eventbus.ConversationDeleted); ok {
				raw, err := json.Marshal(deleted)
				if err != nil {
					continue
				}
				err = stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload: &conduitv1.EventEnvelope_ChannelStatusUpdate{
						ChannelStatusUpdate: string(raw),
					},
				})
				if err != nil {
					return err
				}
			}
		case ev := <-subContact:
			if contact, ok := ev.Payload.(*domain.Contact); ok && contact != nil {
				err := stream.Send(&conduitv1.EventEnvelope{
					Type:          string(ev.Type),
					TimestampUnix: ev.Timestamp.Unix(),
					Payload: &conduitv1.EventEnvelope_ContactUpdated{
						ContactUpdated: &conduitv1.ContactUpdatedEvent{
							Contact: protoContactFromDomain(contact),
						},
					},
				})
				if err != nil {
					return err
				}
			}
		}
	}
}

// ListConversations retorna conversaciones reales guardadas en SQLite.
func (s *Server) ListConversations(ctx context.Context, req *conduitv1.ListConversationsRequest) (*conduitv1.ListConversationsResponse, error) {
	convs, err := s.db.ListConversations(ctx, int(req.Limit), int(req.Offset))
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error listando conversaciones: %v", err)
	}
	return &conduitv1.ListConversationsResponse{Conversations: convs}, nil
}

// GetMessages retorna el historial real de mensajes de una conversación.
func (s *Server) GetMessages(ctx context.Context, req *conduitv1.GetMessagesRequest) (*conduitv1.GetMessagesResponse, error) {
	msgs, err := s.db.GetMessagesByConversation(ctx, req.ConversationId, int(req.Limit), req.BeforeMessageId)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error obteniendo mensajes: %v", err)
	}

	// La entrega del historial es asíncrona: el plugin emite los mensajes como
	// eventos y la GUI reintenta la lectura.
	//
	// - Con cursor y página incompleta: se pide la página anterior al proveedor.
	// - Sin cursor y sin mensajes locales: es la primera carga de ese chat, así
	//   que se pide la última página directamente.
	if req.BeforeMessageId != "" && len(msgs) < int(req.Limit) {
		go s.requestHistory(req.ConversationId, req.BeforeMessageId)
	} else if req.BeforeMessageId == "" && len(msgs) == 0 {
		go s.requestHistory(req.ConversationId, "")
	}

	return &conduitv1.GetMessagesResponse{Messages: msgs}, nil
}

// GetPinnedMessages retorna los mensajes fijados de una conversación.
func (s *Server) GetPinnedMessages(ctx context.Context, req *conduitv1.GetPinnedMessagesRequest) (*conduitv1.GetPinnedMessagesResponse, error) {
	if strings.TrimSpace(req.ConversationId) == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}
	msgs, err := s.db.GetPinnedMessagesByConversation(ctx, req.ConversationId)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error obteniendo mensajes fijados: %v", err)
	}
	return &conduitv1.GetPinnedMessagesResponse{Messages: msgs}, nil
}

// SearchMessages realiza búsqueda de texto completo con FTS5.
func (s *Server) SearchMessages(ctx context.Context, req *conduitv1.SearchMessagesRequest) (*conduitv1.SearchMessagesResponse, error) {
	limit := int(req.Limit)
	if limit <= 0 {
		limit = 20
	}

	results, err := s.db.SearchMessagesFiltered(ctx, req.Query, limit, storage.SearchMessageFilters{
		ConversationID: strings.TrimSpace(req.GetConversationId()),
		Provider:       strings.TrimSpace(req.GetProvider()),
		Sender:         strings.TrimSpace(req.GetSender()),
		SinceUnix:      req.GetSinceUnix(),
		UntilUnix:      req.GetUntilUnix(),
		HasMedia:       req.GetHasMedia(),
	})
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error buscando mensajes: %v", err)
	}

	var protoMsgs []*conduitv1.ProtoMessage
	for _, m := range results {
		protoMsgs = append(protoMsgs, &conduitv1.ProtoMessage{
			Id:              m.ID,
			ConversationId:  m.ConversationID,
			ChannelId:       m.ChannelID,
			RemoteMessageId: m.RemoteMessageID,
			SenderType:      string(m.SenderType),
			Body:            m.Body,
			ContentType:     string(m.ContentType),
			Status:          string(m.Status),
			SentAtUnix:      m.SentAt.Unix(),
		})
	}

	return &conduitv1.SearchMessagesResponse{Messages: protoMsgs}, nil
}

// ListContacts devuelve todos los contactos unificados.
func (s *Server) ListContacts(ctx context.Context, req *conduitv1.ListContactsRequest) (*conduitv1.ListContactsResponse, error) {
	contacts, err := s.db.ListContacts(ctx)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error listando contactos: %v", err)
	}

	protoContacts := make([]*conduitv1.ProtoContact, 0, len(contacts))
	for i := range contacts {
		protoContacts = append(protoContacts, protoContactFromDomain(&contacts[i]))
	}

	return &conduitv1.ListContactsResponse{Contacts: protoContacts}, nil
}

// protoChannelsFromDomain convierte los canales de un contacto al contrato gRPC.
func protoChannelsFromDomain(channels []domain.ContactChannel) []*conduitv1.ProtoChannel {
	protoChannels := make([]*conduitv1.ProtoChannel, 0, len(channels))
	for _, ch := range channels {
		protoChannels = append(protoChannels, &conduitv1.ProtoChannel{
			Id:              ch.ID,
			ContactId:       ch.ContactID,
			Provider:        conduitv1.Provider(conduitv1.Provider_value["PROVIDER_"+strings.ToUpper(string(ch.Provider))]),
			RemoteId:        ch.RemoteID,
			Handle:          ch.Handle,
			IsPreferred:     ch.IsPreferred,
			ServerId:        ch.ServerID,
			ParentChannelId: ch.ParentChannelID,
			ChannelType:     ch.ChannelType,
			AccountId:       ch.AccountID,
		})
	}
	return protoChannels
}

// protoContactFromDomain convierte un contacto unificado (con identidad canónica) al contrato gRPC.
func protoContactFromDomain(c *domain.Contact) *conduitv1.ProtoContact {
	return &conduitv1.ProtoContact{
		Id:          c.ID,
		DisplayName: c.DisplayName,
		AvatarUrl:   c.AvatarURL,
		Email:       c.Email,
		Phone:       c.Phone,
		Channels:    protoChannelsFromDomain(c.Channels),
	}
}

// MergeContacts une dos contactos en uno solo migrando sus canales.
func (s *Server) MergeContacts(ctx context.Context, req *conduitv1.MergeContactsRequest) (*conduitv1.MergeContactsResponse, error) {
	if req.PrimaryContactId == "" || req.SecondaryContactId == "" {
		return nil, status.Error(codes.InvalidArgument, "ambos IDs de contacto son obligatorios")
	}

	merged, err := s.graph.MergeContacts(ctx, req.PrimaryContactId, req.SecondaryContactId)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error fusionando contactos: %v", err)
	}

	return &conduitv1.MergeContactsResponse{
		MergedContact: protoContactFromDomain(merged),
	}, nil
}

// RenameContact actualiza manualmente el nombre visible de un contacto y lo protege contra sobrescrituras de resync.
func (s *Server) RenameContact(ctx context.Context, req *conduitv1.RenameContactRequest) (*conduitv1.RenameContactResponse, error) {
	if strings.TrimSpace(req.ContactId) == "" {
		return nil, status.Error(codes.InvalidArgument, "contact_id is required")
	}
	trimmed := strings.TrimSpace(req.DisplayName)
	if trimmed == "" {
		return nil, status.Error(codes.InvalidArgument, "display_name is required")
	}
	contact, err := s.db.RenameContact(ctx, req.ContactId, trimmed)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error renaming contact: %v", err)
	}
	return &conduitv1.RenameContactResponse{
		Contact: &conduitv1.ProtoContact{
			Id:          contact.ID,
			DisplayName: contact.DisplayName,
			AvatarUrl:   contact.AvatarURL,
			Email:       contact.Email,
			Phone:       contact.Phone,
			NameLocked:  contact.NameLocked,
		},
	}, nil
}

// SetContactIdentity asigna email y teléfono canónicos a un contacto.
func (s *Server) SetContactIdentity(ctx context.Context, req *conduitv1.SetContactIdentityRequest) (*conduitv1.SetContactIdentityResponse, error) {
	if req.ContactId == "" {
		return nil, status.Error(codes.InvalidArgument, "contact_id es obligatorio")
	}

	contact, err := s.graph.SetContactIdentity(ctx, req.ContactId, req.Email, req.Phone)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "error asignando identidad: %v", err)
	}

	return &conduitv1.SetContactIdentityResponse{
		Contact: protoContactFromDomain(contact),
	}, nil
}

// FindContactsByIdentity busca contactos por email, teléfono o identificador de canal.
func (s *Server) FindContactsByIdentity(ctx context.Context, req *conduitv1.FindContactsByIdentityRequest) (*conduitv1.FindContactsByIdentityResponse, error) {
	if strings.TrimSpace(req.Query) == "" {
		return nil, status.Error(codes.InvalidArgument, "query es obligatorio")
	}

	contacts, err := s.graph.FindContactsByIdentity(ctx, req.Query)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error buscando contactos por identidad: %v", err)
	}

	protoContacts := make([]*conduitv1.ProtoContact, 0, len(contacts))
	for i := range contacts {
		protoContacts = append(protoContacts, protoContactFromDomain(&contacts[i]))
	}

	return &conduitv1.FindContactsByIdentityResponse{Contacts: protoContacts}, nil
}

// SplitChannel desacopla un canal hacia un nuevo contacto individual.
func (s *Server) SplitChannel(ctx context.Context, req *conduitv1.SplitChannelRequest) (*conduitv1.SplitChannelResponse, error) {
	if req.ChannelId == "" || req.NewContactName == "" {
		return nil, status.Error(codes.InvalidArgument, "channel_id y new_contact_name son obligatorios")
	}

	newContact, err := s.graph.SplitChannel(ctx, req.ChannelId, req.NewContactName)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error desacoplando canal: %v", err)
	}

	return &conduitv1.SplitChannelResponse{
		NewContact: protoContactFromDomain(newContact),
	}, nil
}

// isNonPersonRemoteID reports whether a remote identifier represents a group, broadcast, newsletter, or forum topic.
func isNonPersonRemoteID(remoteID string) bool {
	return strings.Contains(remoteID, "@g.us") ||
		strings.Contains(remoteID, "@broadcast") ||
		strings.Contains(remoteID, "@newsletter") ||
		strings.Contains(remoteID, "_topic_")
}

// SyncContacts pulls 1:1 contacts from connected plugins and unifies them via the identity graph.
func (s *Server) SyncContacts(ctx context.Context, req *conduitv1.SyncContactsRequest) (*conduitv1.SyncContactsResponse, error) {
	return SyncContactsForProvider(ctx, s.db, s.plugins, s.graph, s.bus, req.GetProvider(), req.GetAccountId())
}

func resolveAccountProvider(accounts []*conduitv1.ProtoAccount, accountID string) string {
	for _, acc := range accounts {
		if acc.GetId() == accountID {
			return providerName(domain.Provider(acc.GetProvider().String()))
		}
	}
	return ""
}

func resolveCanonicalSyncAccountID(accounts []*conduitv1.ProtoAccount, provider, requestedAccountID string) string {
	normProv := strings.ToLower(provider)
	if requestedAccountID != "" {
		for _, acc := range accounts {
			if providerName(domain.Provider(acc.GetProvider().String())) == normProv && acc.GetId() == requestedAccountID {
				return acc.GetId()
			}
		}
		return requestedAccountID
	}

	var fallback string
	for _, acc := range accounts {
		if providerName(domain.Provider(acc.GetProvider().String())) != normProv {
			continue
		}
		if acc.GetStatus() == "connected" {
			return acc.GetId()
		}
		if fallback == "" {
			fallback = acc.GetId()
		}
	}
	return fallback
}

// SyncContactsForProvider pulls 1:1 contacts from the target provider (or all providers when empty)
// and resolves them via the identity graph using canonical account IDs from storage.
func SyncContactsForProvider(ctx context.Context, db *storage.DB, plugins *pluginmgr.Manager, graph *identity.Graph, bus *eventbus.Bus, provider, requestedAccountID string) (*conduitv1.SyncContactsResponse, error) {
	if plugins == nil || graph == nil {
		return &conduitv1.SyncContactsResponse{}, nil
	}

	var accounts []*conduitv1.ProtoAccount
	if db != nil {
		accounts, _ = db.ListAccounts(ctx)
	}

	targetProvider := strings.ToLower(strings.TrimSpace(provider))
	if targetProvider == "" && requestedAccountID != "" {
		if owner := resolveAccountProvider(accounts, requestedAccountID); owner != "" {
			targetProvider = owner
		} else if len(accounts) > 0 {
			return &conduitv1.SyncContactsResponse{}, nil
		}
	}

	var instances []*pluginmgr.Instance
	if targetProvider != "" {
		if inst, ok := plugins.GetInstance(targetProvider); ok {
			instances = append(instances, inst)
		}
	} else {
		instances = plugins.ListInstances()
	}

	var syncedCount int32
	unifiedContacts := make(map[string]struct{})

	for _, inst := range instances {
		if inst.RPC == nil {
			continue
		}
		canonicalAccountID := resolveCanonicalSyncAccountID(accounts, inst.Name, requestedAccountID)
		resp, err := inst.RPC.SyncContacts(ctx, &conduitv1.SyncContactsRequest{
			Provider:  inst.Name,
			AccountId: canonicalAccountID,
		})
		if err != nil {
			if status.Code(err) == codes.Unimplemented {
				log.Printf("⚠️ plugin %s does not implement SyncContacts; skipping", inst.Name)
				continue
			}
			log.Printf("⚠️ SyncContacts failed for plugin %s: %v", inst.Name, err)
			continue
		}
		if resp.GetError() != "" {
			log.Printf("⚠️ plugin %s SyncContacts reported error: %s", inst.Name, resp.GetError())
		}

		for _, pc := range resp.GetContacts() {
			remoteID := strings.TrimSpace(pc.GetRemoteId())
			if remoteID == "" || isNonPersonRemoteID(remoteID) {
				continue
			}

			accountID := canonicalAccountID
			if accountID == "" {
				accountID = pc.GetAccountId()
			}
			displayName := pc.GetDisplayName()
			if displayName == "" {
				displayName = pc.GetHandle()
			}
			if displayName == "" {
				displayName = remoteID
			}

			contact, _, err := graph.ResolveOrLinkChannel(
				ctx,
				domain.Provider(inst.Name),
				accountID,
				remoteID,
				pc.GetHandle(),
				displayName,
				pc.GetAvatarUrl(),
				identity.Hints{
					Phone: pc.GetPhone(),
					Email: pc.GetEmail(),
				},
			)
			if err != nil {
				log.Printf("⚠️ failed to link synced contact %q (%s): %v", displayName, inst.Name, err)
				continue
			}

			syncedCount++
			if contact != nil {
				unifiedContacts[contact.ID] = struct{}{}
				if bus != nil {
					bus.Publish(eventbus.EventContactUpdated, contact)
				}
			}
		}
	}

	return &conduitv1.SyncContactsResponse{
		SyncedCount:  syncedCount,
		UnifiedCount: int32(len(unifiedContacts)),
	}, nil
}

// StartChat creates or activates a 1:1 conversation for a contact using the selected channel.
func (s *Server) StartChat(ctx context.Context, req *conduitv1.StartChatRequest) (*conduitv1.StartChatResponse, error) {
	if req.GetContactId() == "" || req.GetChannelId() == "" {
		return nil, status.Error(codes.InvalidArgument, "contact_id and channel_id are required")
	}

	channel, err := s.db.GetChannelByID(ctx, req.GetChannelId())
	if err != nil || channel == nil {
		return nil, status.Error(codes.InvalidArgument, "channel not found")
	}
	if channel.ContactID != req.GetContactId() {
		return nil, status.Error(codes.InvalidArgument, "channel does not belong to contact")
	}

	contact, err := s.db.GetContactByID(ctx, req.GetContactId())
	if err != nil || contact == nil {
		return nil, status.Error(codes.NotFound, "contact not found")
	}

	chanID := channel.ID
	contactID := contact.ID
	if err := s.db.EnsureConversation(ctx, &domain.Conversation{
		ID:              contact.ID,
		ContactID:       &contactID,
		IsGroup:         false,
		Title:           contact.DisplayName,
		ActiveChannelID: &chanID,
		ChannelType:     channel.ChannelType,
		AvatarURL:       contact.AvatarURL,
	}); err != nil {
		return nil, status.Errorf(codes.Internal, "error ensuring conversation: %v", err)
	}
	if err := s.db.SetConversationActiveChannel(ctx, contact.ID, channel.ID); err != nil {
		return nil, status.Errorf(codes.Internal, "error setting active channel: %v", err)
	}

	conv, err := s.db.GetConversationByID(ctx, contact.ID)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error loading conversation: %v", err)
	}
	if conv.Provider == "" {
		conv.Provider = string(channel.Provider)
	}

	return &conduitv1.StartChatResponse{Conversation: conv}, nil
}

// ListAccounts lista todas las cuentas configuradas.
func (s *Server) ListAccounts(ctx context.Context, req *conduitv1.ListAccountsRequest) (*conduitv1.ListAccountsResponse, error) {
	accounts, err := s.db.ListAccounts(ctx)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error listando cuentas: %v", err)
	}
	return &conduitv1.ListAccountsResponse{Accounts: accounts}, nil
}

// AddAccount agrega una nueva cuenta de cualquier plataforma.
func (s *Server) AddAccount(ctx context.Context, req *conduitv1.AddAccountRequest) (*conduitv1.AddAccountResponse, error) {
	creds := req.GetCredentials()
	conduitv1.NormalizeCredentials(creds)
	acc := &conduitv1.ProtoAccount{
		Id:          uuid.New().String(),
		Provider:    req.Provider,
		Label:       req.Label,
		Identifier:  req.Identifier,
		Status:      "disconnected",
		Credentials: creds,
	}
	if err := s.db.SaveAccount(ctx, acc); err != nil {
		return nil, status.Errorf(codes.Internal, "error guardando cuenta: %v", err)
	}
	return &conduitv1.AddAccountResponse{Account: acc}, nil
}

// RemoveAccount elimina una cuenta registrada.
func (s *Server) RemoveAccount(ctx context.Context, req *conduitv1.RemoveAccountRequest) (*conduitv1.RemoveAccountResponse, error) {
	if err := s.db.DeleteAccount(ctx, req.AccountId); err != nil {
		return nil, status.Errorf(codes.Internal, "error eliminando cuenta: %v", err)
	}
	return &conduitv1.RemoveAccountResponse{Success: true}, nil
}

// normalizeGRPCError extrae el mensaje legible de un error gRPC para mostrarlo en la UI.
func normalizeGRPCError(err error) string {
	if st, ok := status.FromError(err); ok {
		return st.Message()
	}
	return err.Error()
}

// applyConnectOutcome traduce la respuesta del plugin al estado persistible de la cuenta.
// Un resultado simulado queda como 'demo' y nunca como conexión real.
func applyConnectOutcome(acc *conduitv1.ProtoAccount, resp *conduitv1.ConnectResponse, err error) {
	switch {
	case err != nil:
		// El plugin nombra en el error las credenciales que faltan.
		acc.Status = "error"
		acc.StatusMessage = normalizeGRPCError(err)
		acc.QrCode = ""
	case !resp.GetSuccess():
		acc.Status = "error"
		acc.StatusMessage = resp.GetMessage()
	case resp.GetSimulated():
		acc.Status = "demo"
		acc.StatusMessage = resp.GetMessage()
	case resp.GetPairing():
		acc.Status = "pairing"
		acc.StatusMessage = ""
	case strings.Contains(strings.ToLower(resp.GetMessage()), "qr"):
		acc.Status = "pairing"
		acc.StatusMessage = ""
	default:
		acc.Status = "connected"
		acc.StatusMessage = ""
	}
}

// ConnectAccount conecta una cuenta específica llamando al plugin correspondiente si está disponible.
func (s *Server) ConnectAccount(ctx context.Context, req *conduitv1.ConnectAccountRequest) (*conduitv1.ConnectAccountResponse, error) {
	acc, err := s.db.GetAccountByID(ctx, req.AccountId)
	if err != nil {
		return nil, status.Errorf(codes.NotFound, "cuenta no encontrada: %v", err)
	}

	if s.plugins != nil {
		provStr := acc.Provider.String()
		if len(provStr) > 9 && provStr[:9] == "PROVIDER_" {
			provStr = strings.ToLower(provStr[9:])
		}
		if inst, ok := s.plugins.GetInstance(provStr); ok {
			connCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			defer cancel()
			resp, err := inst.RPC.Connect(connCtx, &conduitv1.ConnectRequest{
				AccountIdentifier: acc.Identifier,
				Credentials:       acc.Credentials,
			})
			applyConnectOutcome(acc, resp, err)
			_ = s.db.SaveAccount(ctx, acc)
		}
	}

	// Refrescar cuenta desde la base de datos para obtener el qr_code si fue emitido
	if refreshed, err := s.db.GetAccountByID(ctx, req.AccountId); err == nil && refreshed != nil {
		acc = refreshed
	}

	return &conduitv1.ConnectAccountResponse{
		Account: acc,
	}, nil
}

// DisconnectAccount desconecta una cuenta.
func (s *Server) DisconnectAccount(ctx context.Context, req *conduitv1.DisconnectAccountRequest) (*conduitv1.DisconnectAccountResponse, error) {
	acc, err := s.db.GetAccountByID(ctx, req.AccountId)
	if err == nil && acc != nil {
		acc.Status = "disconnected"
		acc.QrCode = ""
		acc.StatusMessage = ""
		_ = s.db.SaveAccount(ctx, acc)

		if s.plugins != nil {
			provStr := acc.Provider.String()
			if len(provStr) > 9 && provStr[:9] == "PROVIDER_" {
				provStr = strings.ToLower(provStr[9:])
			}
			if inst, ok := s.plugins.GetInstance(provStr); ok {
				_, _ = inst.RPC.Disconnect(ctx, &conduitv1.DisconnectRequest{})
			}
		}
	}
	return &conduitv1.DisconnectAccountResponse{Success: true}, nil
}

// TogglePlugin activa o desactiva un plugin de forma persistente.
func (s *Server) TogglePlugin(ctx context.Context, req *conduitv1.TogglePluginRequest) (*conduitv1.TogglePluginResponse, error) {
	pluginID := strings.TrimSpace(req.PluginId)
	if pluginID == "" {
		return nil, status.Error(codes.InvalidArgument, "plugin_id es obligatorio")
	}
	s.pluginToggleMu.Lock()
	defer s.pluginToggleMu.Unlock()

	key := fmt.Sprintf("plugin_%s_enabled", pluginID)
	previous := s.db.GetSetting(ctx, key, "true")
	if previous == "" {
		previous = "true"
	}
	val := "false"
	if req.Enable {
		val = "true"
	}
	if err := s.db.SetSetting(ctx, key, val); err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudo guardar el estado del plugin: %v", err)
	}
	// Hot toggle: activar arranca el plugin ahora y desactivar lo detiene, sin reiniciar conduitd.
	// Si la acción en caliente falla, el ajuste vuelve a su valor anterior para no
	// dejar la base diciendo una cosa y el proceso otra.
	var actionErr error
	if req.Enable {
		if _, running := s.runningPlugin(pluginID); !running {
			if path := s.hotEnablePath(pluginID); path != "" && s.loader != nil {
				if err := s.loader(ctx, path); err != nil {
					actionErr = status.Errorf(codes.Internal, "no se pudo iniciar el plugin %s: %v", pluginID, err)
				} else {
					var prov conduitv1.Provider
					if d, ok := s.findDiscovered(pluginID); ok && d.Manifest != nil {
						prov = d.Manifest.GetProvider()
					}
					if accs, err := s.db.ListAccounts(ctx); err == nil {
						var ids []string
						for _, acc := range accs {
							provName := strings.ToLower(strings.TrimPrefix(acc.GetProvider().String(), "PROVIDER_"))
							if (prov != conduitv1.Provider_PROVIDER_UNSPECIFIED && acc.GetProvider() == prov) ||
								strings.EqualFold(provName, pluginID) {
								ids = append(ids, acc.GetId())
							}
						}
						if len(ids) > 0 {
							s.reconnectAccounts(ctx, ids)
						}
					}
				}
			}
		}
	} else {
		stopFn := s.disabler
		if stopFn == nil {
			stopFn = s.stopper
		}
		if stopFn != nil {
			// Recordar el binario antes de detener: si se usa StopPlugin lo olvida
			// de sus registros y reactivar después necesita la ruta.
			if d, ok := s.findDiscovered(pluginID); ok && d.Path != "" {
				if s.pluginPaths == nil {
					s.pluginPaths = make(map[string]string)
				}
				s.pluginPaths[pluginID] = d.Path
			}
			if err := stopFn(pluginID); err != nil {
				actionErr = status.Errorf(codes.Internal, "no se pudo detener el plugin %s: %v", pluginID, err)
			} else {
				_ = s.db.UpdateAccountsStatusByProvider(ctx, pluginID, "disconnected", "plugin deshabilitado")
				if s.bus != nil {
					s.bus.Publish(eventbus.EventChannelConnected, pluginID+":disconnected:plugin deshabilitado")
				}
			}
		}
	}
	if actionErr != nil {
		// La compensación no depende del contexto del cliente (que pudo cancelarse).
		rollbackCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := s.db.SetSetting(rollbackCtx, key, previous); err != nil {
			return nil, status.Errorf(codes.Internal, "%v (y no se pudo restaurar el ajuste a %q: %v)", actionErr, previous, err)
		}
		return nil, actionErr
	}
	return &conduitv1.TogglePluginResponse{Success: true}, nil
}

// hotEnablePath devuelve el binario con el que reactivar un plugin en caliente:
// el descubierto en disco si está deshabilitado, o el recordado al desactivarlo.
func (s *Server) hotEnablePath(pluginID string) string {
	if d, ok := s.findDiscovered(pluginID); ok && d.Path != "" && !d.Running {
		return d.Path
	}
	if s.pluginPaths != nil {
		return s.pluginPaths[pluginID]
	}
	return ""
}

// runningPlugin informa si el plugin está en ejecución ahora mismo.
func (s *Server) runningPlugin(id string) (*pluginmgr.Instance, bool) {
	if s.plugins == nil {
		return nil, false
	}
	return s.plugins.GetInstance(id)
}

// GetSettings obtiene la configuración actual.
func (s *Server) GetSettings(ctx context.Context, req *conduitv1.GetSettingsRequest) (*conduitv1.GetSettingsResponse, error) {
	settings := s.db.GetAppSettings(ctx)
	return &conduitv1.GetSettingsResponse{Settings: settings}, nil
}

// UpdateSettings guarda cambios en la configuración.
func (s *Server) UpdateSettings(ctx context.Context, req *conduitv1.UpdateSettingsRequest) (*conduitv1.UpdateSettingsResponse, error) {
	if req.Settings != nil {
		_ = s.db.SaveAppSettings(ctx, req.Settings)
	}
	return &conduitv1.UpdateSettingsResponse{Settings: req.Settings}, nil
}

// GetStatus retorna el estado y uptime del Core Daemon.
func (s *Server) GetStatus(ctx context.Context, req *conduitv1.GetStatusRequest) (*conduitv1.GetStatusResponse, error) {
	uptime := int64(time.Since(s.startTime).Seconds())
	return &conduitv1.GetStatusResponse{
		CoreVersion:     buildinfo.Version,
		ProtocolVersion: pluginsdk.ProtocolVersion,
		TuiVersion:      s.tuiVersion,
		UptimeSeconds:   uptime,
		ChannelStatuses: map[string]string{
			"storage":  "connected (sqlite fts5)",
			"bus":      "active",
			"identity": "active",
		},
	}, nil
}

// SendReaction procesa una reacción con emoji a un mensaje, alternándola o agregándola.
func (s *Server) SendReaction(ctx context.Context, req *conduitv1.SendReactionRequest) (*conduitv1.SendReactionResponse, error) {
	if strings.TrimSpace(req.MessageId) == "" {
		return nil, status.Error(codes.InvalidArgument, "message_id es obligatorio")
	}

	msg, err := s.db.FindMessageByID(ctx, req.MessageId)
	if err != nil || msg == nil {
		if found, fErr := s.db.FindMessageByRemoteID(ctx, "", req.MessageId); fErr == nil && found != nil {
			msg = found
		} else {
			return nil, status.Errorf(codes.NotFound, "mensaje %s no encontrado", req.MessageId)
		}
	}

	senderID := "me"
	emoji := strings.TrimSpace(req.Emoji)
	var added bool
	if emoji == "" {
		_ = s.db.RemoveAllReactionsBySender(ctx, msg.ID, senderID)
	} else {
		added, err = s.db.ToggleReaction(ctx, msg.ID, senderID, emoji)
		if err != nil {
			return nil, status.Errorf(codes.Internal, "error al actualizar reacción: %v", err)
		}
	}

	// Despachar al plugin correspondiente si está activo
	channel, _ := s.db.GetChannelByID(ctx, msg.ChannelID)
	provider := ""
	if channel != nil {
		provider = string(channel.Provider)
	}

	// Recargar reacciones actualizadas del mensaje y resolver nombres de contacto
	reactionsMap, _ := s.db.GetReactionsByMessageIDs(ctx, []string{msg.ID})
	currentReactions := s.db.EnrichReactionSenders(ctx, msg.ConversationID, provider, reactionsMap[msg.ID])
	msg.Reactions = currentReactions

	// Notificar a los clientes conectados
	s.bus.Publish(eventbus.EventMessageUpdated, msg)

	if channel != nil && s.plugins != nil {
		pluginName := provider
		if inst, ok := s.plugins.GetInstance(pluginName); ok {
			accountID := channel.AccountID
			remoteChatID := channel.RemoteID
			remoteMsgID := msg.RemoteMessageID
			outEmoji := emoji
			if !added {
				outEmoji = ""
			}
			go func() {
				outCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				_, _ = inst.RPC.SendReaction(outCtx, &conduitv1.PluginReactionRequest{
					AccountId:       accountID,
					RemoteChatId:    remoteChatID,
					RemoteMessageId: remoteMsgID,
					Emoji:           outEmoji,
				})
			}()
		}
	}

	var protoReactions []*conduitv1.ProtoReaction
	for _, r := range currentReactions {
		protoReactions = append(protoReactions, &conduitv1.ProtoReaction{
			Emoji:      r.Emoji,
			Count:      int32(r.Count),
			Senders:    r.Senders,
			IncludesMe: r.IncludesMe,
		})
	}

	return &conduitv1.SendReactionResponse{
		Success:   true,
		Reactions: protoReactions,
	}, nil
}

// SendVote registra un voto (o lo retira) en la encuesta y lo despacha al
// proveedor. Los votos viven en poll_votes: messages.metadata no se toca, así
// no se pisan is_pinned, is_edited ni button_rows (B5).
func (s *Server) SendVote(ctx context.Context, req *conduitv1.SendVoteRequest) (*conduitv1.SendVoteResponse, error) {
	if strings.TrimSpace(req.MessageId) == "" {
		return nil, status.Error(codes.InvalidArgument, "message_id es obligatorio")
	}
	if len(req.SelectedOptions) == 0 {
		msg, err := s.findPollMessage(ctx, req.MessageId)
		if err != nil {
			return nil, status.Error(codes.InvalidArgument, "debes seleccionar al menos una opción")
		}
		poll, err := s.db.GetPoll(ctx, msg.ID)
		if err != nil || poll == nil {
			return nil, status.Error(codes.InvalidArgument, "debes seleccionar al menos una opción")
		}
		if poll.IsClosed {
			return nil, status.Error(codes.FailedPrecondition, "la encuesta está cerrada")
		}
		if poll.IsQuiz || (!poll.AllowRetract && poll.SelectableCount <= 1) {
			return nil, status.Error(codes.FailedPrecondition, "esta encuesta no permite retirar el voto")
		}
		if err := s.db.ClearVotesForVoter(ctx, msg.ID, "me"); err != nil {
			return nil, status.Errorf(codes.Internal, "no se pudo retirar el voto: %v", err)
		}
		updatedPoll, err := s.db.GetPoll(ctx, msg.ID)
		if err != nil || updatedPoll == nil {
			return nil, status.Errorf(codes.Internal, "no se pudo recargar la encuesta: %v", err)
		}
		msg.Poll = updatedPoll
		s.bus.Publish(eventbus.EventMessageUpdated, msg)
		if channel, _ := s.db.GetChannelByID(ctx, msg.ChannelID); channel != nil {
			if client, ok := s.pluginClientForChannel(channel); ok {
				accountID := channel.AccountID
				remoteChatID := channel.RemoteID
				remoteMsgID := msg.RemoteMessageID
				go func() {
					outCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
					defer cancel()
					_, _ = client.SendVote(outCtx, &conduitv1.PluginVoteRequest{
						AccountId:       accountID,
						RemoteChatId:    remoteChatID,
						RemoteMessageId: remoteMsgID,
						SelectedOptions: nil,
					})
				}()
			}
		}
		return &conduitv1.SendVoteResponse{
			Success: true,
			Poll:    storage.PollDomainToProto(updatedPoll),
		}, nil
	}

	msg, err := s.findPollMessage(ctx, req.MessageId)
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
		return nil, status.Error(codes.FailedPrecondition, "la encuesta está cerrada")
	}

	var resolved []string
	seenOpt := make(map[string]bool)
	for _, raw := range req.SelectedOptions {
		sel := strings.TrimSpace(raw)
		if sel == "" {
			continue
		}
		var target *domain.PollOption
		for i := range poll.Options {
			if poll.Options[i].ID == sel || poll.Options[i].Text == sel {
				target = &poll.Options[i]
				break
			}
		}
		if target == nil {
			return nil, status.Error(codes.InvalidArgument, "la opción seleccionada no existe en la encuesta")
		}
		if !seenOpt[target.ID] {
			seenOpt[target.ID] = true
			resolved = append(resolved, target.ID)
		}
	}
	if len(resolved) == 0 {
		return nil, status.Error(codes.InvalidArgument, "debes seleccionar al menos una opción")
	}

	maxSelectable := poll.SelectableCount
	if maxSelectable <= 1 {
		maxSelectable = 1
	}
	if len(resolved) > maxSelectable {
		return nil, status.Errorf(codes.InvalidArgument, "solo puedes seleccionar hasta %d opciones", maxSelectable)
	}

	if err := s.db.ClearVotesForVoter(ctx, msg.ID, "me"); err != nil {
		return nil, status.Errorf(codes.Internal, "no se pudo actualizar el voto: %v", err)
	}
	for _, optID := range resolved {
		if err := s.db.AddPollVote(ctx, msg.ID, optID, "me", "me"); err != nil {
			return nil, status.Errorf(codes.Internal, "no se pudo guardar el voto: %v", err)
		}
	}

	updatedPoll, err := s.db.GetPoll(ctx, msg.ID)
	if err != nil || updatedPoll == nil {
		return nil, status.Errorf(codes.Internal, "no se pudo recargar la encuesta: %v", err)
	}
	msg.Poll = updatedPoll
	s.bus.Publish(eventbus.EventMessageUpdated, msg)

	var finalSelected []string
	for _, opt := range updatedPoll.Options {
		if opt.Chosen {
			finalSelected = append(finalSelected, opt.ID)
		}
	}

	channel, _ := s.db.GetChannelByID(ctx, msg.ChannelID)
	if client, ok := s.pluginClientForChannel(channel); ok && channel != nil {
		accountID := channel.AccountID
		remoteChatID := channel.RemoteID
		remoteMsgID := msg.RemoteMessageID
		selectedCopy := append([]string(nil), finalSelected...)
		go func() {
			outCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_, _ = client.SendVote(outCtx, &conduitv1.PluginVoteRequest{
				AccountId:       accountID,
				RemoteChatId:    remoteChatID,
				RemoteMessageId: remoteMsgID,
				SelectedOptions: selectedCopy,
			})
		}()
	}

	return &conduitv1.SendVoteResponse{
		Success: true,
		Poll:    storage.PollDomainToProto(updatedPoll),
	}, nil
}

// ClickButton procesa la interacción con un botón interactivo y lo delega al plugin correspondiente.
func (s *Server) ClickButton(ctx context.Context, req *conduitv1.ClickButtonRequest) (*conduitv1.ClickButtonResponse, error) {
	if strings.TrimSpace(req.MessageId) == "" {
		return nil, status.Error(codes.InvalidArgument, "message_id es obligatorio")
	}
	if strings.TrimSpace(req.ButtonId) == "" {
		return nil, status.Error(codes.InvalidArgument, "button_id es obligatorio")
	}

	msg, err := s.db.FindMessageByID(ctx, req.MessageId)
	if err != nil || msg == nil {
		if found, fErr := s.db.FindMessageByRemoteID(ctx, "", req.MessageId); fErr == nil && found != nil {
			msg = found
		} else {
			return nil, status.Errorf(codes.NotFound, "mensaje %s no encontrado", req.MessageId)
		}
	}

	// Despachar al plugin correspondiente si está disponible
	channel, _ := s.db.GetChannelByID(ctx, msg.ChannelID)
	if channel == nil || s.plugins == nil {
		return &conduitv1.ClickButtonResponse{
			Success:         true,
			FeedbackMessage: "Botón presionado",
		}, nil
	}

	pluginName := string(channel.Provider)
	inst, ok := s.plugins.GetInstance(pluginName)
	if !ok {
		return &conduitv1.ClickButtonResponse{
			Success:         true,
			FeedbackMessage: "Botón presionado",
		}, nil
	}

	outCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	resp, err := inst.RPC.ClickButton(outCtx, &conduitv1.PluginClickButtonRequest{
		AccountId:       channel.AccountID,
		RemoteChatId:    channel.RemoteID,
		RemoteMessageId: msg.RemoteMessageID,
		ButtonId:        req.ButtonId,
		ButtonText:      req.ButtonText,
	})
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error al presionar botón en el proveedor: %v", err)
	}
	if !resp.Success {
		return &conduitv1.ClickButtonResponse{
			Success:         false,
			FeedbackMessage: resp.ErrorMessage,
		}, nil
	}

	return &conduitv1.ClickButtonResponse{
		Success:         true,
		FeedbackMessage: resp.FeedbackMessage,
		IsAlert:         resp.IsAlert,
		Url:             resp.Url,
	}, nil
}

// EditMessage edita el cuerpo de un mensaje existente y lo sincroniza con el proveedor.
func (s *Server) EditMessage(ctx context.Context, req *conduitv1.EditMessageRequest) (*conduitv1.EditMessageResponse, error) {
	if strings.TrimSpace(req.MessageId) == "" {
		return nil, status.Error(codes.InvalidArgument, "message_id es obligatorio")
	}
	newBody := strings.TrimSpace(req.NewBody)
	if newBody == "" {
		return nil, status.Error(codes.InvalidArgument, "new_body no puede estar vacío")
	}

	msg, err := s.db.FindMessageByID(ctx, req.MessageId)
	if err != nil || msg == nil {
		if found, fErr := s.db.FindMessageByRemoteID(ctx, "", req.MessageId); fErr == nil && found != nil {
			msg = found
		} else {
			return nil, status.Errorf(codes.NotFound, "mensaje %s no encontrado", req.MessageId)
		}
	}

	if err := s.db.UpdateMessageBody(ctx, msg.ID, newBody); err != nil {
		return nil, status.Errorf(codes.Internal, "error actualizando mensaje: %v", err)
	}

	msg.Body = newBody
	msg.IsEdited = true
	now := time.Now()
	msg.EditedAt = &now

	s.bus.Publish(eventbus.EventMessageUpdated, msg)

	channel, _ := s.db.GetChannelByID(ctx, msg.ChannelID)
	if channel != nil && s.plugins != nil {
		pluginName := string(channel.Provider)
		if inst, ok := s.plugins.GetInstance(pluginName); ok {
			accountID := channel.AccountID
			remoteChatID := channel.RemoteID
			remoteMsgID := msg.RemoteMessageID
			go func() {
				outCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				_, _ = inst.RPC.EditMessage(outCtx, &conduitv1.PluginEditMessageRequest{
					AccountId:       accountID,
					RemoteChatId:    remoteChatID,
					RemoteMessageId: remoteMsgID,
					NewBody:         newBody,
				})
			}()
		}
	}

	return &conduitv1.EditMessageResponse{
		Success: true,
		Message: domainMsgToProto(msg),
	}, nil
}

// DeleteMessage elimina un mensaje en la base de datos y envía la revocación al proveedor.
func (s *Server) DeleteMessage(ctx context.Context, req *conduitv1.DeleteMessageRequest) (*conduitv1.DeleteMessageResponse, error) {
	if strings.TrimSpace(req.MessageId) == "" {
		return nil, status.Error(codes.InvalidArgument, "message_id es obligatorio")
	}

	msg, err := s.db.FindMessageByID(ctx, req.MessageId)
	if err != nil || msg == nil {
		if found, fErr := s.db.FindMessageByRemoteID(ctx, "", req.MessageId); fErr == nil && found != nil {
			msg = found
		} else {
			return nil, status.Errorf(codes.NotFound, "mensaje %s no encontrado", req.MessageId)
		}
	}

	if err := s.db.DeleteMessage(ctx, msg.ID); err != nil {
		return nil, status.Errorf(codes.Internal, "error eliminando mensaje: %v", err)
	}

	s.bus.Publish(eventbus.EventMessageDeleted, msg.ID)

	// "Para todos": se revoca también en el proveedor; "para mí" es sólo local.
	channel, _ := s.db.GetChannelByID(ctx, msg.ChannelID)
	if channel != nil && s.plugins != nil && req.GetForEveryone() {
		pluginName := string(channel.Provider)
		if inst, ok := s.plugins.GetInstance(pluginName); ok {
			accountID := channel.AccountID
			remoteChatID := channel.RemoteID
			remoteMsgID := msg.RemoteMessageID
			forEveryone := true
			participantID := req.GetParticipantId()
			if participantID == "" && msg.SenderType != domain.SenderMe {
				participantID = msg.SenderRemoteID
			}
			go func() {
				outCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				_, _ = inst.RPC.DeleteMessage(outCtx, &conduitv1.PluginDeleteMessageRequest{
					AccountId:       accountID,
					RemoteChatId:    remoteChatID,
					RemoteMessageId: remoteMsgID,
					ForEveryone:     forEveryone,
					ParticipantId:   participantID,
				})
			}()
		}
	}

	return &conduitv1.DeleteMessageResponse{Success: true}, nil
}

// PinMessage fija o desfija un mensaje en la conversación y en el proveedor.
func (s *Server) PinMessage(ctx context.Context, req *conduitv1.PinMessageRequest) (*conduitv1.PinMessageResponse, error) {
	if strings.TrimSpace(req.MessageId) == "" {
		return nil, status.Error(codes.InvalidArgument, "message_id es obligatorio")
	}

	msg, err := s.db.FindMessageByID(ctx, req.MessageId)
	if err != nil || msg == nil {
		if found, fErr := s.db.FindMessageByRemoteID(ctx, "", req.MessageId); fErr == nil && found != nil {
			msg = found
		} else {
			return nil, status.Errorf(codes.NotFound, "mensaje %s no encontrado", req.MessageId)
		}
	}

	if err := s.db.SetMessagePinned(ctx, msg.ID, req.Pinned); err != nil {
		return nil, status.Errorf(codes.Internal, "error actualizando estado fijado: %v", err)
	}

	msg.IsPinned = req.Pinned
	s.bus.Publish(eventbus.EventMessageUpdated, msg)

	channel, _ := s.db.GetChannelByID(ctx, msg.ChannelID)
	if channel != nil && s.plugins != nil {
		pluginName := string(channel.Provider)
		if inst, ok := s.plugins.GetInstance(pluginName); ok {
			accountID := channel.AccountID
			remoteChatID := channel.RemoteID
			remoteMsgID := msg.RemoteMessageID
			pinned := req.Pinned
			fromMe := msg.SenderType == domain.SenderMe
			participantID := msg.SenderRemoteID
			go func() {
				outCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				_, _ = inst.RPC.PinMessage(outCtx, &conduitv1.PluginPinMessageRequest{
					AccountId:       accountID,
					RemoteChatId:    remoteChatID,
					RemoteMessageId: remoteMsgID,
					Pinned:          pinned,
					FromMe:          fromMe,
					ParticipantId:   participantID,
				})
			}()
		}
	}

	return &conduitv1.PinMessageResponse{
		Success:  true,
		IsPinned: req.Pinned,
	}, nil
}

// requestHistory pide al plugin del proveedor una página de historial: la última
// si no hay cursor, o la anterior a ese mensaje. Es genérica: sirve para cualquier
// proveedor que implemente SyncChatHistory.
func (s *Server) requestHistory(convID, beforeID string) {
	if s.plugins == nil {
		return
	}

	targetRemoteID, provider := s.historyTarget(convID)
	if targetRemoteID == "" || provider == "" {
		return
	}
	if !s.allowHistoryRequest(convID) {
		return
	}

	// Sin cursor se pide la última página; con cursor, la anterior a ese mensaje.
	var oldestRemoteID string
	var oldestTime time.Time
	var oldestSenderType string
	if beforeID != "" {
		err := s.db.QueryRowContext(
			context.Background(),
			"SELECT remote_message_id, sent_at, sender_type FROM messages WHERE id = ? OR remote_message_id = ? ORDER BY rowid DESC LIMIT 1",
			beforeID, beforeID,
		).Scan(&oldestRemoteID, &oldestTime, &oldestSenderType)
		if err != nil || oldestRemoteID == "" {
			return
		}
	}

	inst, ok := s.plugins.GetInstance(provider)
	if !ok {
		return
	}

	syncCtx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	_, _ = inst.RPC.SyncChatHistory(syncCtx, &conduitv1.SyncChatHistoryRequest{
		RemoteChatId:               targetRemoteID,
		OldestRemoteMessageId:      oldestRemoteID,
		OldestMessageTimestampUnix: oldestTime.Unix(),
		OldestMessageFromMe:        oldestSenderType == "me" || oldestSenderType == "USER",
		Limit:                      50,
	})
}

// historyTarget resuelve el chat remoto y el proveedor de una conversación.
func (s *Server) historyTarget(convID string) (remoteID, provider string) {
	if conv, err := s.db.GetConversationByID(context.Background(), convID); err == nil && conv != nil {
		if conv.ActiveChannelId != "" {
			if ch, err := s.db.GetChannelByID(context.Background(), conv.ActiveChannelId); err == nil && ch != nil {
				remoteID = ch.RemoteID
				provider = providerName(ch.Provider)
			}
		}
		if remoteID == "" && conv.ContactId != "" {
			if chs, err := s.db.GetChannelsByContactID(context.Background(), conv.ContactId); err == nil && len(chs) > 0 {
				remoteID = chs[0].RemoteID
				provider = providerName(chs[0].Provider)
			}
		}
	}
	if remoteID != "" {
		return remoteID, provider
	}

	// Respaldo: el identificador de la conversación empieza con el proveedor.
	if idx := strings.Index(convID, ":"); idx > 0 {
		return convID[idx+1:], convID[:idx]
	}
	return convID, ""
}

// allowHistoryRequest aplica un enfriamiento por conversación para que el scroll
// no dispare una petición al proveedor en cada evento.
func (s *Server) allowHistoryRequest(convID string) bool {
	const cooldown = 5 * time.Second

	s.historyMu.Lock()
	defer s.historyMu.Unlock()
	if s.historyCooldown == nil {
		s.historyCooldown = make(map[string]time.Time)
	}
	if last, ok := s.historyCooldown[convID]; ok && time.Since(last) < cooldown {
		return false
	}
	s.historyCooldown[convID] = time.Now()
	return true
}

// providerName normaliza el nombre del proveedor para el gestor de plugins.
func providerName(p domain.Provider) string {
	return strings.ToLower(strings.TrimPrefix(string(p), "PROVIDER_"))
}

// MarkConversationRead marca los mensajes recibidos como leídos en SQLite y propaga el leído al proveedor
// en segundo plano. Siempre intenta vaciar los pendientes, incluso sin mensajes nuevos (reintento).
func (s *Server) MarkConversationRead(ctx context.Context, req *conduitv1.MarkConversationReadRequest) (*conduitv1.MarkConversationReadResponse, error) {
	if req.ConversationId == "" {
		return nil, status.Error(codes.InvalidArgument, "conversation_id es obligatorio")
	}

	marked, err := s.db.MarkConversationReadForSync(ctx, req.ConversationId)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error actualizando mensajes en base de datos: %v", err)
	}

	go FlushReadSync(context.Background(), s.db, s.plugins, req.ConversationId)

	return &conduitv1.MarkConversationReadResponse{
		Success:     true,
		MarkedCount: int32(marked),
	}, nil
}
