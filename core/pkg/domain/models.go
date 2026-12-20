package domain

import (
	"time"
)

// Provider representa una plataforma de mensajería integrada.
type Provider string

const (
	ProviderWhatsApp Provider = "whatsapp"
	ProviderTelegram Provider = "telegram"
	ProviderDiscord  Provider = "discord"
	ProviderSlack    Provider = "slack"
	ProviderGmail    Provider = "gmail"
)

// Contact representa una identidad humana unificada.
type Contact struct {
	ID          string           `json:"id"`
	DisplayName string           `json:"display_name"`
	AvatarURL   string           `json:"avatar_url,omitempty"`
	Email       string           `json:"email,omitempty"` // Identidad canónica normalizada (minúsculas)
	Phone       string           `json:"phone,omitempty"` // Identidad canónica normalizada (E.164)
	NameLocked  bool             `json:"name_locked,omitempty"`
	Channels    []ContactChannel `json:"channels,omitempty"`
	CreatedAt   time.Time        `json:"created_at"`
	UpdatedAt   time.Time        `json:"updated_at"`
}

// ContactChannel representa un punto de contacto en una plataforma concreta.
type ContactChannel struct {
	ID              string   `json:"id"`
	ContactID       string   `json:"contact_id"`
	Provider        Provider `json:"provider"`
	AccountID       string   `json:"account_id,omitempty"`
	RemoteID        string   `json:"remote_id"` // E.164 phone, TG user_id, Discord snowflake, email
	Handle          string   `json:"handle,omitempty"`
	IsPreferred     bool     `json:"is_preferred"`
	ServerID        string   `json:"server_id,omitempty"`
	ParentChannelID string   `json:"parent_channel_id,omitempty"`
	ChannelType     string   `json:"channel_type,omitempty"`
	Metadata        string   `json:"metadata,omitempty"` // JSON string
}

// Conversation representa un hilo o chat (1 a 1, grupo, o canal de servidor).
type Conversation struct {
	ID              string    `json:"id"`
	ContactID       *string   `json:"contact_id,omitempty"` // NULL si es grupo no vinculado
	IsGroup         bool      `json:"is_group"`
	Title           string    `json:"title"`
	LastMessageAt   time.Time `json:"last_message_at"`
	ActiveChannelID *string   `json:"active_channel_id,omitempty"` // Canal activo (sticky)
	ServerID        string    `json:"server_id,omitempty"`
	ServerName      string    `json:"server_name,omitempty"`
	ParentChannelID string    `json:"parent_channel_id,omitempty"`
	ChannelType     string    `json:"channel_type,omitempty"`
	AvatarURL       string    `json:"avatar_url,omitempty"`
	Position        int       `json:"position,omitempty"`    // Orden en que el servidor publica el canal
	Description     string    `json:"description,omitempty"` // Descripción o tema del grupo
	// LeftAt marca el momento en que se salió del grupo (nil = todavía se participa).
	// Sólo lo escribe storage.MarkConversationLeft: un re-sync de la conversación no lo toca.
	LeftAt *time.Time `json:"left_at,omitempty"`
}

// Roles de un participante de grupo. Se guardan como texto para que un proveedor
// pueda reportar un valor nuevo sin romper la lectura.
const (
	RoleOwner   = "owner"
	RoleAdmin   = "admin"
	RoleMember  = "member"
	RoleUnknown = "unknown"
)

// GroupParticipant es un miembro de una conversación grupal tal como lo reporta
// el proveedor. Se persiste como snapshot: el refresco reemplaza el conjunto entero.
type GroupParticipant struct {
	ConversationID string    `json:"conversation_id"`
	RemoteID       string    `json:"remote_id"`            // Id del usuario en el proveedor
	ContactID      string    `json:"contact_id,omitempty"` // Contacto unificado vinculado, vacío si no se resolvió
	Provider       string    `json:"provider,omitempty"`
	AccountID      string    `json:"account_id,omitempty"`
	ChannelID      string    `json:"channel_id,omitempty"` // Canal 1:1 resuelto para iniciar chat
	DisplayName    string    `json:"display_name,omitempty"`
	Phone          string    `json:"phone,omitempty"`
	Handle         string    `json:"handle,omitempty"`
	AvatarURL      string    `json:"avatar_url,omitempty"`
	Role           string    `json:"role"`              // owner | admin | member | unknown
	IsSelf         bool      `json:"is_self,omitempty"` // Es la cuenta propia del panel
	UpdatedAt      time.Time `json:"updated_at"`
}

// GroupMeta son los metadatos de un grupo que vive en la propia conversación.
type GroupMeta struct {
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	AvatarURL   string `json:"avatar_url,omitempty"`
}

// SenderType define el origen del mensaje.
type SenderType string

const (
	SenderMe      SenderType = "me"
	SenderContact SenderType = "contact"
	SenderBot     SenderType = "bot"
	SenderSystem  SenderType = "system"
)

// ContentType define el tipo de contenido del mensaje.
type ContentType string

const (
	ContentTypeText     ContentType = "text"
	ContentTypeImage    ContentType = "image"
	ContentTypeAudio    ContentType = "audio"
	ContentTypeVideo    ContentType = "video"
	ContentTypeDocument ContentType = "document"
	ContentTypeSystem   ContentType = "system"
	ContentTypePoll     ContentType = "poll"
)

// MessageStatus define el ciclo de vida de entrega de un mensaje.
type MessageStatus string

const (
	StatusPending   MessageStatus = "pending"
	StatusSent      MessageStatus = "sent"
	StatusDelivered MessageStatus = "delivered"
	StatusRead      MessageStatus = "read"
	StatusFailed    MessageStatus = "failed"
)

// Message representa un mensaje normalizado independientemente del proveedor.
// TextEntity es un rango de formato sobre el cuerpo del mensaje.
type TextEntity struct {
	Kind     string `json:"kind"`
	Offset   int    `json:"offset"`
	Length   int    `json:"length"`
	URL      string `json:"url,omitempty"`
	Mention  string `json:"mention,omitempty"`
	UserID   string `json:"user_id,omitempty"`
	Language string `json:"language,omitempty"`
}

type Message struct {
	ID               string         `json:"id"`
	ConversationID   string         `json:"conversation_id"`
	ChannelID        string         `json:"channel_id"`
	RemoteMessageID  string         `json:"remote_message_id"`
	SenderType       SenderType     `json:"sender_type"`
	SenderRemoteID   string         `json:"sender_remote_id,omitempty"` // Remitente remoto (participante en grupos)
	IsForwarded      bool           `json:"is_forwarded,omitempty"`     // Reenviado (etiqueta en la GUI)
	ForwardedFrom    string         `json:"forwarded_from,omitempty"`   // Autor original si se conoce
	Body             string         `json:"body"`
	ContentType      ContentType    `json:"content_type"`
	Status           MessageStatus  `json:"status"`
	SentAt           time.Time      `json:"sent_at"`
	ReceivedAt       time.Time      `json:"received_at"`
	ReplyToMessageID *string        `json:"reply_to_message_id,omitempty"`
	ReplyToSender    string         `json:"reply_to_sender,omitempty"`
	ReplyToBody      string         `json:"reply_to_body,omitempty"`
	Reactions        []Reaction     `json:"reactions,omitempty"`
	Poll             *Poll          `json:"poll,omitempty"`
	ButtonRows       []ButtonRow    `json:"button_rows,omitempty"`
	IsEdited         bool           `json:"is_edited"`
	EditedAt         *time.Time     `json:"edited_at,omitempty"`
	IsPinned         bool           `json:"is_pinned"`
	Location         *Location      `json:"location,omitempty"`
	SharedContact    *SharedContact `json:"shared_contact,omitempty"`
	TextEntities     []TextEntity   `json:"text_entities,omitempty"` // Formato enriquecido
	AlbumID          string         `json:"album_id,omitempty"`      // Álbum que agrupa varios mensajes
	ViewOnce         bool           `json:"view_once,omitempty"`     // Una sola visualización
	HasSpoiler       bool           `json:"has_spoiler,omitempty"`   // Multimedia con spoiler
	ExpiresAt        *time.Time     `json:"expires_at,omitempty"`    // TTL del mensaje
	Metadata         string         `json:"metadata,omitempty"`      // JSON string
	CallEventSummary string         `json:"call_event_summary,omitempty"`
	CallEventState   string         `json:"call_event_state,omitempty"`
	Event            *EventInfo     `json:"event,omitempty"`
	Attachments      []Attachment   `json:"attachments,omitempty"`
}

// EventInfo describe un evento de grupo (creación, horario, ubicación y RSVP).
type EventInfo struct {
	ID           string  `json:"id,omitempty"`
	Name         string  `json:"name"`
	Description  string  `json:"description,omitempty"`
	StartAtUnix  int64   `json:"start_at_unix,omitempty"`
	EndAtUnix    int64   `json:"end_at_unix,omitempty"`
	LocationName string  `json:"location_name,omitempty"`
	Latitude     float64 `json:"latitude,omitempty"`
	Longitude    float64 `json:"longitude,omitempty"`
	JoinLink     string  `json:"join_link,omitempty"`
	IsCanceled   bool    `json:"is_canceled,omitempty"`
	RsvpResponse string  `json:"rsvp_response,omitempty"`
}

// Location representa una geolocalización compartida.
type Location struct {
	Latitude  float64 `json:"latitude"`
	Longitude float64 `json:"longitude"`
	Title     string  `json:"title,omitempty"`
	Address   string  `json:"address,omitempty"`
}

// SharedContact representa un contacto o vCard compartido.
type SharedContact struct {
	DisplayName string `json:"display_name"`
	PhoneNumber string `json:"phone_number"`
	Vcard       string `json:"vcard,omitempty"`
}

// Button representa un botón interactivo adjunto a un mensaje.
type Button struct {
	ID   string `json:"id"`
	Text string `json:"text"`
	Type string `json:"type"` // "callback", "url", "quick_reply"
	URL  string `json:"url,omitempty"`
}

// ButtonRow representa una fila de botones interactivos.
type ButtonRow struct {
	Buttons []Button `json:"buttons"`
}

// PollOption representa una opción dentro de una encuesta.
type PollOption struct {
	ID        string   `json:"id"`
	Text      string   `json:"text"`
	VoteCount int      `json:"vote_count"`
	Voters    []string `json:"voters,omitempty"`
	Chosen    bool     `json:"chosen"`
	RawID     []byte   `json:"raw_id,omitempty"`
	MediaRef  string   `json:"media_ref,omitempty"`
}

// Poll representa una encuesta unificada.
type Poll struct {
	Question              string       `json:"question"`
	Options               []PollOption `json:"options"`
	SelectableCount       int          `json:"selectable_count"` // 1 = opción única, >1 = múltiple
	IsClosed              bool         `json:"is_closed"`
	TotalVotes            int          `json:"total_votes"`
	IsQuiz                bool         `json:"is_quiz"`
	PollID                string       `json:"poll_id,omitempty"`
	IsAnonymous           bool         `json:"is_anonymous,omitempty"`
	AllowMultiple         bool         `json:"allow_multiple,omitempty"`
	AllowRetract          bool         `json:"allow_retract,omitempty"`
	HideResultsUntilClose bool         `json:"hide_results_until_close,omitempty"`
	ShuffleOptions        bool         `json:"shuffle_options,omitempty"`
	CorrectOptionIDs      []string     `json:"correct_option_ids,omitempty"`
	Explanation           string       `json:"explanation,omitempty"`
	CloseAtUnix           int64        `json:"close_at_unix,omitempty"`
	CreatorIsMe           bool         `json:"creator_is_me,omitempty"`
}

// Reaction representa una reacción con emoji agregada a un mensaje.
type Reaction struct {
	Emoji      string   `json:"emoji"`
	Count      int      `json:"count"`
	Senders    []string `json:"senders,omitempty"`
	IncludesMe bool     `json:"includes_me"`
}

// DownloadStatus define el estado de descarga de un archivo multimedia.
type DownloadStatus string

const (
	MediaRemoteOnly  DownloadStatus = "remote_only"
	MediaDownloading DownloadStatus = "downloading"
	MediaCached      DownloadStatus = "cached"
	MediaFailed      DownloadStatus = "failed"
)

// Attachment representa un adjunto o archivo multimedia.
type Attachment struct {
	ID              string         `json:"id"`
	MessageID       string         `json:"message_id"`
	FileName        string         `json:"file_name"`
	MimeType        string         `json:"mime_type"`
	FileSize        int64          `json:"file_size"`
	LocalPath       *string        `json:"local_path,omitempty"`
	DownloadStatus  DownloadStatus `json:"download_status"`
	Checksum        string         `json:"checksum,omitempty"`
	RemoteRef       string         `json:"-"` // receta opaca del plugin; nunca se expone a clientes
	ExpiresAt       *time.Time     `json:"expires_at,omitempty"`
	Width           int            `json:"width,omitempty"`
	Height          int            `json:"height,omitempty"`
	DurationSeconds int            `json:"duration_seconds,omitempty"`
	Waveform        []int          `json:"waveform,omitempty"`
	IsVoice         bool           `json:"is_voice,omitempty"`
	IsAnimated      bool           `json:"is_animated,omitempty"`
	ThumbnailPath   string         `json:"thumbnail_path,omitempty"`
	ViewOnce        bool           `json:"view_once,omitempty"`
	HasSpoiler      bool           `json:"has_spoiler,omitempty"`
	AlbumID         string         `json:"album_id,omitempty"`
}

// Draft es un borrador local de mensaje por conversación.
type Draft struct {
	ConversationID   string `json:"conversation_id"`
	Body             string `json:"body"`
	ReplyToMessageID string `json:"reply_to_message_id,omitempty"`
	UpdatedAtUnix    int64  `json:"updated_at_unix"`
}

// StatusUpdate es un estado/historia de solo lectura capturado del proveedor.
type StatusUpdate struct {
	ID              string `json:"id"`
	Provider        string `json:"provider"`
	AccountID       string `json:"account_id,omitempty"`
	RemoteJID       string `json:"remote_jid"`
	SenderName      string `json:"sender_name"`
	AvatarURL       string `json:"avatar_url,omitempty"`
	Text            string `json:"text,omitempty"`
	ContentType     string `json:"content_type"`
	MediaPath       string `json:"media_path,omitempty"`
	BackgroundColor string `json:"background_color,omitempty"`
	PostedAtUnix    int64  `json:"posted_at_unix"`
	ExpiresAtUnix   int64  `json:"expires_at_unix,omitempty"`
	Viewed          bool   `json:"viewed,omitempty"`
	IsOwn           bool   `json:"is_own,omitempty"`
}
