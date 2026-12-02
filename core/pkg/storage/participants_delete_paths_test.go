package storage

import (
	"context"
	"testing"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
)

func testContext() context.Context { return context.Background() }

// orphanParticipants lists participant rows whose conversation no longer exists.
func orphanParticipants(t *testing.T, db *DB) []string {
	t.Helper()
	rows, err := db.conn.Query(`SELECT conversation_id || '/' || remote_id FROM conversation_participants
		WHERE conversation_id NOT IN (SELECT id FROM conversations) ORDER BY 1`)
	if err != nil {
		t.Fatalf("consultando huérfanos: %v", err)
	}
	defer rows.Close()

	var orphans []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatalf("leyendo huérfano: %v", err)
		}
		orphans = append(orphans, id)
	}
	return orphans
}

// La purga de contactos de tema corre en cada arranque: un miembro que ya vive en la
// conversación canónica no puede quedar apuntando a la que se borra.
func TestPurgeTopicContactsLeavesNoOrphanParticipants(t *testing.T) {
	db, err := NewDB(t.TempDir() + "/orphans_topic.db")
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := testContext()

	for _, seed := range []string{
		`INSERT INTO contacts (id, display_name) VALUES ('tc1','Tema 5')`,
		`INSERT INTO contact_channels (id, contact_id, provider, account_id, remote_id) VALUES ('tch1','tc1','telegram','acc1','server1_topic_5')`,
		`INSERT INTO conversations (id, contact_id, is_group, title, last_message_at, active_channel_id, server_id, channel_type)
		 VALUES ('telegram_topic_conv','tc1',0,'Tema 5','2024-03-01 10:00:00','tch1','server1_topic_5','forum')`,
		`INSERT INTO conversations (id, contact_id, is_group, title, last_message_at, server_id, channel_type)
		 VALUES ('telegram:server1_topic_5',NULL,1,'Grupo','2024-03-02 10:00:00','server1','forum')`,
	} {
		if _, err := db.conn.Exec(seed); err != nil {
			t.Fatalf("sembrando datos: %v", err)
		}
	}

	if err := db.ReplaceParticipants(ctx, "telegram_topic_conv", []domain.GroupParticipant{
		{RemoteID: "u1"}, {RemoteID: "solo_aqui"},
	}); err != nil {
		t.Fatalf("sembrando participantes del tema: %v", err)
	}
	if err := db.ReplaceParticipants(ctx, "telegram:server1_topic_5", []domain.GroupParticipant{
		{RemoteID: "u1"},
	}); err != nil {
		t.Fatalf("sembrando participantes del grupo: %v", err)
	}

	if err := db.purgeTopicContacts(); err != nil {
		t.Fatalf("purgando contactos de tema: %v", err)
	}

	if orphans := orphanParticipants(t, db); len(orphans) != 0 {
		t.Fatalf("quedaron participantes huérfanos: %v", orphans)
	}
}

// Un proveedor que repite un miembro no puede tirar abajo el refresco completo: se
// conserva una sola fila y el snapshot se reemplaza igual.
func TestReplaceParticipantsDeduplicatesRepeatedMembers(t *testing.T) {
	db, err := NewDB(t.TempDir() + "/participants_dupes.db")
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := testContext()
	seedGroupConversation(t, db, "telegram_group_dupes")

	if err := db.ReplaceParticipants(ctx, "telegram_group_dupes", []domain.GroupParticipant{
		{RemoteID: "u1", DisplayName: "Ana", Role: domain.RoleAdmin},
		{RemoteID: "u1", DisplayName: "Ana (repetida)", Role: domain.RoleMember},
		{RemoteID: "u2", DisplayName: "Beto", Role: domain.RoleMember},
	}); err != nil {
		t.Fatalf("reemplazo con repetidos: %v", err)
	}

	got, err := db.ListParticipants(ctx, "telegram_group_dupes")
	if err != nil {
		t.Fatalf("listando participantes: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("se esperaban 2 miembros únicos, obtenidos %d: %+v", len(got), got)
	}
	// Se conserva la primera aparición, en orden de rol: el admin repetido gana.
	if got[0].RemoteID != "u1" || got[0].Role != domain.RoleAdmin {
		t.Fatalf("se esperaba conservar la primera aparición de u1: %+v", got[0])
	}
}

// Mover participantes entre conversaciones no deja huérfanos aunque el miembro ya
// exista en el destino.
func TestMoveParticipantsLeavesNoOrphans(t *testing.T) {
	db, err := NewDB(t.TempDir() + "/participants_move.db")
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := testContext()
	seedGroupConversation(t, db, "whatsapp_group_from")
	seedGroupConversation(t, db, "whatsapp_group_to")

	if err := db.ReplaceParticipants(ctx, "whatsapp_group_from", []domain.GroupParticipant{
		{RemoteID: "u1"}, {RemoteID: "solo_origen"},
	}); err != nil {
		t.Fatalf("sembrando origen: %v", err)
	}
	if err := db.ReplaceParticipants(ctx, "whatsapp_group_to", []domain.GroupParticipant{
		{RemoteID: "u1"},
	}); err != nil {
		t.Fatalf("sembrando destino: %v", err)
	}

	if err := db.MoveParticipants(ctx, "whatsapp_group_from", "whatsapp_group_to"); err != nil {
		t.Fatalf("moviendo participantes: %v", err)
	}

	got, err := db.ListParticipants(ctx, "whatsapp_group_to")
	if err != nil {
		t.Fatalf("listando destino: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("el destino debía quedar con 2 miembros, obtenidos %d: %+v", len(got), got)
	}
	left, err := db.ListParticipants(ctx, "whatsapp_group_from")
	if err != nil {
		t.Fatalf("listando origen: %v", err)
	}
	if len(left) != 0 {
		t.Fatalf("el origen debía quedar vacío: %+v", left)
	}
}
