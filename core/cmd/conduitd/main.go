package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/eventbus"
	"github.com/cestila/ConduitOmniChat/core/pkg/identity"
	"github.com/cestila/ConduitOmniChat/core/pkg/keyring"
	"github.com/cestila/ConduitOmniChat/core/pkg/plugininstall"
	"github.com/cestila/ConduitOmniChat/core/pkg/pluginmgr"
	"github.com/cestila/ConduitOmniChat/core/pkg/rpc"
	"github.com/cestila/ConduitOmniChat/core/pkg/storage"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/google/uuid"
	"google.golang.org/grpc"
)

const (
	defaultPort = 50051
)

func main() {
	// Configuración de rutas de datos
	homeDir, err := os.UserHomeDir()
	if err != nil {
		log.Fatalf("Error obteniendo home directory: %v", err)
	}
	dataDir := filepath.Join(homeDir, ".local", "share", "conduit")
	dbPath := filepath.Join(dataDir, "conduit.db")

	execPath, _ := os.Executable()
	baseDir := filepath.Dir(execPath)
	cwd, _ := os.Getwd()
	envPluginDir := os.Getenv("CONDUIT_PLUGIN_DIR")
	pluginDirs := pluginmgr.SearchDirs(envPluginDir, dataDir, baseDir, cwd)

	// En perfil de testing (CONDUIT_PLUGIN_DIR), instalar/actualizar/desinstalar en esa carpeta
	// para no pisar los plugins del sistema en ~/.local/share/conduit/plugins.
	installPluginDir := filepath.Join(dataDir, "plugins")
	if envPluginDir != "" {
		if parts := filepath.SplitList(envPluginDir); len(parts) > 0 && strings.TrimSpace(parts[0]) != "" {
			installPluginDir = strings.TrimSpace(parts[0])
		}
	}

	// Subcomandos (plugin install/list/remove/check/update, help): terminan antes de arrancar el daemon.
	cliInstaller := plugininstall.New(installPluginDir)
	manifestStore := pluginmgr.NewManifestStore(filepath.Join(dataDir, "plugins-manifest.json"))
	registryClient := pluginmgr.NewRegistryClient("", "", pluginmgr.DefaultRegistryTTL)
	if handled, code := runCLI(os.Args[1:], os.Stdout, os.Stderr, cliDeps{
		Installer:  cliInstaller,
		PluginDirs: pluginDirs,
		Registry:   registryClient,
		Manifest:   manifestStore,
	}); handled {
		os.Exit(code)
	}

	fmt.Println("🚀 Iniciando ConduitOmniChat Daemon (conduitd)...")

	// Inicializar SQLite Storage
	db, err := storage.NewDB(dbPath)
	if err != nil {
		log.Fatalf("Error inicializando base de datos: %v", err)
	}
	defer db.Close()
	db.SetMediaDir(filepath.Join(dataDir, "media"))
	fmt.Printf("📦 Base de datos SQLite activa en: %s\n", dbPath)

	// Credenciales de cuentas en el keyring del SO. El almacén se instala siempre
	// (no sólo si el sondeo de arranque responde): si el keyring está caído al
	// arrancar y vuelve después, las lecturas se recuperan sin reiniciar conduitd.
	// La migración desde SQLite sólo corre cuando el keyring responde ahora mismo.
	km := keyring.NewKeyringManager()
	db.SetSecretStore(km)
	if km.Available() {
		migrated, err := db.MigrateAccountSecrets(context.Background())
		if err != nil {
			fmt.Printf("⚠️ keyring: error migrando credenciales: %v\n", err)
		} else if migrated > 0 {
			fmt.Printf("🔐 Credenciales de %d cuenta(s) movidas al keyring del SO\n", migrated)
		}
	} else {
		fmt.Println("⚠️ Keyring del SO no disponible por ahora: las credenciales nuevas quedan en SQLite hasta que responda")
	}

	// Inicializar Event Bus
	bus := eventbus.NewBus()
	defer bus.Close()

	// Inicializar Identity Graph
	graph := identity.NewGraph(db)

	// Inicializar Plugin Manager
	pluginManager := pluginmgr.NewManager()
	// Motor de descargas compartido: la autodescarga (loop de plugins) y el RPC usan la misma
	// instancia para deduplicar descargas del mismo adjunto.
	downloader := rpc.NewDownloader(db, bus, pluginManager)
	defer pluginManager.StopAll()

	// Descubrimiento dinámico de plugins: cada ejecutable conduit-plugin-* se lanza,
	// se le pide el manifiesto y se registra por su id (gana el primero encontrado).
	pluginEnabled := func(id string) bool {
		return db.GetSetting(context.Background(), "plugin_"+id+"_enabled", "true") == "true"
	}

	daemonCtx, daemonCancel := context.WithCancel(context.Background())
	defer daemonCancel()
	// Fase 4: limpieza periódica de la caché local según attachments.expires_at.
	go func(mediaDir string) {
		runCleanup := func() {
			if n, err := db.CleanupExpiredAttachments(context.Background(), mediaDir, time.Now()); err == nil && n > 0 {
				fmt.Printf("🧹 Caché de adjuntos: %d archivos expirados limpiados\n", n)
			}
		}
		runCleanup()
		ticker := time.NewTicker(30 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-daemonCtx.Done():
				return
			case <-ticker.C:
				runCleanup()
			}
		}
	}(filepath.Join(dataDir, "media"))

	// loadPlugin lanza un ejecutable de plugin, lo registra y arranca su loop de eventos.
	// Lo usan el arranque del daemon y la carga en caliente del RPC InstallPlugin.
	loadPlugin := func(ctx context.Context, binPath string) error {
		pInst, err := pluginManager.LaunchDiscovered(ctx, binPath, pluginEnabled)
		if err != nil {
			return err
		}
		cfg := pluginConfigFromManifest(pInst.Manifest)
		fmt.Printf("🔌 Plugin %s cargado desde: %s\n", cfg.Name, binPath)

		// Escuchar stream de eventos unificado
		go func(inst *pluginmgr.Instance, plugCfg pluginConfig) {
			stream, err := inst.RPC.StreamIncomingEvents(daemonCtx, &conduitv1.PluginStreamRequest{})
			if err != nil {
				log.Printf("⚠️ Error iniciando stream de eventos %s: %v", plugCfg.Name, err)
				return
			}
			for {
				ev, err := stream.Recv()
				if err != nil {
					if daemonCtx.Err() != nil {
						// Apagado normal del daemon: conservar el estado 'connected' para reanudar al reiniciar.
						break
					}
					if cur, ok := pluginManager.GetInstance(plugCfg.Name); !ok || cur != inst {
						// Plugin detenido intencionalmente (por ejemplo, durante una actualización en caliente).
						break
					}
					log.Printf("⚠️ Stream de eventos del plugin %s cerrado: %v", plugCfg.Name, err)
					_ = db.UpdateAccountsStatusByProvider(context.Background(), plugCfg.Name, "disconnected", err.Error())
					bus.Publish(eventbus.EventChannelConnected, plugCfg.Name+":disconnected:"+err.Error())
					break
				}
				if routePluginEvent(context.Background(), db, bus, plugCfg, filepath.Join(dataDir, "media"), ev) {
					continue
				}
				switch ev.EventType {
				case "channel.auth_qr":
					// Buscar cuenta del proveedor para actualizar estado a pairing y asignar QR
					accs, _ := db.ListAccounts(context.Background())
					for _, a := range accs {
						if a.Provider == plugCfg.Proto {
							a.Status = "pairing"
							a.QrCode = ev.Body
							_ = db.SaveAccount(context.Background(), a)
						}
					}
					bus.Publish(eventbus.EventChannelConnected, "qr:"+ev.Body)

				case "channel.auth_error":
					// Un fallo de autenticación debe verse en la cuenta, no quedar solo en el log del plugin.
					accs, _ := db.ListAccounts(context.Background())
					for _, a := range accs {
						if a.Provider == plugCfg.Proto {
							a.Status = "error"
							a.StatusMessage = ev.Body
							a.QrCode = ""
							_ = db.SaveAccount(context.Background(), a)
						}
					}
					bus.Publish(eventbus.EventChannelConnected, plugCfg.Name+":auth_error")

				case "channel.ready":
					applyChannelReadyForProvider(context.Background(), db, plugCfg.Proto, ev)
					bus.Publish(eventbus.EventChannelConnected, plugCfg.Name+":connected")
					// Recupera lo que llegó mientras el daemon no corría.
					go catchUpRecentMessages(db, pluginManager, bus, plugCfg.Provider, 15)
					// Reintenta los leídos que no pudieron llegar al proveedor mientras estaba caído.
					go rpc.FlushPendingReadSyncForProvider(context.Background(), db, pluginManager, plugCfg.Provider)
					// Sincroniza los contactos de la libreta del proveedor al conectar.
					go func(providerName string) {
						syncCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
						defer cancel()
						if _, err := rpc.SyncContactsForProvider(syncCtx, db, pluginManager, graph, bus, providerName, ""); err != nil {
							log.Printf("⚠️ Error sincronizando contactos de %s al conectar: %v", providerName, err)
						}
					}(plugCfg.Name)

				case "channel.disconnected":
					reason := strings.TrimSpace(ev.Body)
					log.Printf("⚠️ Canal %s desconectado: %s", plugCfg.Name, reason)
					_ = db.UpdateAccountsStatusByProvider(context.Background(), plugCfg.Name, "disconnected", reason)
					if reason != "" {
						bus.Publish(eventbus.EventChannelConnected, plugCfg.Name+":disconnected:"+reason)
					} else {
						bus.Publish(eventbus.EventChannelConnected, plugCfg.Name+":disconnected")
					}

				case "message.status_updated", "message.delivered", "message.read":
					target := domain.StatusDelivered
					switch ev.EventType {
					case "message.read":
						target = domain.StatusRead
					case "message.status_updated":
						switch domain.MessageStatus(strings.ToLower(strings.TrimSpace(ev.Body))) {
						case domain.StatusSent, domain.StatusDelivered, domain.StatusRead, domain.StatusFailed:
							target = domain.MessageStatus(strings.ToLower(strings.TrimSpace(ev.Body)))
						default:
							target = ""
						}
					}
					if target != "" && ev.RemoteMessageId != "" {
						if msgID, convID, updated, err := db.UpdateOutgoingMessageStatusByRemoteID(context.Background(), plugCfg.Name, ev.RemoteMessageId, target); err == nil && updated {
							bus.Publish(eventbus.EventMessageStatus, &conduitv1.MessageStatusEvent{
								MessageId:       msgID,
								ConversationId:  convID,
								Status:          string(target),
								RemoteMessageId: ev.RemoteMessageId,
							})
						}
					}

				case "messages.read_outbox":
					remoteChat := strings.TrimSpace(ev.ChatJid)
					if remoteChat == "" {
						remoteChat = strings.TrimSpace(ev.RemoteSenderId)
					}
					if maxID, convErr := strconv.Atoi(strings.TrimSpace(ev.RemoteMessageId)); convErr == nil && maxID > 0 && remoteChat != "" {
						if updates, upErr := db.MarkOutgoingReadUpTo(context.Background(), string(plugCfg.Provider), remoteChat, maxID); upErr == nil {
							for _, u := range updates {
								bus.Publish(eventbus.EventMessageStatus, &conduitv1.MessageStatusEvent{
									MessageId:       u.MessageID,
									ConversationId:  u.ConversationID,
									Status:          string(domain.StatusRead),
									RemoteMessageId: u.RemoteMessageID,
								})
							}
						}
					}

				case "contact.sync":
					// Si es un grupo o tema de foro, registrar como conversación independiente SIN tocar la tabla de contactos
					if isTopicOrGroupTarget(ev.RemoteSenderId, ev.Body, ev.ServerId, ev.ChannelType) {
						convID := fmt.Sprintf("%s:%s", plugCfg.Name, ev.RemoteSenderId)
						// Crear o asegurar el canal para el grupo sin contact_id
						channelID := uuid.New().String()
						existingChan, _ := db.GetChannelByProviderAndRemoteID(context.Background(), string(plugCfg.Provider), ev.RemoteSenderId)
						if existingChan != nil {
							channelID = existingChan.ID
						} else {
							_ = db.SaveChannel(context.Background(), &domain.ContactChannel{
								ID:          channelID,
								ContactID:   "", // Grupos no pertenecen a personas
								Provider:    plugCfg.Provider,
								RemoteID:    ev.RemoteSenderId,
								Handle:      ev.SenderName,
								IsPreferred: true,
							})
						}

						serverID := extractTopicServerID(ev.RemoteSenderId, ev.ServerId)
						parentID := ev.ParentChannelId
						chanType := ev.ChannelType
						if strings.Contains(ev.RemoteSenderId, "_topic_") {
							if parentID == "" {
								parentID = serverID
							}
							if chanType == "" {
								chanType = "forum"
							}
						} else if chanType == "" {
							chanType = "group"
						}

						_ = db.EnsureConversation(context.Background(), &domain.Conversation{
							ID:              convID,
							ContactID:       nil,
							IsGroup:         true,
							Title:           ev.SenderName,
							LastMessageAt:   time.Unix(ev.SentAtUnix, 0),
							ActiveChannelID: &channelID,
							ServerID:        serverID,
							ServerName:      ev.ServerName,
							ParentChannelID: parentID,
							ChannelType:     chanType,
							AvatarURL:       ev.AvatarUrl,
						})
					} else {
						// Contacto humano 1 a 1: procesar con Identity Graph
						displayName := ev.SenderName
						if displayName == "" {
							displayName = ev.RemoteSenderId
						}
						accountID := resolveAccountIDForProvider(context.Background(), db, plugCfg.Proto)
						contact, channel, err := graph.ResolveOrLinkChannel(context.Background(), plugCfg.Provider, accountID, ev.RemoteSenderId, ev.Body, displayName, ev.AvatarUrl, identity.Hints{Phone: ev.IdentityPhone, Email: ev.IdentityEmail})
						if err != nil {
							log.Printf("⚠️ No se pudo registrar el contacto %q (%s): %v", displayName, plugCfg.Name, err)
						} else if channel != nil {
							var lastMsg time.Time
							if ev.SentAtUnix > 0 {
								lastMsg = time.Unix(ev.SentAtUnix, 0)
							} else {
								lastMsg = time.Unix(0, 0)
							}
							_ = db.EnsureConversation(context.Background(), &domain.Conversation{
								ID:              contact.ID,
								ContactID:       &contact.ID,
								IsGroup:         false,
								Title:           contact.DisplayName,
								LastMessageAt:   lastMsg,
								ActiveChannelID: &channel.ID,
								ChannelType:     ev.ChannelType,
								AvatarURL:       contact.AvatarURL,
							})
							bus.Publish(eventbus.EventContactUpdated, contact)
						}
					}

				case "auth.step_required":
					accs, _ := db.ListAccounts(context.Background())
					accountID := ""
					for _, a := range accs {
						if a.Provider == plugCfg.Proto {
							accountID = a.Id
							a.Status = "pairing"
							a.StatusMessage = ev.AuthStepMessage
							_ = db.SaveAccount(context.Background(), a)
							break
						}
					}
					bus.Publish(eventbus.EventAuthStepRequired, &conduitv1.AuthStepRequiredEvent{
						AccountId: accountID,
						StepId:    ev.AuthStepId,
						StepKind:  ev.AuthStepKind,
						Message:   ev.AuthStepMessage,
					})

				case "group.updated":
					convID := ""
					if ch, chErr := db.GetChannelByProviderAndRemoteID(context.Background(), string(plugCfg.Provider), ev.ChatJid); chErr == nil && ch != nil {
						convID = db.ConversationIDByChannelID(context.Background(), ch.ID)
					}
					snap := ev.GetGroupSnapshot()
					ge := &conduitv1.GroupUpdatedEvent{
						ConversationId: convID,
						RemoteChatId:   ev.ChatJid,
						Provider:       string(plugCfg.Provider),
					}
					if snap != nil {
						ge.Title = snap.GetTitle()
						ge.Description = snap.GetDescription()
						ge.AvatarUrl = snap.GetAvatarUrl()
						ge.SelfRole = snap.GetSelfRole()
						ge.MemberCount = snap.GetMemberCount()
						if convID != "" {
							_ = db.UpdateGroupMetadata(context.Background(), convID, snap.GetTitle(), snap.GetDescription(), snap.GetAvatarUrl())
						}
					}
					bus.Publish(eventbus.EventGroupUpdated, ge)

				case "call.event":
					handleCallEvent(context.Background(), db, bus, plugCfg, ev)

				case "status.update":
					handleStatusUpdateEvent(context.Background(), db, plugCfg, ev)

				case "chat.typing":
					convID := ""
					if ch, chErr := db.GetChannelByProviderAndRemoteID(context.Background(), string(plugCfg.Provider), ev.ChatJid); chErr == nil && ch != nil {
						convID = db.ConversationIDByChannelID(context.Background(), ch.ID)
					}
					bus.Publish(eventbus.EventTyping, &conduitv1.TypingEvent{
						ConversationId: convID,
						RemoteChatId:   ev.ChatJid,
						Provider:       string(plugCfg.Provider),
						State:          ev.TypingState,
						UntilUnix:      time.Now().Add(5 * time.Second).Unix(),
					})

				case "user.presence":
					convID := ""
					if ch, chErr := db.GetChannelByProviderAndRemoteID(context.Background(), string(plugCfg.Provider), ev.ChatJid); chErr == nil && ch != nil {
						convID = db.ConversationIDByChannelID(context.Background(), ch.ID)
					}
					bus.Publish(eventbus.EventPresence, &conduitv1.PresenceEvent{
						UserId:       ev.RemoteSenderId,
						RemoteChatId: convID,
						Provider:     string(plugCfg.Provider),
						Status:       ev.PresenceStatus,
						LastSeenUnix: ev.PresenceLastSeenUnix,
					})

				case "channel.sync":
					// Sincronización de canales de servidores, supergrupos y foros jerárquicos
					handleChannelSync(context.Background(), db, plugCfg, ev)

				case "message.received", "message.sent", "messages.read", "message.reaction", "message.poll_update", "message.edited", "message.deleted", "message.pinned":
					// Una lectura nunca crea ni reordena: se resuelve aparte contra lo existente.
					if ev.EventType == "messages.read" {
						applyReadEvent(context.Background(), db, bus, plugCfg.Name, plugCfg.Provider, ev)
						continue
					}
					chatTarget := ev.ChatJid
					if chatTarget == "" {
						chatTarget = ev.RemoteSenderId
					}
					// Descartar mensajes de status@broadcast
					if strings.Contains(chatTarget, "broadcast") {
						break
					}

					// Eventos sobre mensajes ya existentes: no crean contactos, canales ni reinician LastMessageAt a 0
					if ev.EventType == "message.deleted" {
						applyDeleteEvent(context.Background(), db, bus, plugCfg.Provider, ev)
						continue
					}

					if ev.EventType == "message.edited" {
						applyEditEvent(context.Background(), db, bus, plugCfg.Provider, ev)
						continue
					}

					if ev.EventType == "message.pinned" {
						var channelID string
						if chatTarget != "" {
							if existingChan, _ := db.GetChannelByProviderAndRemoteID(context.Background(), string(plugCfg.Provider), chatTarget); existingChan != nil {
								channelID = existingChan.ID
							}
						}
						targetMsg, err := db.FindMessageByRemoteID(context.Background(), channelID, ev.RemoteMessageId)
						if (err != nil || targetMsg == nil) && channelID != "" {
							targetMsg, err = db.FindMessageByRemoteID(context.Background(), "", ev.RemoteMessageId)
						}
						if err == nil && targetMsg != nil {
							_ = db.SetMessagePinned(context.Background(), targetMsg.ID, ev.IsPinned)
							targetMsg.IsPinned = ev.IsPinned
							bus.Publish(eventbus.EventMessageUpdated, targetMsg)
						}
						continue
					}

					if ev.EventType == "message.reaction" {
						applyReactionEvent(context.Background(), db, bus, plugCfg.Provider, ev)
						continue
					}

					if ev.EventType == "message.poll_update" {
						var channelID string
						if chatTarget != "" {
							if existingChan, _ := db.GetChannelByProviderAndRemoteID(context.Background(), string(plugCfg.Provider), chatTarget); existingChan != nil {
								channelID = existingChan.ID
							}
						}
						targetMsg, err := db.FindMessageByRemoteID(context.Background(), channelID, ev.RemoteMessageId)
						if (err != nil || targetMsg == nil) && channelID != "" {
							targetMsg, err = db.FindMessageByRemoteID(context.Background(), "", ev.RemoteMessageId)
						}
						if err == nil && targetMsg != nil && ev.Poll != nil {
							poll := storage.PollProtoToDomain(ev.Poll)
							if err := db.UpsertPollSnapshot(context.Background(), targetMsg.ID, poll.PollID, poll.CreatorIsMe, poll); err == nil {
								if reloaded, pErr := db.GetPoll(context.Background(), targetMsg.ID); pErr == nil && reloaded != nil {
									targetMsg.Poll = reloaded
								} else {
									targetMsg.Poll = poll
								}
								bus.Publish(eventbus.EventMessageUpdated, targetMsg)
							}
						}
						continue
					}
					isGroup := isTopicOrGroupTarget(chatTarget, "", ev.ServerId, ev.ChannelType)

					var convID string
					var channelID string
					var convTitle string

					if isGroup {
						// Conversación de Grupo o Canal del servidor
						convID = fmt.Sprintf("%s:%s", plugCfg.Name, chatTarget)

						// Determinar el título real del grupo o canal (NUNCA el nombre del remitente individual)
						groupTitle := ev.ChannelName
						if groupTitle == "" {
							groupTitle = ev.ServerName
						}

						existingChan, _ := db.GetChannelByProviderAndRemoteID(context.Background(), string(plugCfg.Provider), chatTarget)
						if existingChan != nil {
							channelID = existingChan.ID
							if groupTitle == "" && existingChan.Handle != "" && existingChan.Handle != chatTarget && !strings.Contains(existingChan.Handle, "@g.us") {
								groupTitle = existingChan.Handle
							}
						} else {
							channelID = uuid.New().String()
							_ = db.SaveChannel(context.Background(), &domain.ContactChannel{
								ID:          channelID,
								ContactID:   "",
								Provider:    plugCfg.Provider,
								RemoteID:    chatTarget,
								Handle:      groupTitle,
								IsPreferred: true,
							})
						}

						if groupTitle == "" {
							if existingConv, err := db.GetConversationByID(context.Background(), convID); err == nil && existingConv != nil && existingConv.Title != "" && existingConv.Title != chatTarget && !strings.Contains(existingConv.Title, "@g.us") {
								groupTitle = existingConv.Title
							}
						}

						// Si es un tema pero groupTitle vino como el nombre del servidor, preservar el título previo del tema
						if strings.Contains(chatTarget, "_topic_") && (groupTitle == ev.ServerName || groupTitle == "") {
							if existingConv, err := db.GetConversationByID(context.Background(), convID); err == nil && existingConv != nil && existingConv.Title != "" && existingConv.Title != ev.ServerName {
								groupTitle = existingConv.Title
							}
						}

						convTitle := groupTitle

						serverID := extractTopicServerID(chatTarget, ev.ServerId)
						parentID := ev.ParentChannelId
						if ev.GetParentRemoteId() != "" {
							parentID = ev.GetParentRemoteId()
						}
						chanType := ev.ChannelType
						if strings.Contains(chatTarget, "_topic_") {
							if parentID == "" {
								parentID = serverID
							}
							if chanType == "" {
								chanType = "forum"
							}
						} else if chanType == "" {
							chanType = "group"
						}

						_ = db.EnsureConversation(context.Background(), &domain.Conversation{
							ID:              convID,
							ContactID:       nil,
							IsGroup:         true,
							Title:           convTitle,
							LastMessageAt:   time.Unix(ev.SentAtUnix, 0),
							ActiveChannelID: &channelID,
							ServerID:        serverID,
							ServerName:      ev.ServerName,
							ParentChannelID: parentID,
							ChannelType:     chanType,
							AvatarURL:       ev.AvatarUrl,
						})
					} else {
						// Chat individual 1 a 1 con un Contacto humano
						displayName := ev.ChannelName
						if displayName == "" && ev.SenderName != "me" {
							displayName = ev.SenderName
						}
						if displayName == "" {
							displayName = chatTarget
						}
						accountID := resolveAccountIDForProvider(context.Background(), db, plugCfg.Proto)
						contact, channel, err := graph.ResolveOrLinkChannel(context.Background(), plugCfg.Provider, accountID, chatTarget, chatTarget, displayName, ev.AvatarUrl, identity.Hints{Phone: ev.IdentityPhone, Email: ev.IdentityEmail})
						if err != nil {
							log.Printf("⚠️ No se pudo resolver el contacto del mensaje %q (%s): %v", displayName, plugCfg.Name, err)
						} else if channel != nil {
							convID = contact.ID
							channelID = channel.ID
							convTitle = contact.DisplayName
							_ = db.EnsureConversation(context.Background(), &domain.Conversation{
								ID:              convID,
								ContactID:       &contact.ID,
								IsGroup:         false,
								Title:           convTitle,
								LastMessageAt:   time.Unix(ev.SentAtUnix, 0),
								ActiveChannelID: &channelID,
								ChannelType:     ev.ChannelType,
								AvatarURL:       contact.AvatarURL,
							})
							bus.Publish(eventbus.EventContactUpdated, contact)
						}
					}

					if convID != "" && channelID != "" {
						senderType := domain.SenderContact
						if ev.EventType == "message.sent" {
							senderType = domain.SenderMe
						} else if isGroup && ev.SenderName != "" {
							senderType = domain.SenderType(ev.SenderName)
						}

						cType := domain.ContentTypeText
						if ev.ContentType != "" {
							cType = domain.ContentType(ev.ContentType)
						}

						var domainPoll *domain.Poll
						if ev.Poll != nil {
							domainPoll = storage.PollProtoToDomain(ev.Poll)
							cType = domain.ContentTypePoll
							if ev.Body == "" && ev.Poll.Question != "" {
								ev.Body = ev.Poll.Question
							}
						}

						var domainButtonRows []domain.ButtonRow
						if len(ev.ButtonRows) > 0 {
							domainButtonRows = storage.ButtonRowsProtoToDomain(ev.ButtonRows)
						}

						var domainLoc *domain.Location
						if ev.Location != nil {
							domainLoc = &domain.Location{
								Latitude:  ev.Location.Latitude,
								Longitude: ev.Location.Longitude,
								Title:     ev.Location.Title,
								Address:   ev.Location.Address,
							}
						}

						var domainContact *domain.SharedContact
						if ev.SharedContact != nil {
							domainContact = &domain.SharedContact{
								DisplayName: ev.SharedContact.DisplayName,
								PhoneNumber: ev.SharedContact.PhoneNumber,
								Vcard:       ev.SharedContact.Vcard,
							}
						}

						var attachments []domain.Attachment
						for _, a := range ev.Attachments {
							locPath := a.LocalPath
							var pLocPath *string
							if locPath != "" {
								pLocPath = &locPath
							}
							attID := a.Id
							if attID == "" {
								attID = uuid.New().String()
							}
							dStatus := domain.DownloadStatus(a.DownloadStatus)
							if dStatus == "" {
								if pLocPath != nil {
									dStatus = domain.MediaCached
								} else {
									dStatus = domain.MediaRemoteOnly
								}
							}
							waveform := make([]int, 0, len(a.Waveform))
							for _, v := range a.Waveform {
								waveform = append(waveform, int(v))
							}
							var expiresAt *time.Time
							if a.ExpiresAtUnix > 0 {
								t := time.Unix(a.ExpiresAtUnix, 0)
								expiresAt = &t
							}
							attachments = append(attachments, domain.Attachment{
								ID:              attID,
								MessageID:       "", // se asigna abajo
								FileName:        a.FileName,
								MimeType:        a.MimeType,
								FileSize:        a.FileSize,
								LocalPath:       pLocPath,
								DownloadStatus:  dStatus,
								Checksum:        a.Checksum,
								RemoteRef:       a.RemoteRef,
								Width:           int(a.Width),
								Height:          int(a.Height),
								DurationSeconds: int(a.DurationSeconds),
								Waveform:        waveform,
								IsVoice:         a.IsVoice,
								IsAnimated:      a.IsAnimated,
								ThumbnailPath:   a.ThumbnailPath,
								ViewOnce:        a.ViewOnce,
								HasSpoiler:      a.HasSpoiler,
								AlbumID:         a.AlbumId,
								ExpiresAt:       expiresAt,
							})
						}

						newMsgID := uuid.New().String()
						for i := range attachments {
							attachments[i].MessageID = newMsgID
						}

						var replyToID *string
						var replyToSender, replyToBody string
						if ev.ReplyToRemoteId != "" {
							if pID, err := db.FindMessageIDByRemoteID(context.Background(), channelID, ev.ReplyToRemoteId); err == nil && pID != "" {
								replyToID = &pID
								if pMsg, err := db.FindMessageByID(context.Background(), pID); err == nil && pMsg != nil {
									replyToSender = string(pMsg.SenderType)
									replyToBody = pMsg.Body
								}
							}
						}

						msg := &domain.Message{
							ID:               newMsgID,
							ConversationID:   convID,
							ChannelID:        channelID,
							RemoteMessageID:  ev.RemoteMessageId,
							SenderType:       senderType,
							SenderRemoteID:   ev.ParticipantId,
							Body:             ev.Body,
							ContentType:      cType,
							Status:           domain.StatusDelivered,
							SentAt:           time.Unix(ev.SentAtUnix, 0),
							ReceivedAt:       time.Now(),
							Attachments:      attachments,
							ReplyToMessageID: replyToID,
							ReplyToSender:    replyToSender,
							ReplyToBody:      replyToBody,
							Poll:             domainPoll,
							ButtonRows:       domainButtonRows,
							Location:         domainLoc,
							SharedContact:    domainContact,
							IsPinned:         ev.IsPinned,
							IsEdited:         ev.IsEdited,
							TextEntities:     storage.ProtoTextEntitiesToDomain(ev.GetTextEntities()),
							AlbumID:          ev.GetAlbumId(),
							ViewOnce:         ev.GetViewOnce(),
							HasSpoiler:       ev.GetHasSpoiler(),
							CallEventState:   ev.GetCallEventState(),
						}
						if ev.GetEvent() != nil {
							pe := ev.GetEvent()
							msg.Event = &domain.EventInfo{
								ID:           pe.GetId(),
								Name:         pe.GetName(),
								Description:  pe.GetDescription(),
								StartAtUnix:  pe.GetStartAtUnix(),
								EndAtUnix:    pe.GetEndAtUnix(),
								LocationName: pe.GetLocationName(),
								Latitude:     pe.GetLatitude(),
								Longitude:    pe.GetLongitude(),
								JoinLink:     pe.GetJoinLink(),
								IsCanceled:   pe.GetIsCanceled(),
								RsvpResponse: pe.GetRsvpResponse(),
							}
						}
						if ev.GetExpiresAtUnix() > 0 {
							exp := time.Unix(ev.GetExpiresAtUnix(), 0)
							msg.ExpiresAt = &exp
						}
						_ = db.SaveMessage(context.Background(), msg)

						// El sticky de un chat 1 a 1 es la última cuenta usada.
						if !isGroup {
							_ = db.SetConversationActiveChannel(context.Background(), convID, channelID)
						}

						if ev.EventType == "message.sent" {
							bus.Publish(eventbus.EventMessageSent, msg)
						} else {
							bus.Publish(eventbus.EventMessageReceived, msg)
							// Autodescarga según ajustes, después de anunciar el mensaje para que
							// el message_updated llegue tras el message_received.
							downloader.AutoDownload(context.Background(), msg)
						}
					}
				}
			}
		}(pInst, cfg)
		return nil
	}

	for _, binPath := range pluginmgr.FindBinaries(pluginDirs) {
		if err := loadPlugin(context.Background(), binPath); err != nil {
			switch {
			case errors.Is(err, pluginmgr.ErrPluginDisabled):
				log.Printf("⏸️ Plugin deshabilitado en ajustes: %v", err)
			case errors.Is(err, pluginmgr.ErrDuplicatePlugin):
				log.Printf("⚠️ Plugin duplicado ignorado: %v", err)
			default:
				log.Printf("⚠️ Error iniciando plugin %s: %v", binPath, err)
			}
		}
	}

	// Restaurar y reanudar sesiones activas persistidas en la base de datos
	go func() {
		time.Sleep(500 * time.Millisecond)
		savedAccounts, err := db.ListAccounts(context.Background())
		if err != nil {
			return
		}

		for _, acc := range savedAccounts {
			// Solo re-conectar si la cuenta ya estaba conectada
			if acc.Status == "connected" {
				provStr := acc.Provider.String()
				if len(provStr) > 9 && provStr[:9] == "PROVIDER_" {
					provStr = strings.ToLower(provStr[9:])
				}

				if inst, ok := pluginManager.GetInstance(provStr); ok {
					fmt.Printf("🔄 Reanudando sesión persistida para cuenta '%s' (%s)...\n", acc.Label, provStr)
					connCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
					resp, err := inst.RPC.Connect(connCtx, resumeConnectRequest(acc))
					cancel()
					if err != nil {
						log.Printf("⚠️ No se pudo reanudar cuenta %s: %v", acc.Label, err)
					} else {
						fmt.Printf("✅ Sesión reanudada para %s: %s\n", acc.Label, resp.Message)
					}
				}
			}
		}
	}()

	// Servidor gRPC
	grpcServer := grpc.NewServer()
	rpcService := rpc.NewServer(db, bus, graph, pluginManager)
	// Fase 5: scheduler de mensajes programados (revisa cada 15s).
	go rpcService.RunScheduledMessages(daemonCtx)
	rpcService.SetDownloader(downloader)
	rpcService.SetPluginInstaller(cliInstaller)
	rpcService.SetPluginStopper(pluginManager.StopPlugin)
	rpcService.SetPluginDisabler(pluginManager.DisablePlugin)
	rpcService.SetRegistryClient(registryClient)
	rpcService.SetManifestStore(manifestStore)
	rpcService.SetTUIVersion(probeTUIVersion(baseDir))
	rpcService.SetStickersDir(filepath.Join(dataDir, "stickers"))
	// El contexto de la petición RPC termina con ella; el plugin debe vivir con el daemon.
	rpcService.SetPluginLoader(func(_ context.Context, path string) error {
		return loadPlugin(context.Background(), path)
	})
	conduitv1.RegisterConduitServiceServer(grpcServer, rpcService)

	addr := fmt.Sprintf("127.0.0.1:%d", defaultPort)
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("Error abriendo puerto gRPC en %s: %v", addr, err)
	}

	go func() {
		fmt.Printf("🔌 Servidor gRPC escuchando en %s\n", addr)
		if err := grpcServer.Serve(listener); err != nil {
			log.Printf("Servidor gRPC cerrado: %v", err)
		}
	}()

	// Simulación de prueba de evento inicial
	testMsg := &domain.Message{
		ID:              uuid.New().String(),
		ConversationID:  uuid.New().String(),
		ChannelID:       "internal-test",
		RemoteMessageID: "boot-1",
		SenderType:      domain.SenderSystem,
		Body:            "Conduit Core Engine iniciado exitosamente con gRPC activo",
		ContentType:     domain.ContentTypeText,
		Status:          domain.StatusDelivered,
		SentAt:          time.Now(),
	}
	bus.Publish(eventbus.EventMessageReceived, testMsg)

	// Manejo de señales de terminación
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)

	fmt.Println("⚡ Conduit Core listo. Presiona Ctrl+C para detener.")
	<-stop
	daemonCancel()

	fmt.Println("\n🛑 Deteniendo ConduitOmniChat Daemon limpiamente...")
	grpcServer.GracefulStop()
	_, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
}

// isTopicOrGroupTarget reports whether a remote target represents a group or forum topic
// rather than a 1-on-1 human contact.
func isTopicOrGroupTarget(remoteID, body, serverID, channelType string) bool {
	return body == "group" ||
		strings.Contains(remoteID, "@g.us") ||
		strings.Contains(remoteID, "_topic_") ||
		strings.Contains(remoteID, "@broadcast") ||
		strings.Contains(remoteID, "@newsletter") ||
		serverID != "" ||
		channelType == "forum" ||
		channelType == "group"
}

// extractTopicServerID returns explicitServerID if set (stripping any trailing _topic_ suffix),
// or derives the parent supergroup ID from a "<serverID>_topic_<topicID>" remote identifier.
func extractTopicServerID(remoteID, explicitServerID string) string {
	if explicitServerID != "" {
		if idx := strings.Index(explicitServerID, "_topic_"); idx > 0 {
			return explicitServerID[:idx]
		}
		return explicitServerID
	}
	if idx := strings.Index(remoteID, "_topic_"); idx > 0 {
		return remoteID[:idx]
	}
	return remoteID
}

// isForumTopicTarget reports whether a channel.sync event describes a forum topic
// (a `<serverID>_topic_<N>` identifier or metadata marking a forum child).
func isForumTopicTarget(ev *conduitv1.PluginEvent) bool {
	return strings.Contains(ev.RemoteSenderId, topicMarker) ||
		strings.Contains(ev.ParentChannelId, topicMarker) ||
		strings.EqualFold(ev.ChannelType, "forum")
}

// handleChannelSync sincroniza un canal, supergrupo o tema de foro anunciado por el plugin.
func handleChannelSync(ctx context.Context, db *storage.DB, plugCfg pluginConfig, ev *conduitv1.PluginEvent) {
	channelTitle := ev.ChannelName
	convID := fmt.Sprintf("%s:%s", plugCfg.Name, ev.RemoteSenderId)
	if channelTitle == "" {
		if isForumTopicTarget(ev) {
			// Un tema nunca toma el nombre del grupo: si el plugin todavía no conoce
			// el nombre real se conserva el título existente y, si la conversación no
			// existe, no se crea con un nombre inventado.
			if existingConv, err := db.GetConversationByID(ctx, convID); err != nil || existingConv == nil {
				log.Printf("⏭️ channel.sync %s/%s: tema sin nombre conocido, no se crea conversación", plugCfg.Name, ev.RemoteSenderId)
				return
			}
		} else {
			channelTitle = ev.SenderName
		}
	}
	channelID := uuid.New().String()
	existingChan, _ := db.GetChannelByProviderAndRemoteID(ctx, string(plugCfg.Provider), ev.RemoteSenderId)
	if existingChan != nil {
		channelID = existingChan.ID
	} else {
		_ = db.SaveChannel(ctx, &domain.ContactChannel{
			ID:          channelID,
			ContactID:   "",
			Provider:    plugCfg.Provider,
			RemoteID:    ev.RemoteSenderId,
			Handle:      channelTitle,
			IsPreferred: true,
		})
	}

	// El orden lo dicta el servidor: se respeta la posición ya asignada y se
	// calcula una nueva solo si el canal no la tiene (nuevo o base anterior).
	position := channelPositionFor(ctx, db, convID, ev.ServerId)

	convServerID := ev.ServerId
	convParentID := ev.ParentChannelId
	if strings.Contains(ev.RemoteSenderId, "_topic_") {
		convServerID = extractTopicServerID(ev.RemoteSenderId, ev.ServerId)
		convParentID = extractTopicServerID(ev.RemoteSenderId, ev.ParentChannelId)
	}

	conv := &domain.Conversation{
		ID:              convID,
		ContactID:       nil,
		IsGroup:         true,
		Title:           channelTitle,
		LastMessageAt:   time.Unix(ev.SentAtUnix, 0),
		ActiveChannelID: &channelID,
		ServerID:        convServerID,
		ServerName:      ev.ServerName,
		ParentChannelID: convParentID,
		ChannelType:     ev.ChannelType,
		Position:        position,
	}
	_ = db.EnsureConversation(ctx, conv)
}

func probeTUIVersion(baseDir string) string {
	bin := filepath.Join(baseDir, "conduit-tui")
	if _, err := os.Stat(bin); err != nil {
		found, err := exec.LookPath("conduit-tui")
		if err != nil {
			return ""
		}
		bin = found
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "--version").Output()
	if err != nil {
		return ""
	}
	fields := strings.Fields(strings.TrimSpace(string(out)))
	for _, f := range fields {
		if f != "conduit-tui" {
			return f
		}
	}
	return ""
}
