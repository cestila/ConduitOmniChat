package storage

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
)

// seedGroupWithMessage crea un grupo con un canal y un mensaje entrante, para poder
// comprobar que salir del grupo no toca el historial ni el contador de no leídos.
func seedGroupWithMessage(t *testing.T, db *DB, convID string) {
	t.Helper()
	ctx := context.Background()
	seedGroupConversation(t, db, convID)

	channelID := convID + "-channel"
	if err := db.SaveChannel(ctx, &domain.ContactChannel{
		ID:          channelID,
		Provider:    domain.ProviderWhatsApp,
		RemoteID:    convID + "@g.us",
		IsPreferred: true,
	}); err != nil {
		t.Fatalf("guardando canal de %s: %v", convID, err)
	}
	if err := db.SaveMessage(ctx, &domain.Message{
		ID:              convID + "-msg1",
		ConversationID:  convID,
		ChannelID:       channelID,
		RemoteMessageID: convID + "-remote1",
		SenderType:      domain.SenderContact,
		Body:            "hola grupo",
		ContentType:     domain.ContentTypeText,
		Status:          domain.StatusDelivered,
		SentAt:          time.Unix(1700000000, 0),
	}); err != nil {
		t.Fatalf("guardando mensaje de %s: %v", convID, err)
	}
}

func countRows(t *testing.T, db *DB, query string, args ...any) int {
	t.Helper()
	var n int
	if err := db.QueryRowContext(context.Background(), query, args...).Scan(&n); err != nil {
		t.Fatalf("contando filas (%s): %v", query, err)
	}
	return n
}

// Una base creada antes de left_at migra sin perder filas y arranca sin marca de salida.
func TestLegacySchemaMigratesLeftAt(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy_left.db")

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
	CREATE TABLE messages (
		id TEXT PRIMARY KEY,
		conversation_id TEXT NOT NULL,
		channel_id TEXT NOT NULL,
		remote_message_id TEXT NOT NULL,
		sender_type TEXT NOT NULL,
		body TEXT,
		content_type TEXT NOT NULL,
		status TEXT NOT NULL,
		sent_at DATETIME NOT NULL,
		received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		reply_to_message_id TEXT,
		metadata TEXT,
		UNIQUE(channel_id, remote_message_id)
	);
	INSERT INTO conversations (id, is_group, title) VALUES ('wa_group_legacy_left', 1, 'Viejo grupo');
	INSERT INTO messages (id, conversation_id, channel_id, remote_message_id, sender_type, body, content_type, status, sent_at)
	VALUES ('legacy-msg-1', 'wa_group_legacy_left', 'legacy-chan', 'legacy-remote-1', 'contact', 'viejo', 'text', 'delivered', '2023-11-14 22:13:20');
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

	// La conversación y su mensaje siguen ahí después de agregar la columna.
	conv, err := db.GetConversationByID(ctx, "wa_group_legacy_left")
	if err != nil {
		t.Fatalf("leyendo conversación legacy: %v", err)
	}
	if conv.Title != "Viejo grupo" {
		t.Fatalf("la conversación legacy se perdió: %+v", conv)
	}
	if got := countRows(t, db, `SELECT COUNT(*) FROM messages WHERE conversation_id = ?`, "wa_group_legacy_left"); got != 1 {
		t.Fatalf("el mensaje legacy se perdió: quedan %d", got)
	}

	// Una fila migrada no está marcada como salida.
	if _, left, err := db.ConversationLeftAt(ctx, "wa_group_legacy_left"); err != nil {
		t.Fatalf("leyendo left_at tras migrar: %v", err)
	} else if left {
		t.Fatal("una conversación legacy no debería quedar marcada como salida")
	}

	// La columna nueva queda operativa.
	at := time.Unix(1800000000, 0)
	if err := db.MarkConversationLeft(ctx, "wa_group_legacy_left", at); err != nil {
		t.Fatalf("marcando salida tras migrar: %v", err)
	}
	got, left, err := db.ConversationLeftAt(ctx, "wa_group_legacy_left")
	if err != nil {
		t.Fatalf("releyendo left_at: %v", err)
	}
	if !left || got.Unix() != at.Unix() {
		t.Fatalf("se esperaba left_at=%d, obtenido left=%v at=%v", at.Unix(), left, got)
	}
}

// Marcar la salida estampa left_at sin tocar mensajes, no leídos ni participantes,
// y repetir la marca conserva el primer instante.
func TestMarkConversationLeftStampsAndIsIdempotent(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "left_stamp.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupWithMessage(t, db, "wa_group_left_1")

	if err := db.ReplaceParticipants(ctx, "wa_group_left_1", []domain.GroupParticipant{
		participant("u1", "Ana", domain.RoleAdmin),
		participant("u2", "Beto", domain.RoleMember),
	}); err != nil {
		t.Fatalf("sembrando participantes: %v", err)
	}

	before, err := db.ListConversations(ctx, 10, 0)
	if err != nil {
		t.Fatalf("listando antes de salir: %v", err)
	}
	if len(before) != 1 || before[0].UnreadCount != 1 || before[0].LastMessagePreview != "hola grupo" {
		t.Fatalf("estado previo inesperado: %+v", before)
	}

	at := time.Unix(1900000000, 0)
	if err := db.MarkConversationLeft(ctx, "wa_group_left_1", at); err != nil {
		t.Fatalf("marcando salida: %v", err)
	}

	got, left, err := db.ConversationLeftAt(ctx, "wa_group_left_1")
	if err != nil {
		t.Fatalf("leyendo left_at: %v", err)
	}
	if !left || got.Unix() != at.Unix() {
		t.Fatalf("se esperaba left_at=%d, obtenido left=%v at=%v", at.Unix(), left, got)
	}

	// El hilo sigue en la lista, con su historial y su contador de no leídos intactos.
	after, err := db.ListConversations(ctx, 10, 0)
	if err != nil {
		t.Fatalf("listando tras salir: %v", err)
	}
	if len(after) != 1 || after[0].Id != "wa_group_left_1" {
		t.Fatalf("la conversación debía seguir en la lista: %+v", after)
	}
	if after[0].UnreadCount != 1 || after[0].LastMessagePreview != "hola grupo" {
		t.Fatalf("marcar la salida tocó el hilo: %+v", after[0])
	}
	if got := countRows(t, db, `SELECT COUNT(*) FROM messages WHERE conversation_id = ?`, "wa_group_left_1"); got != 1 {
		t.Fatalf("marcar la salida borró mensajes: quedan %d", got)
	}
	if got := countRows(t, db, `SELECT COUNT(*) FROM conversation_participants WHERE conversation_id = ?`, "wa_group_left_1"); got != 2 {
		t.Fatalf("marcar la salida tocó el snapshot de participantes: quedan %d", got)
	}

	// Idempotente: la segunda marca no pisa el primer instante de salida.
	later := at.Add(2 * time.Hour)
	if err := db.MarkConversationLeft(ctx, "wa_group_left_1", later); err != nil {
		t.Fatalf("repitiendo la marca: %v", err)
	}
	got, left, err = db.ConversationLeftAt(ctx, "wa_group_left_1")
	if err != nil {
		t.Fatalf("releyendo left_at: %v", err)
	}
	if !left || got.Unix() != at.Unix() {
		t.Fatalf("la segunda marca pisó la primera: se esperaba %d, obtenido %v", at.Unix(), got)
	}
}

// Vaciar el snapshot de miembros es lo único que lo deja en cero; los mensajes siguen.
func TestClearParticipantsLeavesMessagesIntact(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "left_clear.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupWithMessage(t, db, "wa_group_clear_1")
	seedGroupConversation(t, db, "wa_group_clear_other")

	if err := db.ReplaceParticipants(ctx, "wa_group_clear_1", []domain.GroupParticipant{
		participant("u1", "Ana", domain.RoleAdmin),
		participant("u2", "Beto", domain.RoleMember),
	}); err != nil {
		t.Fatalf("sembrando participantes: %v", err)
	}
	if err := db.ReplaceParticipants(ctx, "wa_group_clear_other", []domain.GroupParticipant{
		participant("u9", "Otra", domain.RoleMember),
	}); err != nil {
		t.Fatalf("sembrando participantes de otro grupo: %v", err)
	}

	if err := db.ClearParticipants(ctx, "wa_group_clear_1"); err != nil {
		t.Fatalf("vaciando participantes: %v", err)
	}

	if got, err := db.ListParticipants(ctx, "wa_group_clear_1"); err != nil {
		t.Fatalf("listando participantes: %v", err)
	} else if len(got) != 0 {
		t.Fatalf("se esperaba el snapshot vacío, obtenido %+v", got)
	}
	if got := countRows(t, db, `SELECT COUNT(*) FROM conversation_participants WHERE conversation_id = ?`, "wa_group_clear_1"); got != 0 {
		t.Fatalf("quedaron %d filas de participantes", got)
	}
	// Sólo se vacía el grupo afectado: no deja huérfanos ni borra filas ajenas.
	if got := countRows(t, db, `SELECT COUNT(*) FROM conversation_participants`); got != 1 {
		t.Fatalf("se esperaba 1 participante en el otro grupo, quedan %d", got)
	}
	if got := countRows(t, db, `SELECT COUNT(*) FROM messages WHERE conversation_id = ?`, "wa_group_clear_1"); got != 1 {
		t.Fatalf("vaciar participantes borró mensajes: quedan %d", got)
	}

	// Vaciar no marca la conversación como salida: son dos pasos distintos del RPC.
	if _, left, err := db.ConversationLeftAt(ctx, "wa_group_clear_1"); err != nil {
		t.Fatalf("leyendo left_at: %v", err)
	} else if left {
		t.Fatal("vaciar participantes no debe marcar la salida")
	}
}

// Quitar un participante borra exactamente esa fila, tras una expulsión confirmada.
func TestRemoveParticipantRemovesExactlyOneRow(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "left_remove.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupWithMessage(t, db, "wa_group_remove_1")

	if err := db.ReplaceParticipants(ctx, "wa_group_remove_1", []domain.GroupParticipant{
		participant("u1", "Ana", domain.RoleAdmin),
		participant("u2", "Beto", domain.RoleMember),
		participant("u3", "Caro", domain.RoleMember),
	}); err != nil {
		t.Fatalf("sembrando participantes: %v", err)
	}

	if err := db.RemoveParticipant(ctx, "wa_group_remove_1", "u2"); err != nil {
		t.Fatalf("quitando participante: %v", err)
	}

	got, err := db.ListParticipants(ctx, "wa_group_remove_1")
	if err != nil {
		t.Fatalf("listando participantes: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("se esperaban 2 miembros, obtenidos %d: %+v", len(got), got)
	}
	for _, p := range got {
		if p.RemoteID == "u2" {
			t.Fatalf("u2 seguía en el snapshot: %+v", got)
		}
	}
	if got := countRows(t, db, `SELECT COUNT(*) FROM messages WHERE conversation_id = ?`, "wa_group_remove_1"); got != 1 {
		t.Fatalf("quitar un participante tocó los mensajes: quedan %d", got)
	}

	// Quitar a alguien que ya no está no rompe ni borra a otros.
	if err := db.RemoveParticipant(ctx, "wa_group_remove_1", "u2"); err != nil {
		t.Fatalf("repitiendo la expulsión: %v", err)
	}
	if got := countRows(t, db, `SELECT COUNT(*) FROM conversation_participants WHERE conversation_id = ?`, "wa_group_remove_1"); got != 2 {
		t.Fatalf("la segunda expulsión cambió el snapshot: quedan %d", got)
	}
}

// La marca de salida se expone en las dos lecturas que arman ProtoConversation, para
// que la lista de conversaciones y el detalle del grupo la muestren sin otra consulta.
func TestConversationReadPathsExposeLeftAt(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "left_read.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupWithMessage(t, db, "wa_group_left_read_1")
	seedGroupConversation(t, db, "wa_group_left_read_2")

	at := time.Unix(1700000300, 0)
	if err := db.MarkConversationLeft(ctx, "wa_group_left_read_1", at); err != nil {
		t.Fatalf("marcando salida: %v", err)
	}

	conv, err := db.GetConversationByID(ctx, "wa_group_left_read_1")
	if err != nil {
		t.Fatalf("leyendo conversación: %v", err)
	}
	if conv.GetLeftAtUnix() != at.Unix() {
		t.Fatalf("left_at_unix esperado %d, obtenido %d", at.Unix(), conv.GetLeftAtUnix())
	}

	list, err := db.ListConversations(ctx, 50, 0)
	if err != nil {
		t.Fatalf("listando conversaciones: %v", err)
	}
	byID := make(map[string]*conduitv1.ProtoConversation, len(list))
	for _, c := range list {
		byID[c.GetId()] = c
	}
	if got := byID["wa_group_left_read_1"]; got == nil || got.GetLeftAtUnix() != at.Unix() {
		t.Fatalf("la lista debía exponer la marca de salida: %+v", got)
	}
	if got := byID["wa_group_left_read_2"]; got == nil || got.GetLeftAtUnix() != 0 {
		t.Fatalf("un grupo activo no debía llevar marca de salida: %+v", got)
	}
}

// Salir de un grupo toca la marca y el snapshot en una sola transacción: no existe un
// estado intermedio con la conversación marcada como salida y participantes adentro.
func TestLeaveConversationMarksAndClearsInOneStep(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "left_atomic.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	conversationID := "wa_group_left_atomic"
	seedGroupWithMessage(t, db, conversationID)

	if err := db.ReplaceParticipants(ctx, conversationID, []domain.GroupParticipant{
		participant("u1", "Ana", domain.RoleAdmin),
	}); err != nil {
		t.Fatalf("sembrando participantes: %v", err)
	}

	first := time.Unix(1700000500, 0).UTC()
	if err := db.LeaveConversation(ctx, conversationID, first); err != nil {
		t.Fatalf("LeaveConversation: %v", err)
	}

	leftAt, left, err := db.ConversationLeftAt(ctx, conversationID)
	if err != nil {
		t.Fatalf("ConversationLeftAt: %v", err)
	}
	if !left || !leftAt.Equal(first) {
		t.Fatalf("la marca de salida quedó mal: left=%v leftAt=%v", left, leftAt)
	}
	participants, err := db.ListParticipants(ctx, conversationID)
	if err != nil {
		t.Fatalf("ListParticipants: %v", err)
	}
	if len(participants) != 0 {
		t.Fatalf("el snapshot debía quedar vacío: %+v", participants)
	}

	// Idempotente: la segunda llamada conserva la primera marca.
	if err := db.LeaveConversation(ctx, conversationID, time.Unix(1700009999, 0).UTC()); err != nil {
		t.Fatalf("segunda salida: %v", err)
	}
	again, _, err := db.ConversationLeftAt(ctx, conversationID)
	if err != nil {
		t.Fatalf("ConversationLeftAt tras repetir: %v", err)
	}
	if !again.Equal(first) {
		t.Fatalf("la marca original debía conservarse, obtenido %v", again)
	}
}

// Pendiente menor: ApplyGroupLeave escribe salida, participantes y metadatos en
// una sola transacción.
func TestApplyGroupLeaveWritesStateInOneTransaction(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "apply_leave.db"))
	if err != nil {
		t.Fatalf("abriendo base: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	seedGroupWithMessage(t, db, "wa_group_apply_leave")
	if err := db.ReplaceParticipants(ctx, "wa_group_apply_leave", []domain.GroupParticipant{
		{ConversationID: "wa_group_apply_leave", RemoteID: "yo", DisplayName: "Yo", Role: domain.RoleMember, IsSelf: true},
	}); err != nil {
		t.Fatalf("participantes: %v", err)
	}
	if err := db.ApplyGroupLeave(ctx, "wa_group_apply_leave", time.Unix(1700000000, 0), "Grupo renombrado", "desc", "https://cdn/a.png"); err != nil {
		t.Fatalf("ApplyGroupLeave: %v", err)
	}
	conv, err := db.GetConversationByID(ctx, "wa_group_apply_leave")
	if err != nil {
		t.Fatalf("conv: %v", err)
	}
	if conv.GetLeftAtUnix() != 1700000000 {
		t.Fatalf("left_at debía ser 1700000000, fue %d", conv.GetLeftAtUnix())
	}
	if conv.GetTitle() != "Grupo renombrado" {
		t.Fatalf("título debía actualizarse, fue %q", conv.GetTitle())
	}
	participants, err := db.ListParticipants(ctx, "wa_group_apply_leave")
	if err != nil {
		t.Fatalf("participantes: %v", err)
	}
	if len(participants) != 0 {
		t.Fatalf("los participantes debían quedar vacíos, quedaron %d", len(participants))
	}
	// El historial no se toca.
	msgs, err := db.GetMessagesByConversation(ctx, "wa_group_apply_leave", 10, "")
	if err != nil || len(msgs) == 0 {
		t.Fatalf("los mensajes debían conservarse: %v len=%d", err, len(msgs))
	}
	// Un id vacío no toca nada.
	if err := db.ApplyGroupLeave(ctx, "   ", time.Now(), "x", "", ""); err == nil {
		t.Fatalf("id vacío debía fallar")
	}
}
