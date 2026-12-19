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
// los destacados, y recalcula la actividad.
func (d *DB) ClearConversationMessages(ctx context.Context, conversationID string, keepStarred bool) (int64, error) {
	query := "DELETE FROM messages WHERE conversation_id = ?"
	if keepStarred {
		query += " AND coalesce(is_starred, 0) = 0"
	}
	res, err := d.conn.ExecContext(ctx, query, conversationID)
	if err != nil {
		return 0, fmt.Errorf("no se pudieron borrar los mensajes: %w", err)
	}
	if err := d.RecomputeConversationActivity(ctx, conversationID); err != nil {
		return 0, err
	}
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
