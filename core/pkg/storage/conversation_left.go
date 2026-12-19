package storage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// MarkConversationLeft marca la conversación como abandonada (se salió del grupo).
// Sólo escribe conversations.left_at: el historial, los contadores de no leídos y el
// snapshot de miembros quedan intactos, porque salir de un grupo no borra el hilo local.
// Es idempotente: una segunda llamada conserva el primer instante de salida.
func (d *DB) MarkConversationLeft(ctx context.Context, conversationID string, at time.Time) error {
	if conversationID == "" {
		return fmt.Errorf("MarkConversationLeft: conversation_id vacío")
	}
	if at.IsZero() {
		return fmt.Errorf("MarkConversationLeft: marca de tiempo vacía")
	}
	_, err := d.conn.ExecContext(ctx, `
		UPDATE conversations
		SET left_at = coalesce(left_at, ?)
		WHERE id = ?`, at.Unix(), conversationID)
	return err
}

// ConversationLeftAt indica si la conversación fue abandonada y en qué instante.
// Es el acceso de lectura de left_at: las conversaciones leídas por
// GetConversationByID/ListConversations no llevan el campo todavía en el proto, así
// que quien necesita la marca la consulta por el mismo id. Devuelve left=false con
// un instante cero cuando la conversación sigue activa y sql.ErrNoRows si no existe.
func (d *DB) ConversationLeftAt(ctx context.Context, conversationID string) (time.Time, bool, error) {
	var leftAt sql.NullInt64
	err := d.conn.QueryRowContext(ctx, `
		SELECT left_at FROM conversations WHERE id = ?`, conversationID).Scan(&leftAt)
	if err != nil {
		return time.Time{}, false, err
	}
	if !leftAt.Valid {
		return time.Time{}, false, nil
	}
	return time.Unix(leftAt.Int64, 0).UTC(), true, nil
}

// LeaveConversation marca la salida y vacía el snapshot de miembros en una sola
// transacción: si el borrado falla, la conversación no puede quedar marcada como salida
// con participantes adentro, que es un estado que ningún camino vuelve a reparar.
func (d *DB) LeaveConversation(ctx context.Context, conversationID string, at time.Time) error {
	conversationID = strings.TrimSpace(conversationID)
	if conversationID == "" {
		return errors.New("conversation id es obligatorio")
	}
	if at.IsZero() {
		at = time.Now()
	}
	tx, err := d.conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		UPDATE conversations
		SET left_at = coalesce(left_at, ?)
		WHERE id = ?`, at.Unix(), conversationID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM conversation_participants WHERE conversation_id = ?`, conversationID); err != nil {
		return err
	}
	return tx.Commit()
}

// ApplyGroupLeave marca la salida del grupo, vacía el snapshot de participantes y
// completa los metadatos que el proveedor devolvió, todo en una sola transacción:
// o quedan los tres cambios o ninguno.
func (d *DB) ApplyGroupLeave(ctx context.Context, conversationID string, at time.Time, title, description, avatarURL string) error {
	conversationID = strings.TrimSpace(conversationID)
	if conversationID == "" {
		return errors.New("conversation id es obligatorio")
	}
	if at.IsZero() {
		at = time.Now()
	}
	tx, err := d.conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `
		UPDATE conversations
		SET left_at = coalesce(left_at, ?),
		    title = CASE WHEN ? <> '' THEN ? ELSE title END,
		    description = CASE WHEN ? <> '' THEN ? ELSE description END,
		    avatar_url = CASE WHEN ? <> '' THEN ? ELSE avatar_url END
		WHERE id = ?`,
		at.Unix(), title, title, description, description, avatarURL, avatarURL, conversationID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM conversation_participants WHERE conversation_id = ?`, conversationID); err != nil {
		return err
	}
	return tx.Commit()
}

// ClearParticipants vacía el snapshot de miembros de la conversación. Es la única
// operación que deja el snapshot en cero: salir de un grupo implica que el usuario ya
// no pertenece a él. Los mensajes de la conversación no se tocan.
//
// Reusa el borrado existente para no duplicar el camino que ya respetan
// DeleteConversation y los reemplazos de snapshot.
func (d *DB) ClearParticipants(ctx context.Context, conversationID string) error {
	return d.DeleteParticipants(ctx, conversationID)
}

// RemoveParticipant borra una sola fila del snapshot, para reflejar una expulsión que
// el proveedor ya confirmó. No toca al resto de los miembros ni los mensajes, y quitar
// a alguien que ya no estaba no es un error.
func (d *DB) RemoveParticipant(ctx context.Context, conversationID, remoteID string) error {
	if conversationID == "" {
		return fmt.Errorf("RemoveParticipant: conversation_id vacío")
	}
	if remoteID == "" {
		return fmt.Errorf("RemoveParticipant: remote_id vacío")
	}
	_, err := d.conn.ExecContext(ctx, `
		DELETE FROM conversation_participants
		WHERE conversation_id = ? AND remote_id = ?`, conversationID, remoteID)
	return err
}
