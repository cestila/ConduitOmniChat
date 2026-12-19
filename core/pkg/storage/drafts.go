package storage

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
)

// EnsureDraftTable crea la tabla de borradores locales por conversación.
func (d *DB) EnsureDraftTable() error {
	_, err := d.conn.Exec(`
		CREATE TABLE IF NOT EXISTS drafts (
			conversation_id TEXT PRIMARY KEY,
			body TEXT NOT NULL DEFAULT '',
			reply_to_message_id TEXT NOT NULL DEFAULT '',
			updated_at INTEGER NOT NULL DEFAULT 0
		);`)
	return err
}

// SaveDraft guarda (o reemplaza) el borrador de una conversación. Un cuerpo
// vacío equivale a borrar el borrador.
func (d *DB) SaveDraft(ctx context.Context, conversationID, body, replyToMessageID string) error {
	conversationID = strings.TrimSpace(conversationID)
	if conversationID == "" {
		return errors.New("conversation_id obligatorio")
	}
	if strings.TrimSpace(body) == "" {
		return d.ClearDraft(ctx, conversationID)
	}
	_, err := d.conn.ExecContext(ctx, `
		INSERT INTO drafts (conversation_id, body, reply_to_message_id, updated_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(conversation_id) DO UPDATE SET
			body=excluded.body,
			reply_to_message_id=excluded.reply_to_message_id,
			updated_at=excluded.updated_at;`,
		conversationID, body, replyToMessageID, time.Now().Unix())
	return err
}

// ClearDraft elimina el borrador de una conversación.
func (d *DB) ClearDraft(ctx context.Context, conversationID string) error {
	_, err := d.conn.ExecContext(ctx, `DELETE FROM drafts WHERE conversation_id = ?`, conversationID)
	return err
}

// GetDraft devuelve el borrador de una conversación, o nil si no existe.
func (d *DB) GetDraft(ctx context.Context, conversationID string) (*domain.Draft, error) {
	var draft domain.Draft
	err := d.conn.QueryRowContext(ctx, `
		SELECT conversation_id, body, reply_to_message_id, updated_at
		FROM drafts WHERE conversation_id = ?;`, conversationID).Scan(
		&draft.ConversationID, &draft.Body, &draft.ReplyToMessageID, &draft.UpdatedAtUnix)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &draft, nil
}

// ListDrafts devuelve todos los borradores locales ordenados por fecha descendente.
func (d *DB) ListDrafts(ctx context.Context) ([]domain.Draft, error) {
	rows, err := d.conn.QueryContext(ctx, `
		SELECT conversation_id, body, reply_to_message_id, updated_at
		FROM drafts ORDER BY updated_at DESC;`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var drafts []domain.Draft
	for rows.Next() {
		var draft domain.Draft
		if err := rows.Scan(&draft.ConversationID, &draft.Body, &draft.ReplyToMessageID, &draft.UpdatedAtUnix); err != nil {
			return nil, err
		}
		drafts = append(drafts, draft)
	}
	return drafts, rows.Err()
}
