package storage

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
)

// seedGroupConversation creates a group conversation to hang participants on.
func seedGroupConversation(t *testing.T, db *DB, id string) {
	t.Helper()
	if err := db.EnsureConversation(context.Background(), &domain.Conversation{
		ID:      id,
		IsGroup: true,
		Title:   "Familia",
	}); err != nil {
		t.Fatalf("creando conversación %s: %v", id, err)
	}
}

func participant(remoteID, name, role string) domain.GroupParticipant {
	return domain.GroupParticipant{
		RemoteID:    remoteID,
		DisplayName: name,
		Role:        role,
	}
}

// Un snapshot reemplaza el conjunto anterior: el miembro que ya no viene se elimina.
func TestReplaceParticipantsIsSnapshot(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "participants.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupConversation(t, db, "wa_group_1")

	first := []domain.GroupParticipant{
		{RemoteID: "u1", DisplayName: "Ana", Role: domain.RoleAdmin},
		{RemoteID: "u2", DisplayName: "Beto", Role: domain.RoleMember},
	}
	if err := db.ReplaceParticipants(ctx, "wa_group_1", first); err != nil {
		t.Fatalf("primer reemplazo: %v", err)
	}

	second := []domain.GroupParticipant{
		{RemoteID: "u2", DisplayName: "Beto", Role: domain.RoleMember},
	}
	if err := db.ReplaceParticipants(ctx, "wa_group_1", second); err != nil {
		t.Fatalf("segundo reemplazo: %v", err)
	}

	got, err := db.ListParticipants(ctx, "wa_group_1")
	if err != nil {
		t.Fatalf("listando participantes: %v", err)
	}
	if len(got) != 1 || got[0].RemoteID != "u2" {
		t.Fatalf("snapshot esperado [u2], obtenido %+v", got)
	}
}

// Un refresco que devuelve cero miembros debe vaciar la lista, no dejar filas viejas.
func TestReplaceParticipantsWithEmptySliceClears(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "participants_empty.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupConversation(t, db, "wa_group_2")

	if err := db.ReplaceParticipants(ctx, "wa_group_2", []domain.GroupParticipant{participant("u1", "Ana", domain.RoleMember)}); err != nil {
		t.Fatalf("reemplazo inicial: %v", err)
	}
	if err := db.ReplaceParticipants(ctx, "wa_group_2", nil); err != nil {
		t.Fatalf("reemplazo vacío: %v", err)
	}

	got, err := db.ListParticipants(ctx, "wa_group_2")
	if err != nil {
		t.Fatalf("listando participantes: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("se esperaba lista vacía, obtenido %+v", got)
	}
}

// Un participante sin remote_id se rechaza y no toca el snapshot guardado.
func TestReplaceParticipantsRejectsEmptyRemoteID(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "participants_invalid.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupConversation(t, db, "wa_group_3")

	if err := db.ReplaceParticipants(ctx, "wa_group_3", []domain.GroupParticipant{participant("u1", "Ana", domain.RoleMember)}); err != nil {
		t.Fatalf("reemplazo inicial: %v", err)
	}

	bad := []domain.GroupParticipant{
		{RemoteID: "u1", DisplayName: "Ana", Role: domain.RoleMember},
		{RemoteID: "", DisplayName: "Sin id", Role: domain.RoleMember},
	}
	if err := db.ReplaceParticipants(ctx, "wa_group_3", bad); err == nil {
		t.Fatal("se esperaba error por remote_id vacío")
	}

	got, err := db.ListParticipants(ctx, "wa_group_3")
	if err != nil {
		t.Fatalf("listando participantes: %v", err)
	}
	if len(got) != 1 || got[0].RemoteID != "u1" {
		t.Fatalf("el snapshot previo debía quedar intacto, obtenido %+v", got)
	}
}

// El orden es determinista: primero owner, luego admin, member, unknown, y por nombre.
func TestListParticipantsOrdersByRolePriority(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "participants_order.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupConversation(t, db, "tg_group_1")

	participants := []domain.GroupParticipant{
		{RemoteID: "m1", DisplayName: "Zoe", Role: domain.RoleMember},
		{RemoteID: "x1", DisplayName: "Xavi", Role: domain.RoleUnknown},
		{RemoteID: "a2", DisplayName: "Beto", Role: domain.RoleAdmin},
		{RemoteID: "o1", DisplayName: "Owner", Role: domain.RoleOwner},
		{RemoteID: "a1", DisplayName: "Ana", Role: domain.RoleAdmin},
	}
	if err := db.ReplaceParticipants(ctx, "tg_group_1", participants); err != nil {
		t.Fatalf("reemplazo: %v", err)
	}

	got, err := db.ListParticipants(ctx, "tg_group_1")
	if err != nil {
		t.Fatalf("listando participantes: %v", err)
	}
	want := []string{"o1", "a1", "a2", "m1", "x1"}
	if len(got) != len(want) {
		t.Fatalf("se esperaban %d participantes, obtenidos %d: %+v", len(want), len(got), got)
	}
	for i, id := range want {
		if got[i].RemoteID != id {
			t.Fatalf("posición %d: esperado %s, obtenido %s (orden %+v)", i, id, got[i].RemoteID, got)
		}
	}
}

// La descripción del grupo se guarda y se lee; un valor vacío no borra lo existente.
func TestGroupMetaRoundTrip(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "group_meta.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupConversation(t, db, "wa_group_4")

	if err := db.UpdateGroupMetadata(ctx, "wa_group_4", "Familia", "Los sábados hay asado", "https://cdn/x.png"); err != nil {
		t.Fatalf("actualizando metadatos: %v", err)
	}

	meta, err := db.GetGroupMeta(ctx, "wa_group_4")
	if err != nil {
		t.Fatalf("leyendo metadatos: %v", err)
	}
	if meta.Title != "Familia" || meta.Description != "Los sábados hay asado" || meta.AvatarURL != "https://cdn/x.png" {
		t.Fatalf("metadatos inesperados: %+v", meta)
	}

	// Un campo vacío deja intacto el valor guardado.
	if err := db.UpdateGroupMetadata(ctx, "wa_group_4", "", "", ""); err != nil {
		t.Fatalf("actualizando con vacíos: %v", err)
	}
	meta, err = db.GetGroupMeta(ctx, "wa_group_4")
	if err != nil {
		t.Fatalf("releyendo metadatos: %v", err)
	}
	if meta.Description != "Los sábados hay asado" || meta.AvatarURL != "https://cdn/x.png" {
		t.Fatalf("los vacíos pisaron valores guardados: %+v", meta)
	}
}

// El canal resoluble de un miembro se recupera por remote_id, y vacío si no existe.
func TestFindParticipantChannel(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "participant_channel.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupConversation(t, db, "wa_group_5")

	if err := db.ReplaceParticipants(ctx, "wa_group_5", []domain.GroupParticipant{
		{RemoteID: "u1", DisplayName: "Ana", Role: domain.RoleMember, ChannelID: "ch-u1"},
		{RemoteID: "u2", DisplayName: "Beto", Role: domain.RoleMember},
	}); err != nil {
		t.Fatalf("reemplazo: %v", err)
	}

	got, err := db.FindParticipantChannel(ctx, "wa_group_5", "u1")
	if err != nil {
		t.Fatalf("buscando canal: %v", err)
	}
	if got != "ch-u1" {
		t.Fatalf("canal esperado ch-u1, obtenido %q", got)
	}

	got, err = db.FindParticipantChannel(ctx, "wa_group_5", "u2")
	if err != nil {
		t.Fatalf("buscando canal sin resolución: %v", err)
	}
	if got != "" {
		t.Fatalf("canal esperado vacío, obtenido %q", got)
	}

	got, err = db.FindParticipantChannel(ctx, "wa_group_5", "desconocido")
	if err != nil {
		t.Fatalf("buscando participante inexistente: %v", err)
	}
	if got != "" {
		t.Fatalf("canal esperado vacío, obtenido %q", got)
	}
}

// Al borrar una conversación sus participantes no quedan huérfanos.
func TestDeleteConversationRemovesParticipants(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "participants_delete.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupConversation(t, db, "wa_group_6")

	if err := db.ReplaceParticipants(ctx, "wa_group_6", []domain.GroupParticipant{participant("u1", "Ana", domain.RoleMember)}); err != nil {
		t.Fatalf("reemplazo: %v", err)
	}
	if err := db.DeleteConversation(ctx, "wa_group_6"); err != nil {
		t.Fatalf("borrando conversación: %v", err)
	}

	var count int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM conversation_participants WHERE conversation_id = ?`, "wa_group_6").Scan(&count); err != nil {
		t.Fatalf("contando participantes: %v", err)
	}
	if count != 0 {
		t.Fatalf("quedaron %d participantes huérfanos", count)
	}
}

// Una base existente sin la tabla de participantes migra sin perder conversaciones
// y queda con la columna description y la tabla nueva operativas.
func TestLegacySchemaMigratesGroupInfo(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy_group.db")

	raw, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("error creando base legacy: %v", err)
	}
	legacySchema := `
	CREATE TABLE conversations (
		id TEXT PRIMARY KEY,
		contact_id TEXT,
		is_group BOOLEAN DEFAULT FALSE,
		title TEXT NOT NULL,
		last_message_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		active_channel_id TEXT,
		server_id TEXT,
		server_name TEXT,
		parent_channel_id TEXT,
		channel_type TEXT,
		avatar_url TEXT,
		position INTEGER DEFAULT 0
	);
	INSERT INTO conversations (id, is_group, title) VALUES ('wa_group_legacy', 1, 'Viejo grupo');
	`
	if _, err := raw.Exec(legacySchema); err != nil {
		t.Fatalf("creando esquema legacy: %v", err)
	}
	if err := raw.Close(); err != nil {
		t.Fatalf("cerrando base legacy: %v", err)
	}

	db, err := NewDB(dbPath)
	if err != nil {
		t.Fatalf("migrando base legacy: %v", err)
	}
	defer db.Close()
	ctx := context.Background()

	meta, err := db.GetGroupMeta(ctx, "wa_group_legacy")
	if err != nil {
		t.Fatalf("leyendo metadatos tras migrar: %v", err)
	}
	if meta.Title != "Viejo grupo" {
		t.Fatalf("la conversación legacy se perdió: %+v", meta)
	}
	if meta.Description != "" {
		t.Fatalf("description debía arrancar vacía, obtenido %q", meta.Description)
	}

	if err := db.ReplaceParticipants(ctx, "wa_group_legacy", []domain.GroupParticipant{participant("u1", "Ana", domain.RoleAdmin)}); err != nil {
		t.Fatalf("la tabla nueva no quedó operativa: %v", err)
	}
	got, err := db.ListParticipants(ctx, "wa_group_legacy")
	if err != nil {
		t.Fatalf("listando participantes tras migrar: %v", err)
	}
	if len(got) != 1 || got[0].RemoteID != "u1" {
		t.Fatalf("participantes inesperados tras migrar: %+v", got)
	}
}
