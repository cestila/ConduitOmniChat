package storage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
)

// UpdateConversationState aplica cambios parciales de organización (archivado,
// silencio, fijado, no leído, TTL de desaparición) y devuelve el estado actualizado.
func (d *DB) UpdateConversationState(ctx context.Context, conversationID string, req *conduitv1.UpdateConversationStateRequest) (*conduitv1.ProtoConversation, error) {
	sets := make([]string, 0, 5)
	args := make([]any, 0, 6)
	if req.GetSetArchived() {
		sets = append(sets, "archived = ?")
		args = append(args, boolToInt(req.GetArchived()))
	}
	if req.GetSetMuted() {
		sets = append(sets, "muted_until = ?")
		args = append(args, req.GetMutedUntilUnix())
	}
	if req.GetSetPinned() {
		sets = append(sets, "pinned = ?")
		args = append(args, boolToInt(req.GetPinned()))
	}
	if req.GetSetUnreadMarked() {
		sets = append(sets, "unread_marked = ?")
		args = append(args, boolToInt(req.GetUnreadMarked()))
	}
	if req.GetSetDisappearingTtl() {
		ttl := req.GetDisappearingTtlSeconds()
		if ttl < 0 {
			ttl = 0
		}
		sets = append(sets, "disappearing_ttl = ?")
		args = append(args, ttl)
	}
	if len(sets) == 0 {
		return d.GetConversationByID(ctx, conversationID)
	}
	args = append(args, conversationID)
	res, err := d.conn.ExecContext(ctx, "UPDATE conversations SET "+strings.Join(sets, ", ")+" WHERE id = ?", args...)
	if err != nil {
		return nil, fmt.Errorf("no se pudo actualizar el estado de la conversación: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, sql.ErrNoRows
	}
	return d.GetConversationByID(ctx, conversationID)
}

// ClearConversationMessages borra los mensajes de una conversación (y sus
// adjuntos, reacciones y encuestas por FK en cascada) conservando opcionalmente
// los destacados, limpia las referencias reply_to_message_id antes de borrar,
// recalcula la actividad y elimina sólo archivos gestionados dentro de mediaDir.
func (d *DB) ClearConversationMessages(ctx context.Context, conversationID string, keepStarred bool) (int64, error) {
	tx, err := d.conn.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	filter := "conversation_id = ?"
	if keepStarred {
		filter += " AND coalesce(is_starred, 0) = 0"
	}

	rows, err := tx.QueryContext(ctx, `
		SELECT coalesce(a.local_path, ''), coalesce(a.thumbnail_path, '')
		FROM attachments a
		JOIN messages m ON m.id = a.message_id
		WHERE m.`+filter, conversationID)
	if err != nil {
		return 0, fmt.Errorf("no se pudieron consultar adjuntos: %w", err)
	}
	var paths []string
	for rows.Next() {
		var p, thumb string
		if err := rows.Scan(&p, &thumb); err == nil {
			if p != "" {
				paths = append(paths, p)
			}
			if thumb != "" {
				paths = append(paths, thumb)
			}
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return 0, err
	}
	rows.Close()

	if _, err := tx.ExecContext(ctx, `
		UPDATE messages
		SET reply_to_message_id = NULL
		WHERE reply_to_message_id IN (SELECT id FROM messages WHERE `+filter+`)`, conversationID); err != nil {
		return 0, fmt.Errorf("no se pudieron limpiar citas previas: %w", err)
	}

	res, err := tx.ExecContext(ctx, "DELETE FROM messages WHERE "+filter, conversationID)
	if err != nil {
		return 0, fmt.Errorf("no se pudieron borrar los mensajes: %w", err)
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE conversations
		SET last_message_at = coalesce(
			(SELECT max(sent_at) FROM messages WHERE conversation_id = ?),
			'1970-01-01 00:00:00'
		)
		WHERE id = ?`, conversationID, conversationID); err != nil {
		return 0, err
	}

	if err := tx.Commit(); err != nil {
		return 0, err
	}
	d.removeManagedAttachmentFiles(ctx, paths)
	n, _ := res.RowsAffected()
	return n, nil
}

// ListFolders lista las carpetas locales, opcionalmente de una cuenta.
func (d *DB) ListFolders(ctx context.Context, accountID string) ([]*conduitv1.Folder, error) {
	query := `SELECT id, provider, account_id, remote_id, title, position, filter_json FROM folders`
	args := []any{}
	if strings.TrimSpace(accountID) != "" {
		query += ` WHERE account_id = ?`
		args = append(args, accountID)
	}
	query += ` ORDER BY position ASC, title ASC`
	rows, err := d.conn.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("no se pudieron listar las carpetas: %w", err)
	}
	defer rows.Close()
	var out []*conduitv1.Folder
	for rows.Next() {
		var f conduitv1.Folder
		var pos int32
		if err := rows.Scan(&f.Id, &f.Provider, &f.AccountId, &f.RemoteId, &f.Title, &pos, &f.FilterJson); err != nil {
			return nil, err
		}
		f.Position = pos
		out = append(out, &f)
	}
	return out, nil
}

// UpsertFolder crea o actualiza una carpeta por id.
func (d *DB) UpsertFolder(ctx context.Context, f *conduitv1.Folder) error {
	if f == nil || strings.TrimSpace(f.Id) == "" {
		return errors.New("la carpeta necesita un id")
	}
	_, err := d.conn.ExecContext(ctx, `
		INSERT INTO folders (id, provider, account_id, remote_id, title, position, filter_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
		ON CONFLICT(id) DO UPDATE SET
			provider=excluded.provider,
			account_id=excluded.account_id,
			remote_id=excluded.remote_id,
			title=excluded.title,
			position=excluded.position,
			filter_json=excluded.filter_json,
			updated_at=CURRENT_TIMESTAMP`,
		f.Id, f.Provider, f.AccountId, f.RemoteId, f.Title, f.Position, f.FilterJson)
	if err != nil {
		return fmt.Errorf("no se pudo guardar la carpeta: %w", err)
	}
	return nil
}

// DeleteFolder borra una carpeta por id.
func (d *DB) DeleteFolder(ctx context.Context, id string) error {
	res, err := d.conn.ExecContext(ctx, `DELETE FROM folders WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("no se pudo borrar la carpeta: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// FindFolderByRemote busca una carpeta por (provider, account_id, remote_id).
func (d *DB) FindFolderByRemote(ctx context.Context, provider, accountID, remoteID string) (*conduitv1.Folder, error) {
	var f conduitv1.Folder
	err := d.conn.QueryRowContext(ctx, `
		SELECT id, provider, account_id, remote_id, title, position, filter_json
		FROM folders WHERE provider = ? AND account_id = ? AND remote_id = ?`,
		provider, accountID, remoteID).Scan(&f.Id, &f.Provider, &f.AccountId, &f.RemoteId, &f.Title, &f.Position, &f.FilterJson)
	if err != nil {
		return nil, err
	}
	return &f, nil
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// timeFromUnixOrZero convierte un Unix a time.Time (0 = cero).
func timeFromUnixOrZero(unix int64) time.Time {
	if unix <= 0 {
		return time.Time{}
	}
	return time.Unix(unix, 0)
}

// GetFolderByID devuelve una carpeta local por id.
func (d *DB) GetFolderByID(ctx context.Context, id string) (*conduitv1.Folder, error) {
	var f conduitv1.Folder
	err := d.conn.QueryRowContext(ctx, `
		SELECT id, provider, account_id, remote_id, title, position, filter_json
		FROM folders WHERE id = ?`, id).Scan(&f.Id, &f.Provider, &f.AccountId, &f.RemoteId, &f.Title, &f.Position, &f.FilterJson)
	if err != nil {
		return nil, err
	}
	return &f, nil
}
