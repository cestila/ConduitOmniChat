package storage

import (
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	_ "modernc.org/sqlite"
)

// R1-001/R3/R4-001: una base legacy con contact_channels.contact_id NOT NULL y
// filas referenciadas (mensajes, adjuntos, reacciones) migra sin perder datos ni
// fallar por las FK, y los contact_id colgantes quedan en NULL.
func TestLegacyDatabaseMigratesContactChannelsWithDependents(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy.db")
	raw, err := sql.Open("sqlite", dbPath)
	require.NoError(t, err)
	_, err = raw.Exec(`
		CREATE TABLE contacts (id TEXT PRIMARY KEY, display_name TEXT NOT NULL);
		CREATE TABLE contact_channels (
			id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
			provider TEXT NOT NULL, account_id TEXT NOT NULL DEFAULT '', remote_id TEXT NOT NULL,
			handle TEXT, is_preferred BOOLEAN DEFAULT FALSE, metadata TEXT,
			UNIQUE(provider, account_id, remote_id));
		CREATE TABLE conversations (
			id TEXT PRIMARY KEY, contact_id TEXT REFERENCES contacts(id), is_group BOOLEAN DEFAULT FALSE,
			title TEXT NOT NULL, last_message_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			active_channel_id TEXT REFERENCES contact_channels(id), server_id TEXT, server_name TEXT,
			parent_channel_id TEXT, channel_type TEXT, avatar_url TEXT, position INTEGER DEFAULT 0,
			description TEXT NOT NULL DEFAULT '');
		CREATE TABLE messages (
			id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
			channel_id TEXT NOT NULL REFERENCES contact_channels(id), remote_message_id TEXT NOT NULL,
			sender_type TEXT NOT NULL, body TEXT, content_type TEXT NOT NULL, status TEXT NOT NULL,
			sent_at DATETIME NOT NULL, received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			reply_to_message_id TEXT REFERENCES messages(id), metadata TEXT, UNIQUE(channel_id, remote_message_id));
		CREATE TABLE attachments (
			id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
			file_name TEXT, mime_type TEXT NOT NULL, file_size INTEGER, local_path TEXT,
			download_status TEXT NOT NULL, checksum TEXT, expires_at DATETIME);
		CREATE TABLE message_reactions (
			message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
			sender_id TEXT NOT NULL, emoji TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			PRIMARY KEY (message_id, sender_id, emoji));
		INSERT INTO contacts (id, display_name) VALUES ('ct1', 'Ana');
		INSERT INTO contact_channels (id, contact_id, provider, account_id, remote_id) VALUES ('ch1', 'ct1', 'whatsapp', '', 'wa-1');
		INSERT INTO contact_channels (id, contact_id, provider, account_id, remote_id) VALUES ('ch-huerfano', 'contacto-borrado', 'whatsapp', '', 'wa-2');
		INSERT INTO conversations (id, contact_id, title, active_channel_id) VALUES ('conv1', 'ct1', 'Ana', 'ch1');
		INSERT INTO messages (id, conversation_id, channel_id, remote_message_id, sender_type, body, content_type, status, sent_at)
			VALUES ('m1', 'conv1', 'ch1', 'r1', 'contact', 'hola', 'text', 'delivered', '2026-01-01 00:00:00');
		INSERT INTO attachments (id, message_id, mime_type, download_status) VALUES ('att1', 'm1', 'image/png', 'remote_only');
		INSERT INTO message_reactions (message_id, sender_id, emoji) VALUES ('m1', 'u1', '👍');
	`)
	require.NoError(t, err)
	require.NoError(t, raw.Close())

	db, err := NewDB(dbPath)
	require.NoError(t, err, "la base legacy debe abrir y migrar sin errores")
	defer db.Close()

	for _, q := range []struct{ query, why string }{
		{"SELECT COUNT(*) FROM messages WHERE id = 'm1'", "el mensaje no debe perderse al reconstruir contact_channels"},
		{"SELECT COUNT(*) FROM attachments WHERE id = 'att1'", "el adjunto no debe perderse"},
		{"SELECT COUNT(*) FROM message_reactions WHERE message_id = 'm1'", "la reacción no debe perderse"},
	} {
		var n int
		require.NoError(t, db.conn.QueryRow(q.query).Scan(&n))
		assert.Equal(t, 1, n, q.why)
	}

	var orphan *string
	require.NoError(t, db.conn.QueryRow("SELECT contact_id FROM contact_channels WHERE id = 'ch-huerfano'").Scan(&orphan))
	assert.Nil(t, orphan, "un contact_id colgante debe quedar NULL")

	var fk int
	require.NoError(t, db.conn.QueryRow("PRAGMA foreign_keys").Scan(&fk))
	assert.Equal(t, 1, fk, "las FK deben quedar activas después de la migración")
}
