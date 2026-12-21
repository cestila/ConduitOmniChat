package storage

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// S1: las conexiones abren con foreign_keys = ON y una referencia huérfana se rechaza.
func TestForeignKeysOnRejectsDanglingReference(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "fk.db"))
	require.NoError(t, err)
	defer db.Close()
	ctx := context.Background()

	var fk int
	require.NoError(t, db.conn.QueryRow("PRAGMA foreign_keys").Scan(&fk))
	assert.Equal(t, 1, fk, "PRAGMA foreign_keys debe estar activo")

	err = db.SaveMessage(ctx, &domain.Message{
		ID: "m-fk", ConversationID: "conv-inexistente", ChannelID: "canal-inexistente",
		RemoteMessageID: "r1", SenderType: domain.SenderContact, Body: "x",
		ContentType: domain.ContentTypeText, Status: domain.StatusDelivered, SentAt: time.Now(),
	})
	require.Error(t, err, "un mensaje con conversación/canal inexistente debe rechazarse")
	assert.Contains(t, err.Error(), "FOREIGN KEY")
}

// S1: un canal sin contacto se guarda con contact_id NULL y la FK queda satisfecha.
func TestChannelWithoutContactStoresNullContactID(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "fk-null.db"))
	require.NoError(t, err)
	defer db.Close()
	ctx := context.Background()

	require.NoError(t, db.SaveChannel(ctx, &domain.ContactChannel{
		ID: "ch-grupo", ContactID: "", Provider: domain.ProviderTelegram, RemoteID: "c1",
	}))
	var raw *string
	require.NoError(t, db.conn.QueryRow("SELECT contact_id FROM contact_channels WHERE id = 'ch-grupo'").Scan(&raw))
	assert.Nil(t, raw, "contact_id debe guardarse NULL, no cadena vacía")

	ch, err := db.GetChannelByID(ctx, "ch-grupo")
	require.NoError(t, err)
	assert.Equal(t, "", ch.ContactID, "el dominio sigue viendo contact_id vacío")
}

// S1: borrar un mensaje limpia adjuntos, reacciones y archivo local, conserva
// las respuestas y recalcula last_message_at de la conversación.
func TestDeleteMessageCleansDependentsFilesAndActivity(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "delete.db"))
	require.NoError(t, err)
	defer db.Close()
	ctx := context.Background()

	require.NoError(t, db.SaveChannel(ctx, &domain.ContactChannel{
		ID: "ch1", Provider: domain.ProviderWhatsApp, RemoteID: "wa-1",
	}))
	require.NoError(t, db.EnsureConversation(ctx, &domain.Conversation{ID: "conv1", Title: "Chat"}))
	require.NoError(t, db.SaveChannel(ctx, &domain.ContactChannel{
		ID: "ch2", Provider: domain.ProviderWhatsApp, RemoteID: "wa-2",
	}))

	t1 := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	t2 := time.Date(2026, 1, 1, 11, 0, 0, 0, time.UTC)
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m1", ConversationID: "conv1", ChannelID: "ch1", RemoteMessageID: "r1",
		SenderType: domain.SenderContact, Body: "primero", ContentType: domain.ContentTypeText,
		Status: domain.StatusDelivered, SentAt: t1,
	}))
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m2", ConversationID: "conv1", ChannelID: "ch1", RemoteMessageID: "r2",
		SenderType: domain.SenderContact, Body: "respuesta", ContentType: domain.ContentTypeText,
		Status: domain.StatusDelivered, SentAt: t2,
		ReplyToMessageID: strPtr("m1"),
	}))

	mediaDir := filepath.Join(t.TempDir(), "media")
	require.NoError(t, os.MkdirAll(mediaDir, 0o700))
	db.SetMediaDir(mediaDir)
	localFile := filepath.Join(mediaDir, "adjunto.bin")
	require.NoError(t, os.WriteFile(localFile, []byte("datos"), 0o600))
	require.NoError(t, db.SaveAttachment(ctx, &domain.Attachment{
		ID: "att1", MessageID: "m1", FileName: "adjunto.bin", MimeType: "application/octet-stream",
		LocalPath: strPtr(localFile), DownloadStatus: domain.MediaCached,
	}))
	require.NoError(t, db.AddReaction(ctx, "m1", "u1", "👍"))

	require.NoError(t, db.DeleteMessage(ctx, "m1"))

	// El mensaje desaparece y sus dependientes no quedan huérfanos.
	var n int
	require.NoError(t, db.conn.QueryRow("SELECT COUNT(*) FROM messages WHERE id = 'm1'").Scan(&n))
	assert.Zero(t, n)
	require.NoError(t, db.conn.QueryRow("SELECT COUNT(*) FROM attachments WHERE message_id = 'm1'").Scan(&n))
	assert.Zero(t, n, "el adjunto no debe quedar huérfano")
	require.NoError(t, db.conn.QueryRow("SELECT COUNT(*) FROM message_reactions WHERE message_id = 'm1'").Scan(&n))
	assert.Zero(t, n, "las reacciones no deben quedar huérfanas")
	_, statErr := os.Stat(localFile)
	assert.True(t, os.IsNotExist(statErr), "el archivo local gestionado del adjunto debe borrarse")

	// La respuesta sobrevive sin la referencia al mensaje eliminado.
	reply, err := db.FindMessageByID(ctx, "m2")
	require.NoError(t, err)
	assert.Nil(t, reply.ReplyToMessageID, "la cita debe perder la referencia")

	// last_message_at se recalcula al último mensaje vivo.
	conv, err := db.GetConversationByID(ctx, "conv1")
	require.NoError(t, err)
	assert.Equal(t, t2.Unix(), conv.LastMessageAtUnix)

	// Al borrar el último mensaje la actividad queda en el epoch.
	_, err = db.DeleteMessageByRemoteID(ctx, "ch1", "r2")
	require.NoError(t, err)
	conv, err = db.GetConversationByID(ctx, "conv1")
	require.NoError(t, err)
	assert.Equal(t, int64(0), conv.LastMessageAtUnix)
}

func TestDeleteMessagePreservesExternalAndSharedFiles(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "safe-delete.db"))
	require.NoError(t, err)
	defer db.Close()
	ctx := context.Background()

	mediaDir := filepath.Join(t.TempDir(), "media")
	require.NoError(t, os.MkdirAll(mediaDir, 0o700))
	db.SetMediaDir(mediaDir)

	userDir := filepath.Join(t.TempDir(), "documents")
	require.NoError(t, os.MkdirAll(userDir, 0o700))
	externalFile := filepath.Join(userDir, "contrato.pdf")
	require.NoError(t, os.WriteFile(externalFile, []byte("pdf"), 0o600))

	sharedFile := filepath.Join(mediaDir, "compartido.bin")
	require.NoError(t, os.WriteFile(sharedFile, []byte("bin"), 0o600))

	require.NoError(t, db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch1", Provider: domain.ProviderWhatsApp, RemoteID: "wa-1"}))
	require.NoError(t, db.EnsureConversation(ctx, &domain.Conversation{ID: "conv1", Title: "Chat"}))
	now := time.Now()
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m1", ConversationID: "conv1", ChannelID: "ch1", RemoteMessageID: "r1",
		SenderType: domain.SenderMe, Body: "enviado", ContentType: domain.ContentTypeDocument,
		Status: domain.StatusSent, SentAt: now,
	}))
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m2", ConversationID: "conv1", ChannelID: "ch1", RemoteMessageID: "r2",
		SenderType: domain.SenderContact, Body: "copia", ContentType: domain.ContentTypeDocument,
		Status: domain.StatusDelivered, SentAt: now.Add(time.Second),
	}))
	require.NoError(t, db.SaveAttachment(ctx, &domain.Attachment{
		ID: "att-ext", MessageID: "m1", FileName: "contrato.pdf", MimeType: "application/pdf",
		LocalPath: strPtr(externalFile), DownloadStatus: domain.MediaCached,
	}))
	require.NoError(t, db.SaveAttachment(ctx, &domain.Attachment{
		ID: "att-sh1", MessageID: "m1", FileName: "compartido.bin", MimeType: "application/octet-stream",
		LocalPath: strPtr(sharedFile), DownloadStatus: domain.MediaCached,
	}))
	require.NoError(t, db.SaveAttachment(ctx, &domain.Attachment{
		ID: "att-sh2", MessageID: "m2", FileName: "compartido.bin", MimeType: "application/octet-stream",
		LocalPath: strPtr(sharedFile), DownloadStatus: domain.MediaCached,
	}))

	require.NoError(t, db.DeleteMessage(ctx, "m1"))

	_, err = os.Stat(externalFile)
	assert.NoError(t, err, "un archivo fuera de mediaDir (original del usuario) NO debe borrarse")
	_, err = os.Stat(sharedFile)
	assert.NoError(t, err, "un archivo aún referenciado por otro mensaje NO debe borrarse")
}

func TestClearAndDeleteConversationHandleReplyForeignKeys(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "clear-fk.db"))
	require.NoError(t, err)
	defer db.Close()
	ctx := context.Background()

	require.NoError(t, db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch1", Provider: domain.ProviderTelegram, RemoteID: "tg-1"}))
	require.NoError(t, db.EnsureConversation(ctx, &domain.Conversation{ID: "conv1", Title: "Chat"}))
	now := time.Now()
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m-base", ConversationID: "conv1", ChannelID: "ch1", RemoteMessageID: "1",
		SenderType: domain.SenderContact, Body: "base", ContentType: domain.ContentTypeText,
		Status: domain.StatusDelivered, SentAt: now,
	}))
	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m-star", ConversationID: "conv1", ChannelID: "ch1", RemoteMessageID: "2",
		SenderType: domain.SenderContact, Body: "destacado", ContentType: domain.ContentTypeText,
		Status: domain.StatusDelivered, SentAt: now.Add(time.Second), ReplyToMessageID: strPtr("m-base"),
	}))
	_, err = db.conn.ExecContext(ctx, "UPDATE messages SET is_starred = 1 WHERE id = 'm-star'")
	require.NoError(t, err)

	deleted, err := db.ClearConversationMessages(ctx, "conv1", true)
	require.NoError(t, err)
	assert.Equal(t, int64(1), deleted)

	star, err := db.FindMessageByID(ctx, "m-star")
	require.NoError(t, err)
	assert.Nil(t, star.ReplyToMessageID)

	require.NoError(t, db.SaveMessage(ctx, &domain.Message{
		ID: "m-r2", ConversationID: "conv1", ChannelID: "ch1", RemoteMessageID: "3",
		SenderType: domain.SenderContact, Body: "cita", ContentType: domain.ContentTypeText,
		Status: domain.StatusDelivered, SentAt: now.Add(2 * time.Second), ReplyToMessageID: strPtr("m-star"),
	}))
	require.NoError(t, db.DeleteConversation(ctx, "conv1"))
}
