package storage

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
)

// AddReaction agrega o actualiza una reacción de un remitente a un mensaje de forma idempotente.
func (d *DB) AddReaction(ctx context.Context, messageID, senderID, emoji string) error {
	messageID = strings.TrimSpace(messageID)
	senderID = strings.TrimSpace(senderID)
	emoji = strings.TrimSpace(emoji)
	if messageID == "" || senderID == "" || emoji == "" {
		return fmt.Errorf("message_id, sender_id y emoji son obligatorios")
	}

	query := `
	INSERT INTO message_reactions (message_id, sender_id, emoji, created_at)
	VALUES (?, ?, ?, CURRENT_TIMESTAMP)
	ON CONFLICT(message_id, sender_id, emoji) DO UPDATE SET created_at = CURRENT_TIMESTAMP;
	`
	_, err := d.conn.ExecContext(ctx, query, messageID, senderID, emoji)
	return err
}

// RemoveReaction elimina una reacción específica de un remitente.
func (d *DB) RemoveReaction(ctx context.Context, messageID, senderID, emoji string) error {
	query := `DELETE FROM message_reactions WHERE message_id = ? AND sender_id = ? AND emoji = ?;`
	_, err := d.conn.ExecContext(ctx, query, messageID, senderID, emoji)
	return err
}

// RemoveAllReactionsBySender elimina todas las reacciones de un remitente para un mensaje.
func (d *DB) RemoveAllReactionsBySender(ctx context.Context, messageID, senderID string) error {
	query := `DELETE FROM message_reactions WHERE message_id = ? AND sender_id = ?;`
	_, err := d.conn.ExecContext(ctx, query, messageID, senderID)
	return err
}

// ToggleReaction agrega la reacción si no existe o la remueve si ya estaba presente.
// Retorna true si fue agregada, o false si fue removida.
func (d *DB) ToggleReaction(ctx context.Context, messageID, senderID, emoji string) (bool, error) {
	messageID = strings.TrimSpace(messageID)
	senderID = strings.TrimSpace(senderID)
	emoji = strings.TrimSpace(emoji)
	if messageID == "" || senderID == "" || emoji == "" {
		return false, fmt.Errorf("message_id, sender_id y emoji son obligatorios")
	}

	var exists int
	err := d.conn.QueryRowContext(ctx,
		`SELECT 1 FROM message_reactions WHERE message_id = ? AND sender_id = ? AND emoji = ? LIMIT 1;`,
		messageID, senderID, emoji,
	).Scan(&exists)

	if err == nil && exists == 1 {
		// Ya existía: remover
		if err := d.RemoveReaction(ctx, messageID, senderID, emoji); err != nil {
			return false, err
		}
		return false, nil
	} else if err != nil && err != sql.ErrNoRows {
		return false, err
	}

	// No existía: agregar
	if err := d.AddReaction(ctx, messageID, senderID, emoji); err != nil {
		return false, err
	}
	return true, nil
}

// GetReactionsByMessageIDs agrupa y devuelve las reacciones de una lista de mensajes.
func (d *DB) GetReactionsByMessageIDs(ctx context.Context, messageIDs []string) (map[string][]domain.Reaction, error) {
	result := make(map[string][]domain.Reaction)
	if len(messageIDs) == 0 {
		return result, nil
	}

	placeholders := make([]string, len(messageIDs))
	args := make([]any, len(messageIDs))
	for i, id := range messageIDs {
		placeholders[i] = "?"
		args[i] = id
	}

	query := fmt.Sprintf(`
		SELECT message_id, emoji, count(*) AS cnt, group_concat(sender_id, ',') AS senders
		FROM message_reactions
		WHERE message_id IN (%s)
		GROUP BY message_id, emoji
		ORDER BY min(created_at) ASC;
	`, strings.Join(placeholders, ","))

	rows, err := d.conn.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("error consultando reacciones: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var msgID, emoji, sendersConcat string
		var count int
		if err := rows.Scan(&msgID, &emoji, &count, &sendersConcat); err != nil {
			return nil, err
		}

		var senders []string
		includesMe := false
		if sendersConcat != "" {
			parts := strings.Split(sendersConcat, ",")
			for _, p := range parts {
				p = strings.TrimSpace(p)
				if p != "" {
					senders = append(senders, p)
					if p == "me" || p == "YO" {
						includesMe = true
					}
				}
			}
		}

		result[msgID] = append(result[msgID], domain.Reaction{
			Emoji:      emoji,
			Count:      count,
			Senders:    senders,
			IncludesMe: includesMe,
		})
	}

	return result, nil
}

func reactionIsAllDigits(s string) bool {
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

func reactionDigits(raw string) string {
	s := strings.TrimSpace(raw)
	if idx := strings.IndexByte(s, '@'); idx > 0 {
		s = s[:idx]
	}
	if idx := strings.IndexByte(s, ':'); idx > 0 {
		s = s[:idx]
	}
	if len(s) > 1 && (s[0] == 'u' || s[0] == 'U') && reactionIsAllDigits(s[1:]) {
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

func isRawReactionSenderLabel(label, rawID string) bool {
	l := strings.TrimSpace(label)
	if l == "" {
		return true
	}
	if l == strings.TrimSpace(rawID) {
		return true
	}
	if strings.Contains(l, "@lid") || strings.Contains(l, "@s.whatsapp.net") || strings.Contains(l, "@g.us") {
		return true
	}
	if len(l) > 1 && (l[0] == 'u' || l[0] == 'U') && reactionIsAllDigits(l[1:]) {
		return true
	}
	return reactionDigits(l) != "" && len(reactionDigits(l)) >= 7
}

func reactionSenderCandidates(raw string) (remoteIDs []string, phones []string) {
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
		if reactionIsAllDigits(user) && len(user) >= 7 {
			addPhone("+" + user)
			addID(user + "@s.whatsapp.net")
		}
	} else if len(trimmed) > 1 && (trimmed[0] == 'u' || trimmed[0] == 'U') && reactionIsAllDigits(trimmed[1:]) {
		addID("u" + trimmed[1:])
		addID(trimmed[1:])
	} else if d := reactionDigits(trimmed); len(d) >= 7 {
		addPhone("+" + d)
		addID(d)
		addID(d + "@s.whatsapp.net")
		addID("u" + d)
	}
	return remoteIDs, phones
}

// EnrichReactionSenders reemplaza IDs crudos (JID, LID, sufijo de dispositivo
// :NN, u<id>, "me"/"YO") en Reaction.Senders por nombres de contacto o
// participantes del grupo, sin modificar el sender_id guardado en DB.
func (d *DB) EnrichReactionSenders(ctx context.Context, conversationID, provider string, reactions []domain.Reaction) []domain.Reaction {
	if len(reactions) == 0 {
		return reactions
	}
	participantNames := map[string]string{}
	if conversationID != "" {
		if parts, err := d.ListParticipants(ctx, conversationID); err == nil {
			for _, p := range parts {
				name := strings.TrimSpace(p.DisplayName)
				if isRawReactionSenderLabel(name, p.RemoteID) {
					continue
				}
				ids, _ := reactionSenderCandidates(p.RemoteID)
				for _, key := range ids {
					if participantNames[key] == "" {
						participantNames[key] = name
					}
				}
			}
		}
	}
	resolveOne := func(raw string) string {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return trimmed
		}
		if strings.EqualFold(trimmed, "me") || strings.EqualFold(trimmed, "YO") {
			return "Tú"
		}
		if !isRawReactionSenderLabel(trimmed, trimmed) {
			return trimmed
		}
		remoteIDs, phones := reactionSenderCandidates(trimmed)
		for _, rid := range remoteIDs {
			var ch *domain.ContactChannel
			if provider != "" {
				ch, _ = d.GetChannelByProviderAndRemoteID(ctx, provider, rid)
			}
			if ch == nil {
				ch, _ = d.FindChannelByRemoteIDAcrossProviders(ctx, rid)
			}
			if ch != nil && ch.ContactID != "" {
				if c, err := d.GetContactByID(ctx, ch.ContactID); err == nil && c != nil {
					if name := strings.TrimSpace(c.DisplayName); !isRawReactionSenderLabel(name, rid) {
						return name
					}
				}
			}
		}
		for _, phone := range phones {
			if c, err := d.FindContactByPhone(ctx, phone); err == nil && c != nil {
				if name := strings.TrimSpace(c.DisplayName); !isRawReactionSenderLabel(name, phone) {
					return name
				}
			}
		}
		for _, key := range remoteIDs {
			if pName := participantNames[key]; pName != "" {
				return pName
			}
		}
		return trimmed
	}

	out := make([]domain.Reaction, len(reactions))
	for i, r := range reactions {
		enriched := make([]string, 0, len(r.Senders))
		for _, s := range r.Senders {
			enriched = append(enriched, resolveOne(s))
		}
		r.Senders = enriched
		out[i] = r
	}
	return out
}

// FindMessageByID busca un mensaje por su identificador local primario.
func (d *DB) FindMessageByID(ctx context.Context, id string) (*domain.Message, error) {
	query := `
		SELECT id, conversation_id, channel_id, remote_message_id, sender_type, coalesce(body, ''),
		       content_type, status, sent_at, coalesce(reply_to_message_id, ''), coalesce(metadata, ''), coalesce(sender_remote_id, '')
		FROM messages
		WHERE id = ? LIMIT 1;
	`
	var m domain.Message
	var replyTo, metaStr string
	var sentAtRaw any
	err := d.conn.QueryRowContext(ctx, query, id).Scan(
		&m.ID, &m.ConversationID, &m.ChannelID, &m.RemoteMessageID,
		&m.SenderType, &m.Body, &m.ContentType, &m.Status, &sentAtRaw, &replyTo, &metaStr, &m.SenderRemoteID,
	)
	if err != nil {
		return nil, err
	}
	if replyTo != "" {
		m.ReplyToMessageID = &replyTo
	}
	if t, ok := sentAtRaw.(time.Time); ok {
		m.SentAt = t
	}
	m.Metadata = metaStr
	if metaStr != "" {
		if strings.Contains(metaStr, `"question"`) {
			var p domain.Poll
			if err := json.Unmarshal([]byte(metaStr), &p); err == nil && p.Question != "" {
				m.Poll = &p
			}
		}
		if strings.Contains(metaStr, `"button_rows"`) {
			var bObj struct {
				ButtonRows []domain.ButtonRow `json:"button_rows"`
			}
			if err := json.Unmarshal([]byte(metaStr), &bObj); err == nil && len(bObj.ButtonRows) > 0 {
				m.ButtonRows = bObj.ButtonRows
			}
		}
		var metaFields struct {
			IsEdited         bool                  `json:"is_edited"`
			EditedAtUnix     int64                 `json:"edited_at_unix"`
			IsPinned         bool                  `json:"is_pinned"`
			IsForwarded      bool                  `json:"is_forwarded"`
			ForwardedFrom    string                `json:"forwarded_from"`
			Location         *domain.Location      `json:"location"`
			SharedContact    *domain.SharedContact `json:"shared_contact"`
			TextEntities     []domain.TextEntity   `json:"text_entities"`
			CallEventSummary string                `json:"call_event_summary"`
			CallEventState   string                `json:"call_event_state"`
			Event            *domain.EventInfo     `json:"event"`
			AlbumID          string                `json:"album_id"`
			ViewOnce         bool                  `json:"view_once"`
			HasSpoiler       bool                  `json:"has_spoiler"`
			ExpiresAtUnix    int64                 `json:"expires_at_unix"`
		}
		if err := json.Unmarshal([]byte(metaStr), &metaFields); err == nil {
			m.IsEdited = metaFields.IsEdited
			if metaFields.EditedAtUnix > 0 {
				t := time.Unix(metaFields.EditedAtUnix, 0)
				m.EditedAt = &t
			}
			m.IsPinned = metaFields.IsPinned
			m.IsForwarded = metaFields.IsForwarded
			m.ForwardedFrom = metaFields.ForwardedFrom
			m.Location = metaFields.Location
			m.SharedContact = metaFields.SharedContact
			m.TextEntities = metaFields.TextEntities
			m.CallEventSummary = metaFields.CallEventSummary
			m.CallEventState = metaFields.CallEventState
			m.Event = metaFields.Event
			m.AlbumID = metaFields.AlbumID
			m.ViewOnce = metaFields.ViewOnce
			m.HasSpoiler = metaFields.HasSpoiler
			if metaFields.ExpiresAtUnix > 0 {
				t := time.Unix(metaFields.ExpiresAtUnix, 0)
				m.ExpiresAt = &t
			}
		}
	}
	if polls, pErr := d.GetPollsByMessageIDs(ctx, []string{m.ID}); pErr == nil && polls[m.ID] != nil {
		m.Poll = PollProtoToDomain(polls[m.ID])
	}
	return &m, nil
}

// FindMessageByRemoteID busca un mensaje por su channel_id y remote_message_id.
// Si channelID es vacío, busca el mensaje únicamente por remote_message_id.
func (d *DB) FindMessageByRemoteID(ctx context.Context, channelID, remoteMessageID string) (*domain.Message, error) {
	var query string
	var args []any
	if channelID != "" {
		query = `
			SELECT id, conversation_id, channel_id, remote_message_id, sender_type, coalesce(body, ''),
			       content_type, status, sent_at, coalesce(reply_to_message_id, ''), coalesce(metadata, ''), coalesce(sender_remote_id, '')
			FROM messages
			WHERE channel_id = ? AND remote_message_id = ? LIMIT 1;
		`
		args = []any{channelID, remoteMessageID}
	} else {
		query = `
			SELECT id, conversation_id, channel_id, remote_message_id, sender_type, coalesce(body, ''),
			       content_type, status, sent_at, coalesce(reply_to_message_id, ''), coalesce(metadata, ''), coalesce(sender_remote_id, '')
			FROM messages
			WHERE remote_message_id = ? LIMIT 1;
		`
		args = []any{remoteMessageID}
	}
	var m domain.Message
	var replyTo, metaStr string
	var sentAtRaw any
	err := d.conn.QueryRowContext(ctx, query, args...).Scan(
		&m.ID, &m.ConversationID, &m.ChannelID, &m.RemoteMessageID,
		&m.SenderType, &m.Body, &m.ContentType, &m.Status, &sentAtRaw, &replyTo, &metaStr, &m.SenderRemoteID,
	)
	if err != nil {
		return nil, err
	}
	if replyTo != "" {
		m.ReplyToMessageID = &replyTo
	}
	if t, ok := sentAtRaw.(time.Time); ok {
		m.SentAt = t
	}
	m.Metadata = metaStr
	if metaStr != "" {
		if strings.Contains(metaStr, `"question"`) {
			var p domain.Poll
			if err := json.Unmarshal([]byte(metaStr), &p); err == nil && p.Question != "" {
				m.Poll = &p
			}
		}
		if strings.Contains(metaStr, `"button_rows"`) {
			var bObj struct {
				ButtonRows []domain.ButtonRow `json:"button_rows"`
			}
			if err := json.Unmarshal([]byte(metaStr), &bObj); err == nil && len(bObj.ButtonRows) > 0 {
				m.ButtonRows = bObj.ButtonRows
			}
		}
		var metaFields struct {
			IsEdited         bool                  `json:"is_edited"`
			EditedAtUnix     int64                 `json:"edited_at_unix"`
			IsPinned         bool                  `json:"is_pinned"`
			IsForwarded      bool                  `json:"is_forwarded"`
			ForwardedFrom    string                `json:"forwarded_from"`
			Location         *domain.Location      `json:"location"`
			SharedContact    *domain.SharedContact `json:"shared_contact"`
			TextEntities     []domain.TextEntity   `json:"text_entities"`
			CallEventSummary string                `json:"call_event_summary"`
			CallEventState   string                `json:"call_event_state"`
			Event            *domain.EventInfo     `json:"event"`
			AlbumID          string                `json:"album_id"`
			ViewOnce         bool                  `json:"view_once"`
			HasSpoiler       bool                  `json:"has_spoiler"`
			ExpiresAtUnix    int64                 `json:"expires_at_unix"`
		}
		if err := json.Unmarshal([]byte(metaStr), &metaFields); err == nil {
			m.IsEdited = metaFields.IsEdited
			if metaFields.EditedAtUnix > 0 {
				t := time.Unix(metaFields.EditedAtUnix, 0)
				m.EditedAt = &t
			}
			m.IsPinned = metaFields.IsPinned
			m.IsForwarded = metaFields.IsForwarded
			m.ForwardedFrom = metaFields.ForwardedFrom
			m.Location = metaFields.Location
			m.SharedContact = metaFields.SharedContact
			m.TextEntities = metaFields.TextEntities
			m.CallEventSummary = metaFields.CallEventSummary
			m.CallEventState = metaFields.CallEventState
			m.Event = metaFields.Event
			m.AlbumID = metaFields.AlbumID
			m.ViewOnce = metaFields.ViewOnce
			m.HasSpoiler = metaFields.HasSpoiler
			if metaFields.ExpiresAtUnix > 0 {
				t := time.Unix(metaFields.ExpiresAtUnix, 0)
				m.ExpiresAt = &t
			}
		}
	}
	if polls, pErr := d.GetPollsByMessageIDs(ctx, []string{m.ID}); pErr == nil && polls[m.ID] != nil {
		m.Poll = PollProtoToDomain(polls[m.ID])
	}
	return &m, nil
}

// FindMessageIDByRemoteID retorna el id local dado el channel_id y remote_message_id.
func (d *DB) FindMessageIDByRemoteID(ctx context.Context, channelID, remoteMessageID string) (string, error) {
	var id string
	err := d.conn.QueryRowContext(ctx,
		`SELECT id FROM messages WHERE channel_id = ? AND remote_message_id = ? LIMIT 1;`,
		channelID, remoteMessageID,
	).Scan(&id)
	return id, err
}
