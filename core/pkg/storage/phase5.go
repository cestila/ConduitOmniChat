package storage

import (
	"context"
	"database/sql"
	"errors"
)

// ScheduledMessage es un envío pendiente guardado por el scheduler de conduitd.
type ScheduledMessage struct {
	ID             string
	ConversationID string
	Body           string
	ScheduleAtUnix int64
	Silent         bool
	RequestJSON    string
	Attempts       int
	LastError      string
	CreatedAt      int64
}

// SaveScheduledMessage persiste un envío programado.
func (d *DB) SaveScheduledMessage(ctx context.Context, m *ScheduledMessage) error {
	_, err := d.conn.ExecContext(ctx, `
		INSERT INTO scheduled_messages (id, conversation_id, body, schedule_at_unix, silent, request_json, attempts, last_error, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			conversation_id=excluded.conversation_id,
			body=excluded.body,
			schedule_at_unix=excluded.schedule_at_unix,
			silent=excluded.silent,
			request_json=excluded.request_json,
			attempts=excluded.attempts,
			last_error=excluded.last_error
	`, m.ID, m.ConversationID, m.Body, m.ScheduleAtUnix, m.Silent, m.RequestJSON, m.Attempts, m.LastError, m.CreatedAt)
	return err
}

// ListScheduledMessages lista los envíos programados, opcionalmente por conversación.
func (d *DB) ListScheduledMessages(ctx context.Context, conversationID string) ([]ScheduledMessage, error) {
	query := `SELECT id, conversation_id, body, schedule_at_unix, silent, request_json, attempts, last_error, created_at FROM scheduled_messages`
	args := []any{}
	if conversationID != "" {
		query += ` WHERE conversation_id = ?`
		args = append(args, conversationID)
	}
	query += ` ORDER BY schedule_at_unix ASC`
	rows, err := d.conn.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ScheduledMessage
	for rows.Next() {
		var m ScheduledMessage
		if err := rows.Scan(&m.ID, &m.ConversationID, &m.Body, &m.ScheduleAtUnix, &m.Silent, &m.RequestJSON, &m.Attempts, &m.LastError, &m.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// DueScheduledMessages devuelve los envíos con hora <= now.
func (d *DB) DueScheduledMessages(ctx context.Context, nowUnix int64) ([]ScheduledMessage, error) {
	rows, err := d.conn.QueryContext(ctx, `
		SELECT id, conversation_id, body, schedule_at_unix, silent, request_json, attempts, last_error, created_at
		FROM scheduled_messages WHERE schedule_at_unix <= ? ORDER BY schedule_at_unix ASC`, nowUnix)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ScheduledMessage
	for rows.Next() {
		var m ScheduledMessage
		if err := rows.Scan(&m.ID, &m.ConversationID, &m.Body, &m.ScheduleAtUnix, &m.Silent, &m.RequestJSON, &m.Attempts, &m.LastError, &m.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// DeleteScheduledMessage elimina un envío programado; inexistente devuelve sql.ErrNoRows.
func (d *DB) DeleteScheduledMessage(ctx context.Context, id string) error {
	res, err := d.conn.ExecContext(ctx, `DELETE FROM scheduled_messages WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// MarkScheduledAttempt registra un intento fallido y elimina la fila si agotó reintentos.
func (d *DB) MarkScheduledAttempt(ctx context.Context, id string, attempts int, lastError string, drop bool) error {
	if drop {
		_, err := d.conn.ExecContext(ctx, `DELETE FROM scheduled_messages WHERE id = ?`, id)
		return err
	}
	_, err := d.conn.ExecContext(ctx, `UPDATE scheduled_messages SET attempts = ?, last_error = ? WHERE id = ?`, attempts, lastError, id)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	return err
}
