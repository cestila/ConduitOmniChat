package storage

import (
	"context"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
)

// SaveStatusUpdate guarda o actualiza un estado/historia capturado (solo lectura).
func (d *DB) SaveStatusUpdate(ctx context.Context, st *domain.StatusUpdate) error {
	_, err := d.conn.ExecContext(ctx, `
		INSERT INTO status_updates (id, provider, account_id, remote_jid, sender_name, avatar_url, text, content_type, media_path, background_color, posted_at_unix, expires_at_unix, viewed, is_own)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			sender_name=excluded.sender_name,
			avatar_url=excluded.avatar_url,
			text=excluded.text,
			content_type=excluded.content_type,
			media_path=excluded.media_path,
			background_color=excluded.background_color,
			posted_at_unix=excluded.posted_at_unix,
			expires_at_unix=excluded.expires_at_unix,
			viewed=excluded.viewed,
			is_own=excluded.is_own
	`, st.ID, st.Provider, st.AccountID, st.RemoteJID, st.SenderName, st.AvatarURL, st.Text, st.ContentType, st.MediaPath, st.BackgroundColor, st.PostedAtUnix, st.ExpiresAtUnix, st.Viewed, st.IsOwn)
	return err
}

// ListStatusUpdates devuelve los estados vigentes (expires_at 0 o futuro), filtrados por proveedor/cuenta opcionales.
func (d *DB) ListStatusUpdates(ctx context.Context, provider, accountID string, nowUnix int64) ([]domain.StatusUpdate, error) {
	query := `SELECT id, provider, account_id, remote_jid, sender_name, avatar_url, text, content_type, media_path, background_color, posted_at_unix, expires_at_unix, viewed, is_own FROM status_updates WHERE (expires_at_unix = 0 OR expires_at_unix > ?)`
	args := []any{nowUnix}
	if provider != "" {
		query += ` AND provider = ?`
		args = append(args, provider)
	}
	if accountID != "" {
		query += ` AND account_id = ?`
		args = append(args, accountID)
	}
	query += ` ORDER BY posted_at_unix DESC`
	rows, err := d.conn.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []domain.StatusUpdate
	for rows.Next() {
		var st domain.StatusUpdate
		if err := rows.Scan(&st.ID, &st.Provider, &st.AccountID, &st.RemoteJID, &st.SenderName, &st.AvatarURL, &st.Text, &st.ContentType, &st.MediaPath, &st.BackgroundColor, &st.PostedAtUnix, &st.ExpiresAtUnix, &st.Viewed, &st.IsOwn); err != nil {
			return nil, err
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

// StatusUpdateToProto convierte un estado persistido al contrato gRPC.
func StatusUpdateToProto(st domain.StatusUpdate) *conduitv1.StatusUpdate {
	return &conduitv1.StatusUpdate{
		Id:              st.ID,
		Provider:        st.Provider,
		AccountId:       st.AccountID,
		RemoteJid:       st.RemoteJID,
		SenderName:      st.SenderName,
		AvatarUrl:       st.AvatarURL,
		Text:            st.Text,
		ContentType:     st.ContentType,
		MediaPath:       st.MediaPath,
		BackgroundColor: st.BackgroundColor,
		PostedAtUnix:    st.PostedAtUnix,
		ExpiresAtUnix:   st.ExpiresAtUnix,
		Viewed:          st.Viewed,
		IsOwn:           st.IsOwn,
	}
}

// EventDomainToProto convierte un evento de dominio al contrato gRPC.
func EventDomainToProto(ev *domain.EventInfo) *conduitv1.ProtoEvent {
	if ev == nil {
		return nil
	}
	return &conduitv1.ProtoEvent{
		Id:           ev.ID,
		Name:         ev.Name,
		Description:  ev.Description,
		StartAtUnix:  ev.StartAtUnix,
		EndAtUnix:    ev.EndAtUnix,
		LocationName: ev.LocationName,
		Latitude:     ev.Latitude,
		Longitude:    ev.Longitude,
		JoinLink:     ev.JoinLink,
		IsCanceled:   ev.IsCanceled,
		RsvpResponse: ev.RsvpResponse,
	}
}
