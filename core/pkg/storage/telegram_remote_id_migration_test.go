package storage

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
)

// seedContact inserta un contacto mínimo para poder colgar canales de él.
func seedContact(t *testing.T, db *DB, id, name string) {
	t.Helper()
	if _, err := db.conn.Exec(`INSERT INTO contacts (id, display_name) VALUES (?, ?)`, id, name); err != nil {
		t.Fatalf("insertando contacto %s: %v", id, err)
	}
}

// seedChannel inserta un canal como lo haría la versión con el bug (o el plugin).
func seedChannel(t *testing.T, db *DB, id, contactID, provider, accountID, remoteID string) {
	t.Helper()
	if _, err := db.conn.Exec(`
		INSERT INTO contact_channels (id, contact_id, provider, account_id, remote_id)
		VALUES (?, ?, ?, ?, ?)
	`, id, contactID, provider, accountID, remoteID); err != nil {
		t.Fatalf("insertando canal %s/%s: %v", provider, remoteID, err)
	}
}

func remoteIDOf(t *testing.T, db *DB, channelID string) string {
	t.Helper()
	var remoteID string
	if err := db.QueryRowContext(context.Background(),
		`SELECT remote_id FROM contact_channels WHERE id = ?`, channelID).Scan(&remoteID); err != nil {
		t.Fatalf("leyendo canal %s: %v", channelID, err)
	}
	return remoteID
}

// S3: una base escrita por el ingest 1:1 (que guardaba el id de Telegram como
// teléfono) se repara al arrancar, y sólo cambia el remote_id del canal.
// seedOneToOneOwner le da a un canal el hilo 1:1 que la migración necesita como
// evidencia: una conversación sin prefijo de peer de Telegram con un mensaje de ese canal.
func seedOneToOneOwner(t *testing.T, db *DB, channelID string) {
	t.Helper()
	ctx := context.Background()
	convID := "conv-" + channelID
	if err := db.EnsureConversation(ctx, &domain.Conversation{ID: convID}); err != nil {
		t.Fatalf("creando conversación %s: %v", convID, err)
	}
	if err := db.SaveMessage(ctx, &domain.Message{
		ID:              convID + "-msg",
		ConversationID:  convID,
		ChannelID:       channelID,
		RemoteMessageID: "r1",
		SenderType:      domain.SenderContact,
		ContentType:     domain.ContentTypeText,
		Status:          domain.StatusDelivered,
		SentAt:          time.Unix(1700000000, 0),
	}); err != nil {
		t.Fatalf("guardando mensaje de %s: %v", channelID, err)
	}
}

func TestTelegramPhoneLikeRemoteIDIsRepairedOnStartup(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy_telegram.db")

	db, err := NewDB(dbPath)
	if err != nil {
		t.Fatalf("NewDB: %v", err)
	}

	seedContact(t, db, "c-tg", "Persona TG")
	seedContact(t, db, "c-wa", "Persona WA")
	// Fila escrita por el bug: el id canónico u<id> quedó como +<dígitos>. El hilo 1:1
	// que la migración usa como evidencia lo crea este mismo test más abajo.
	seedChannel(t, db, "ch-legacy", "c-tg", "telegram", "tg-1", "+1825028508")
	// Fila de Telegram ya canónica: no se toca.
	seedChannel(t, db, "ch-canonical", "c-tg", "telegram", "tg-1", "u1825028509")
	// Id de tema: no se toca.
	seedChannel(t, db, "ch-topic", "c-tg", "telegram", "tg-1", "c1825028510_topic_3")
	// Otro proveedor con forma de teléfono: no se toca.
	seedChannel(t, db, "ch-wa", "c-wa", "whatsapp", "wa-1", "+1825028511")

	// S4: la conversación y su mensaje referencian el canal legacy y deben sobrevivir.
	if _, err := db.conn.Exec(`
		INSERT INTO conversations (id, contact_id, title, active_channel_id)
		VALUES ('c-tg', 'c-tg', 'Persona TG', 'ch-legacy')
	`); err != nil {
		t.Fatalf("insertando conversación: %v", err)
	}
	if _, err := db.conn.Exec(`
		INSERT INTO messages (id, conversation_id, channel_id, remote_message_id, sender_type, body, content_type, status, sent_at)
		VALUES ('m-1', 'c-tg', 'ch-legacy', 'rm-1', 'contact', 'hola', 'text', 'delivered', '2024-01-01 00:00:00')
	`); err != nil {
		t.Fatalf("insertando mensaje: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("cerrando la base legacy: %v", err)
	}

	reopened, err := NewDB(dbPath)
	if err != nil {
		t.Fatalf("reabriendo la base legacy: %v", err)
	}
	defer reopened.Close()

	if got := remoteIDOf(t, reopened, "ch-legacy"); got != "u1825028508" {
		t.Fatalf("el id legacy debió repararse a u1825028508, obtuvo %q", got)
	}
	if got := remoteIDOf(t, reopened, "ch-canonical"); got != "u1825028509" {
		t.Fatalf("el id canónico cambió: %q", got)
	}
	if got := remoteIDOf(t, reopened, "ch-topic"); got != "c1825028510_topic_3" {
		t.Fatalf("el id de tema cambió: %q", got)
	}
	if got := remoteIDOf(t, reopened, "ch-wa"); got != "+1825028511" {
		t.Fatalf("el id de WhatsApp cambió: %q", got)
	}

	// Nada más se toca: conversaciones, mensajes y vínculos siguen ahí.
	if got := countRows(t, reopened, `SELECT COUNT(*) FROM conversations`); got != 1 {
		t.Fatalf("se esperaba 1 conversación, obtuvo %d", got)
	}
	if got := countRows(t, reopened, `SELECT COUNT(*) FROM messages`); got != 1 {
		t.Fatalf("se esperaba 1 mensaje, obtuvo %d", got)
	}
	if got := countRows(t, reopened, `SELECT COUNT(*) FROM contact_channels`); got != 4 {
		t.Fatalf("se esperaban 4 canales, obtuvo %d", got)
	}
	if got := countRows(t, reopened, `SELECT COUNT(*) FROM messages WHERE channel_id = 'ch-legacy'`); got != 1 {
		t.Fatalf("el mensaje debió seguir ligado a su canal, filas: %d", got)
	}
}

// S3: la reparación es idempotente: un segundo arranque no cambia nada.
func TestTelegramPhoneLikeRemoteIDRepairIsIdempotent(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy_telegram_idempotent.db")

	db, err := NewDB(dbPath)
	if err != nil {
		t.Fatalf("NewDB: %v", err)
	}
	seedContact(t, db, "c-tg", "Persona TG")
	seedChannel(t, db, "ch-legacy", "c-tg", "telegram", "tg-1", "+1825028508")
	seedOneToOneOwner(t, db, "ch-legacy")
	if err := db.Close(); err != nil {
		t.Fatalf("cerrando la base legacy: %v", err)
	}

	first, err := NewDB(dbPath)
	if err != nil {
		t.Fatalf("primer arranque: %v", err)
	}
	if got := remoteIDOf(t, first, "ch-legacy"); got != "u1825028508" {
		t.Fatalf("primer arranque: se esperaba u1825028508, obtuvo %q", got)
	}
	if err := first.Close(); err != nil {
		t.Fatalf("cerrando tras el primer arranque: %v", err)
	}

	second, err := NewDB(dbPath)
	if err != nil {
		t.Fatalf("segundo arranque: %v", err)
	}
	defer second.Close()
	if got := remoteIDOf(t, second, "ch-legacy"); got != "u1825028508" {
		t.Fatalf("segundo arranque: el id cambió a %q", got)
	}
	if got := countRows(t, second, `SELECT COUNT(*) FROM contact_channels`); got != 1 {
		t.Fatalf("el segundo arranque duplicó canales: %d", got)
	}
	if got := countRows(t, second, `SELECT COUNT(*) FROM contact_channels WHERE remote_id LIKE '+%'`); got != 0 {
		t.Fatalf("quedaron filas en forma teléfono: %d", got)
	}
}

// captureStdout ejecuta fn y devuelve lo que escribió en stdout.
func captureStdout(t *testing.T, fn func()) string {
	t.Helper()
	old := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("creando pipe: %v", err)
	}
	os.Stdout = w
	defer func() { os.Stdout = old }()

	fn()

	if err := w.Close(); err != nil {
		t.Fatalf("cerrando pipe: %v", err)
	}
	out, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("leyendo stdout: %v", err)
	}
	return string(out)
}

// S3: cuando la fila canónica ya existe para el mismo (provider, account_id), no se
// fusiona ni se borra ninguna: se deja la legacy, se registra una línea y se cuenta
// como omitida. La colisión se evalúa por cuenta, no por proveedor.
func TestTelegramPhoneLikeRemoteIDCollisionIsSkipped(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "legacy_telegram_collision.db"))
	if err != nil {
		t.Fatalf("NewDB: %v", err)
	}
	defer db.Close()

	seedContact(t, db, "c-legacy", "Contacto legacy")
	seedContact(t, db, "c-canonical", "Contacto canónico")
	seedContact(t, db, "c-other-account", "Contacto otra cuenta")
	// Misma cuenta: ya existe la forma canónica.
	seedChannel(t, db, "ch-legacy", "c-legacy", "telegram", "tg-1", "+1825028508")
	seedOneToOneOwner(t, db, "ch-legacy")
	seedChannel(t, db, "ch-canonical", "c-canonical", "telegram", "tg-1", "u1825028508")
	// Otra cuenta del mismo proveedor: no es colisión, se repara.
	seedChannel(t, db, "ch-other-account", "c-other-account", "telegram", "tg-2", "+1825028508")
	seedOneToOneOwner(t, db, "ch-other-account")

	var repaired, skipped int
	out := captureStdout(t, func() {
		var migErr error
		repaired, skipped, migErr = db.migrateTelegramPhoneLikeRemoteIDs()
		if migErr != nil {
			t.Fatalf("migrando: %v", migErr)
		}
	})
	if repaired != 1 || skipped != 1 {
		t.Fatalf("se esperaba reparar 1 y omitir 1, obtuvo reparados=%d omitidos=%d", repaired, skipped)
	}
	if !strings.Contains(out, "omitido") || !strings.Contains(out, "+1825028508") {
		t.Fatalf("se esperaba una línea registrando la omisión, obtuvo %q", out)
	}

	// Ninguna de las dos filas en colisión se pierde ni cambia de contacto.
	if got := remoteIDOf(t, db, "ch-legacy"); got != "+1825028508" {
		t.Fatalf("la fila legacy en colisión cambió a %q", got)
	}
	if got := remoteIDOf(t, db, "ch-canonical"); got != "u1825028508" {
		t.Fatalf("la fila canónica en colisión cambió a %q", got)
	}
	if got := countRows(t, db, `SELECT COUNT(*) FROM contact_channels WHERE provider = 'telegram' AND account_id = 'tg-1'`); got != 2 {
		t.Fatalf("la colisión debió conservar 2 filas, hay %d", got)
	}
	if got := remoteIDOf(t, db, "ch-other-account"); got != "u1825028508" {
		t.Fatalf("la fila de la otra cuenta debió repararse, obtuvo %q", got)
	}

	// Una segunda pasada vuelve a omitir la colisión sin tocar los datos.
	out = captureStdout(t, func() {
		var migErr error
		repaired, skipped, migErr = db.migrateTelegramPhoneLikeRemoteIDs()
		if migErr != nil {
			t.Fatalf("segunda migración: %v", migErr)
		}
	})
	if repaired != 0 || skipped != 1 {
		t.Fatalf("segunda pasada: se esperaba reparar 0 y omitir 1, obtuvo reparados=%d omitidos=%d", repaired, skipped)
	}
	if got := remoteIDOf(t, db, "ch-legacy"); got != "+1825028508" {
		t.Fatalf("segunda pasada: la fila legacy cambió a %q", got)
	}
	if got := countRows(t, db, `SELECT COUNT(*) FROM contact_channels`); got != 3 {
		t.Fatalf("segunda pasada: canales=%d", got)
	}
}

// La comparación de colisión usa account_id directo porque la columna es NOT NULL: no
// existe una fila canónica con cuenta NULL que la comparación pueda perder. Este test
// fija esa invariante del esquema, de la que depende esa consulta.
func TestContactChannelAccountIDIsNotNull(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "channels_account_not_null.db"))
	if err != nil {
		t.Fatalf("NewDB: %v", err)
	}
	defer db.Close()

	rows, err := db.conn.Query(`PRAGMA table_info(contact_channels)`)
	if err != nil {
		t.Fatalf("leyendo el esquema: %v", err)
	}
	defer rows.Close()

	var found bool
	for rows.Next() {
		var cid int
		var name, ctype string
		var notNull, pk int
		var dflt *string
		if err := rows.Scan(&cid, &name, &ctype, &notNull, &dflt, &pk); err != nil {
			t.Fatalf("scan: %v", err)
		}
		if name == "account_id" {
			found = true
			if notNull != 1 {
				t.Fatalf("account_id debía ser NOT NULL: la consulta de colisión compara la columna directo")
			}
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("filas: %v", err)
	}
	if !found {
		t.Fatal("no existe la columna account_id en contact_channels")
	}

	// Y con una cuenta real, la colisión se detecta igual (caso normal del esquema).
	seedContact(t, db, "c1", "Persona")
	seedChannel(t, db, "ch-legacy", "c1", "telegram", "", "+444")
	seedOneToOneOwner(t, db, "ch-legacy")
	seedChannel(t, db, "ch-canonical", "c1", "telegram", "", "u444")
	repaired, skipped, err := db.migrateTelegramPhoneLikeRemoteIDs()
	if err != nil {
		t.Fatalf("migración: %v", err)
	}
	if repaired != 0 || skipped != 1 {
		t.Fatalf("se esperaba repaired=0 skipped=1, obtuvo repaired=%d skipped=%d", repaired, skipped)
	}
}

// El caso mayoritario de la base real: filas de Telegram con id tipo teléfono y sin
// mensajes. No se pueden atribuir a una persona, un chat básico ni un supergrupo, así que
// se informan y se dejan intactas en lugar de renombrarlas a "u<dígitos>".
func TestTelegramPhoneLikeRemoteIDWithoutChannelHistoryIsNotRepaired(t *testing.T) {
	db, err := NewDB(filepath.Join(t.TempDir(), "legacy_telegram_orphans.db"))
	if err != nil {
		t.Fatalf("NewDB: %v", err)
	}
	defer db.Close()

	seedContact(t, db, "c1", "Persona")
	seedChannel(t, db, "ch-orphan", "c1", "telegram", "tg-1", "+1000259466")
	// Sin mensajes: no hay forma de probar que era 1:1, así que no se toca.
	seedChannel(t, db, "ch-repairable", "c1", "telegram", "tg-1", "+1825028508")
	seedOneToOneOwner(t, db, "ch-repairable")

	repaired, skipped, err := db.migrateTelegramPhoneLikeRemoteIDs()
	if err != nil {
		t.Fatalf("migración: %v", err)
	}
	if repaired != 1 || skipped != 0 {
		t.Fatalf("se esperaba repaired=1 skipped=0, obtuvo repaired=%d skipped=%d", repaired, skipped)
	}
	if got := remoteIDOf(t, db, "ch-orphan"); got != "+1000259466" {
		t.Fatalf("una fila sin historial no debía renombrarse, obtuvo %q", got)
	}
	if got := remoteIDOf(t, db, "ch-repairable"); got != "u1825028508" {
		t.Fatalf("la fila con hilo 1:1 debía repararse, obtuvo %q", got)
	}
}
