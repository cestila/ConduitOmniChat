package storage

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
)

func openOrgDB(t *testing.T) *DB {
	t.Helper()
	db, err := NewDB(filepath.Join(t.TempDir(), "org.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestUpdateConversationStatePersistsAndListReflects(t *testing.T) {
	ctx := context.Background()
	db := openOrgDB(t)
	if err := db.EnsureConversation(ctx, &domain.Conversation{ID: "conv-state", Title: "Chat estado"}); err != nil {
		t.Fatalf("ensure conversation: %v", err)
	}
	updated, err := db.UpdateConversationState(ctx, "conv-state", &conduitv1.UpdateConversationStateRequest{
		Archived: true, SetArchived: true,
		MutedUntilUnix: -1, SetMuted: true,
		Pinned: true, SetPinned: true,
		UnreadMarked: true, SetUnreadMarked: true,
		DisappearingTtlSeconds: 86400, SetDisappearingTtl: true,
	})
	if err != nil {
		t.Fatalf("update: %v", err)
	}
	if !updated.Archived || updated.MutedUntilUnix != -1 || !updated.Pinned || !updated.UnreadMarked || updated.DisappearingTtlSeconds != 86400 {
		t.Fatalf("estado no persistido: %+v", updated)
	}
	// Un segundo update parcial no debe pisar los campos que no envía.
	updated, err = db.UpdateConversationState(ctx, "conv-state", &conduitv1.UpdateConversationStateRequest{Pinned: false, SetPinned: true})
	if err != nil {
		t.Fatalf("update parcial: %v", err)
	}
	if updated.Pinned || !updated.Archived || updated.MutedUntilUnix != -1 {
		t.Fatalf("el update parcial pisó campos ajenos: %+v", updated)
	}
	list, err := db.ListConversations(ctx, 10, 0)
	if err != nil || len(list) != 1 {
		t.Fatalf("list: %v len=%d", err, len(list))
	}
	if !list[0].Archived || list[0].DisappearingTtlSeconds != 86400 {
		t.Fatalf("ListConversations no expone el estado: %+v", list[0])
	}
}

func TestClearConversationMessagesKeepsStarred(t *testing.T) {
	ctx := context.Background()
	db := openOrgDB(t)
	if err := db.EnsureConversation(ctx, &domain.Conversation{ID: "conv-clear", Title: "Vaciar"}); err != nil {
		t.Fatalf("conv: %v", err)
	}
	if err := db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch1", Provider: domain.ProviderWhatsApp, RemoteID: "conv-clear@c.us", IsPreferred: true}); err != nil {
		t.Fatalf("guardando canal: %v", err)
	}
	for _, m := range []struct {
		id, body string
		starred  bool
	}{
		{"m1", "uno", false}, {"m2", "dos", true}, {"m3", "tres", false},
	} {
		if _, err := db.conn.ExecContext(ctx, `
			INSERT INTO messages (id, conversation_id, channel_id, remote_message_id, sender_type, body, content_type, status, sent_at, is_starred)
			VALUES (?, 'conv-clear', 'ch1', ?, 'me', ?, 'text', 'read', CURRENT_TIMESTAMP, ?)`,
			m.id, m.id, m.body, boolToInt(m.starred)); err != nil {
			t.Fatalf("insert message %s: %v", m.id, err)
		}
	}
	n, err := db.ClearConversationMessages(ctx, "conv-clear", true)
	if err != nil {
		t.Fatalf("clear: %v", err)
	}
	if n != 2 {
		t.Fatalf("debía borrar 2 mensajes no destacados, borró %d", n)
	}
	msgs, err := db.GetMessagesByConversation(ctx, "conv-clear", 10, "")
	if err != nil {
		t.Fatalf("get messages: %v", err)
	}
	if len(msgs) != 1 || msgs[0].Id != "m2" {
		t.Fatalf("debía conservar sólo el destacado, quedaron %+v", msgs)
	}
}

func TestFoldersUpsertListDelete(t *testing.T) {
	ctx := context.Background()
	db := openOrgDB(t)
	if err := db.UpsertFolder(ctx, &conduitv1.Folder{Id: "f1", Provider: "telegram", AccountId: "acc1", RemoteId: "2", Title: "Trabajo", Position: 1, FilterJson: `{"include":["1"]}`}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if err := db.UpsertFolder(ctx, &conduitv1.Folder{Id: "f1", Provider: "telegram", AccountId: "acc1", RemoteId: "2", Title: "Trabajo 2", Position: 2}); err != nil {
		t.Fatalf("upsert update: %v", err)
	}
	list, err := db.ListFolders(ctx, "acc1")
	if err != nil || len(list) != 1 || list[0].Title != "Trabajo 2" || list[0].Position != 2 {
		t.Fatalf("list: %v %+v", err, list)
	}
	other, err := db.ListFolders(ctx, "otra")
	if err != nil || len(other) != 0 {
		t.Fatalf("filtro por cuenta: %v %+v", err, other)
	}
	if err := db.DeleteFolder(ctx, "f1"); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if _, err := db.GetFolderByID(ctx, "f1"); err == nil {
		t.Fatalf("la carpeta debía estar borrada")
	}
}

func TestSearchMessagesFiltered(t *testing.T) {
	ctx := context.Background()
	db := openOrgDB(t)
	if err := db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch-a", Provider: domain.ProviderWhatsApp, RemoteID: "a@s.whatsapp.net", IsPreferred: true}); err != nil {
		t.Fatalf("canal: %v", err)
	}
	for _, c := range []domain.Conversation{{ID: "conv-a", Title: "A"}, {ID: "conv-b", Title: "B"}} {
		if err := db.EnsureConversation(ctx, &c); err != nil {
			t.Fatalf("conv: %v", err)
		}
	}
	if err := db.SetConversationActiveChannel(ctx, "conv-a", "ch-a"); err != nil {
		t.Fatalf("sticky: %v", err)
	}
	insert := func(id, conv, senderType, senderRemote, body string, sentAt time.Time) {
		t.Helper()
		if _, err := db.conn.ExecContext(ctx, `
			INSERT INTO messages (id, conversation_id, channel_id, remote_message_id, sender_type, sender_remote_id, body, content_type, status, sent_at)
			VALUES (?, ?, 'ch-a', ?, ?, ?, ?, 'text', 'read', ?)`,
			id, conv, id, senderType, senderRemote, body, sentAt); err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
	}
	now := time.Now()
	insert("m-a", "conv-a", "me", "me", "hola filtro uno", now)
	insert("m-b", "conv-b", "contact", "bob", "hola filtro dos", now.Add(-2*time.Hour))

	all, err := db.SearchMessagesFiltered(ctx, "hola", 10, SearchMessageFilters{})
	if err != nil || len(all) != 2 {
		t.Fatalf("sin filtros esperaba 2, obtuvo %d (%v)", len(all), err)
	}
	byConv, err := db.SearchMessagesFiltered(ctx, "hola", 10, SearchMessageFilters{ConversationID: "conv-a"})
	if err != nil || len(byConv) != 1 || byConv[0].ID != "m-a" {
		t.Fatalf("filtro conversation_id falló: %+v (%v)", byConv, err)
	}
	byProvider, err := db.SearchMessagesFiltered(ctx, "hola", 10, SearchMessageFilters{Provider: "whatsapp"})
	if err != nil || len(byProvider) != 1 || byProvider[0].ID != "m-a" {
		t.Fatalf("filtro provider falló: %+v (%v)", byProvider, err)
	}
	byMe, err := db.SearchMessagesFiltered(ctx, "hola", 10, SearchMessageFilters{Sender: "me"})
	if err != nil || len(byMe) != 1 || byMe[0].ID != "m-a" {
		t.Fatalf("filtro sender=me falló: %+v (%v)", byMe, err)
	}
	since, err := db.SearchMessagesFiltered(ctx, "hola", 10, SearchMessageFilters{SinceUnix: now.Add(-time.Hour).Unix()})
	if err != nil || len(since) != 1 || since[0].ID != "m-a" {
		t.Fatalf("filtro since falló: %+v (%v)", since, err)
	}
}

// Pendiente menor: GetChannelsByServerIDs devuelve sólo los canales de los
// servidores pedidos, ordenados por posición, y propaga errores de storage.
func TestGetChannelsByServerIDsOnlyRequestedServers(t *testing.T) {
	ctx := context.Background()
	db := openOrgDB(t)
	mk := func(id, server, title string, pos int) {
		t.Helper()
		if err := db.EnsureConversation(ctx, &domain.Conversation{
			ID: id, Title: title, ServerID: server, ChannelType: "text", Position: pos,
		}); err != nil {
			t.Fatalf("conv %s: %v", id, err)
		}
	}
	mk("s1-c2", "S1", "Canal 2", 2)
	mk("s1-c1", "S1", "Canal 1", 1)
	mk("s2-c1", "S2", "Otro servidor", 1)

	channels, err := db.GetChannelsByServerIDs(ctx, []string{"S1"})
	if err != nil {
		t.Fatalf("GetChannelsByServerIDs: %v", err)
	}
	if len(channels) != 2 {
		t.Fatalf("debía devolver 2 canales de S1, devolvió %d", len(channels))
	}
	if channels[0].GetId() != "s1-c1" || channels[1].GetId() != "s1-c2" {
		t.Fatalf("orden por posición inesperado: %s, %s", channels[0].GetId(), channels[1].GetId())
	}
	if channels[0].GetServerId() != "S1" || channels[0].GetProvider() != "" {
		t.Fatalf("metadatos inesperados: %+v", channels[0])
	}

	empty, err := db.GetChannelsByServerIDs(ctx, nil)
	if err != nil || len(empty) != 0 {
		t.Fatalf("sin servidores debía devolver vacío sin error: %v %+v", err, empty)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if _, err := db.GetChannelsByServerIDs(ctx, []string{"S1"}); err == nil {
		t.Fatalf("sobre una base cerrada debía propagar error de storage")
	}
}
