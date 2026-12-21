package storage

import (
	"context"
	"strings"
)

// OutgoingStatusUpdate es un mensaje saliente que pasó a leído.
type OutgoingStatusUpdate struct {
	MessageID       string
	ConversationID  string
	RemoteMessageID string
}

// MarkOutgoingReadUpTo marca como leídos los mensajes salientes propios del chat
// indicado (proveedor + remote_id) cuyo id remoto numérico es <= maxRemoteID:
// es lo que informa Telegram en updates.readHistoryOutbox / readChannelOutbox (B20).
// Exige remoteChatID para no propagar la lectura a otros chats del mismo proveedor.
func (d *DB) MarkOutgoingReadUpTo(ctx context.Context, provider, remoteChatID string, maxRemoteID int) ([]OutgoingStatusUpdate, error) {
	remoteChatID = strings.TrimSpace(remoteChatID)
	if maxRemoteID <= 0 || remoteChatID == "" {
		return nil, nil
	}
	rows, err := d.conn.QueryContext(ctx, `
		SELECT m.id, m.conversation_id, m.remote_message_id
		FROM messages m
		JOIN contact_channels cc ON cc.id = m.channel_id
		WHERE lower(cc.provider) = lower(?)
		  AND cc.remote_id = ?
		  AND m.sender_type = 'me'
		  AND m.status != 'read'
		  AND m.remote_message_id GLOB '[0-9]*'
		  AND CAST(m.remote_message_id AS INTEGER) > 0
		  AND CAST(m.remote_message_id AS INTEGER) <= ?;`, strings.TrimSpace(provider), remoteChatID, maxRemoteID)
	if err != nil {
		return nil, err
	}
	var updates []OutgoingStatusUpdate
	for rows.Next() {
		var u OutgoingStatusUpdate
		if err := rows.Scan(&u.MessageID, &u.ConversationID, &u.RemoteMessageID); err != nil {
			rows.Close()
			return nil, err
		}
		updates = append(updates, u)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, u := range updates {
		if _, err := d.conn.ExecContext(ctx, `UPDATE messages SET status = 'read' WHERE id = ?`, u.MessageID); err != nil {
			return updates, err
		}
	}
	return updates, nil
}

// ConversationIDByChannelID devuelve la conversación cuyo canal activo es el dado.
func (d *DB) ConversationIDByChannelID(ctx context.Context, channelID string) string {
	var convID string
	_ = d.conn.QueryRowContext(ctx, `SELECT id FROM conversations WHERE active_channel_id = ? LIMIT 1`, channelID).Scan(&convID)
	return convID
}
