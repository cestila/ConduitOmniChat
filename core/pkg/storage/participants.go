package storage

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
)

// participantRoleOrder ordena por jerarquía de rol y después por nombre, para que
// la lista de miembros sea estable entre refrescos.
const participantRoleOrder = `CASE role
	WHEN 'owner' THEN 0
	WHEN 'admin' THEN 1
	WHEN 'member' THEN 2
	ELSE 3
END`

// ReplaceParticipants guarda el snapshot completo de miembros de una conversación.
// El borrado y la inserción comparten transacción: un refresco con la lista vacía
// limpia la lista anterior en lugar de dejar miembros que ya no están.
// Un proveedor que repite un miembro no invalida el snapshot: se conserva la primera
// aparición, porque duplicar no aporta información y abortar dejaría el panel viejo
// para siempre.
func (d *DB) ReplaceParticipants(ctx context.Context, conversationID string, participants []domain.GroupParticipant) error {
	if conversationID == "" {
		return fmt.Errorf("ReplaceParticipants: conversation_id vacío")
	}
	seen := make(map[string]struct{}, len(participants))
	deduped := make([]domain.GroupParticipant, 0, len(participants))
	for i, p := range participants {
		if strings.TrimSpace(p.RemoteID) == "" {
			return fmt.Errorf("ReplaceParticipants: participante %d sin remote_id", i)
		}
		if _, exists := seen[p.RemoteID]; exists {
			continue
		}
		seen[p.RemoteID] = struct{}{}
		deduped = append(deduped, p)
	}

	tx, err := d.conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `DELETE FROM conversation_participants WHERE conversation_id = ?`, conversationID); err != nil {
		return err
	}

	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO conversation_participants (
			conversation_id, remote_id, contact_id, provider, account_id, channel_id,
			display_name, phone, handle, avatar_url, role, is_self, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
	`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	for _, p := range deduped {
		role := p.Role
		if role == "" {
			role = domain.RoleUnknown
		}
		if _, err := stmt.ExecContext(ctx,
			conversationID, p.RemoteID, p.ContactID, p.Provider, p.AccountID, p.ChannelID,
			p.DisplayName, p.Phone, p.Handle, p.AvatarURL, role, p.IsSelf,
		); err != nil {
			return err
		}
	}

	return tx.Commit()
}

// ListParticipants devuelve los miembros guardados de una conversación, ordenados
// por jerarquía de rol y después por nombre.
func (d *DB) ListParticipants(ctx context.Context, conversationID string) ([]domain.GroupParticipant, error) {
	rows, err := d.conn.QueryContext(ctx, `
		SELECT conversation_id, remote_id, coalesce(contact_id, ''), coalesce(provider, ''),
		       coalesce(account_id, ''), coalesce(channel_id, ''), coalesce(display_name, ''),
		       coalesce(phone, ''), coalesce(handle, ''), coalesce(avatar_url, ''),
		       coalesce(role, 'unknown'), coalesce(is_self, 0), updated_at
		FROM conversation_participants
		WHERE conversation_id = ?
		ORDER BY `+participantRoleOrder+`, display_name COLLATE NOCASE ASC, remote_id ASC`, conversationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	participants := make([]domain.GroupParticipant, 0)
	for rows.Next() {
		var p domain.GroupParticipant
		if err := rows.Scan(
			&p.ConversationID, &p.RemoteID, &p.ContactID, &p.Provider,
			&p.AccountID, &p.ChannelID, &p.DisplayName,
			&p.Phone, &p.Handle, &p.AvatarURL,
			&p.Role, &p.IsSelf, &p.UpdatedAt,
		); err != nil {
			return nil, err
		}
		participants = append(participants, p)
	}
	return participants, rows.Err()
}

// UpdateGroupMetadata actualiza título, descripción y avatar de un grupo. Un valor
// vacío deja intacto el campo correspondiente, así un refresco parcial no borra datos.
func (d *DB) UpdateGroupMetadata(ctx context.Context, conversationID, title, description, avatarURL string) error {
	_, err := d.conn.ExecContext(ctx, `
		UPDATE conversations
		SET title = CASE WHEN ? <> '' THEN ? ELSE title END,
		    description = CASE WHEN ? <> '' THEN ? ELSE description END,
		    avatar_url = CASE WHEN ? <> '' THEN ? ELSE avatar_url END
		WHERE id = ?`,
		title, title, description, description, avatarURL, avatarURL, conversationID)
	return err
}

// GetGroupMeta devuelve los metadatos locales de un grupo. Devuelve sql.ErrNoRows
// cuando la conversación no existe.
func (d *DB) GetGroupMeta(ctx context.Context, conversationID string) (domain.GroupMeta, error) {
	var meta domain.GroupMeta
	err := d.conn.QueryRowContext(ctx, `
		SELECT coalesce(title, ''), coalesce(description, ''), coalesce(avatar_url, '')
		FROM conversations
		WHERE id = ?`, conversationID).Scan(&meta.Title, &meta.Description, &meta.AvatarURL)
	if err == sql.ErrNoRows {
		return domain.GroupMeta{}, err
	}
	return meta, err
}

// FindParticipantChannel devuelve el canal 1:1 resuelto para un miembro del grupo.
// Devuelve cadena vacía cuando el miembro o su canal son desconocidos: quien llama
// deshabilita la acción de iniciar chat en lugar de fallar.
func (d *DB) FindParticipantChannel(ctx context.Context, conversationID, remoteID string) (string, error) {
	var channelID string
	err := d.conn.QueryRowContext(ctx, `
		SELECT coalesce(channel_id, '')
		FROM conversation_participants
		WHERE conversation_id = ? AND remote_id = ?`, conversationID, remoteID).Scan(&channelID)
	if err == sql.ErrNoRows {
		return "", nil
	}
	return channelID, err
}

// DeleteParticipants borra el snapshot de miembros de una conversación.
func (d *DB) DeleteParticipants(ctx context.Context, conversationID string) error {
	_, err := d.conn.ExecContext(ctx, `DELETE FROM conversation_participants WHERE conversation_id = ?`, conversationID)
	return err
}

// MoveParticipants reasigna el snapshot de miembros de una conversación absorbida a la
// conversación canónica. Los miembros que ya están en el destino se descartan antes del
// UPDATE: sin ese paso el choque de PRIMARY KEY los dejaría apuntando a la conversación
// que se borra, es decir huérfanos que nadie vuelve a limpiar.
func (d *DB) MoveParticipants(ctx context.Context, fromConversationID, toConversationID string) error {
	if fromConversationID == toConversationID {
		return nil
	}
	tx, err := d.conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		DELETE FROM conversation_participants
		WHERE conversation_id = ?
		  AND remote_id IN (SELECT remote_id FROM conversation_participants WHERE conversation_id = ?)`,
		fromConversationID, toConversationID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE conversation_participants SET conversation_id = ? WHERE conversation_id = ?`,
		toConversationID, fromConversationID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM conversation_participants WHERE conversation_id = ?`, fromConversationID); err != nil {
		return err
	}
	return tx.Commit()
}
