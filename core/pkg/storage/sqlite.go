package storage

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	_ "modernc.org/sqlite"
)

// DB envuelve la conexión a la base de datos SQLite.
type DB struct {
	conn *sql.DB
	// secrets guarda las credenciales de las cuentas fuera de SQLite (keyring del SO).
	// nil = fallback: las credenciales quedan en la columna accounts.credentials.
	secrets SecretStore
	// mediaDir delimita qué archivos locales puede borrar DeleteMessage / Clear / DeleteConversation.
	// Vacío = no borrar archivos del disco (evita eliminar documentos originales del usuario).
	mediaDir string
}

// SetMediaDir configura el directorio de caché gestionado por conduitd.
func (d *DB) SetMediaDir(dir string) {
	d.mediaDir = strings.TrimSpace(dir)
}

func isPathWithinDir(baseDir, filePath string) bool {
	if strings.TrimSpace(baseDir) == "" || strings.TrimSpace(filePath) == "" {
		return false
	}
	absBase, err := filepath.Abs(baseDir)
	if err != nil {
		return false
	}
	absFile, err := filepath.Abs(filePath)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(absBase, absFile)
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (d *DB) removeManagedAttachmentFiles(ctx context.Context, paths []string) {
	if strings.TrimSpace(d.mediaDir) == "" || len(paths) == 0 {
		return
	}
	seen := make(map[string]struct{}, len(paths))
	for _, p := range paths {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if _, dup := seen[p]; dup {
			continue
		}
		seen[p] = struct{}{}
		if !isPathWithinDir(d.mediaDir, p) {
			continue
		}
		var refs int
		if err := d.conn.QueryRowContext(ctx, "SELECT COUNT(*) FROM attachments WHERE local_path = ? OR thumbnail_path = ?", p, p).Scan(&refs); err != nil {
			continue
		}
		if refs == 0 {
			_ = os.Remove(p)
		}
	}
}

// NewDB inicializa o abre la base de datos SQLite y ejecuta las migraciones DDL.
func NewDB(dbPath string) (*DB, error) {
	if dbPath != ":memory:" && !strings.HasPrefix(dbPath, "file:") {
		dir := filepath.Dir(dbPath)
		if err := os.MkdirAll(dir, 0755); err != nil {
			return nil, fmt.Errorf("no se pudo crear el directorio de la base de datos: %w", err)
		}
	}

	dsn := sqliteDSN(dbPath)
	conn, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("error al abrir base de datos sqlite: %w", err)
	}

	if isInMemorySQLitePath(dbPath) {
		// En SQLite cada conexión a :memory: crea una base distinta; limitar el pool
		// a 1 conexión evita que goroutines concurrentes caigan en una DB sin migrar
		// y asegura que PRAGMA foreign_keys = ON aplique siempre.
		conn.SetMaxOpenConns(1)
		conn.SetMaxIdleConns(1)
	} else {
		// En modernc.org/sqlite los pragmas por Exec solo aplican a una conexión del pool;
		// configurarlos en el DSN garantiza busy_timeout y WAL en todas las conexiones.
		conn.SetMaxOpenConns(10)
		conn.SetMaxIdleConns(5)
	}

	// Fallback explícito para :memory: o DSNs especiales
	_, _ = conn.Exec("PRAGMA journal_mode = WAL;")
	_, _ = conn.Exec("PRAGMA busy_timeout = 10000;")
	_, _ = conn.Exec("PRAGMA synchronous = NORMAL;")
	_, _ = conn.Exec("PRAGMA foreign_keys = ON;")

	db := &DB{conn: conn}
	if err := db.migrate(); err != nil {
		conn.Close()
		return nil, fmt.Errorf("error al ejecutar migraciones: %w", err)
	}

	return db, nil
}

func isInMemorySQLitePath(dbPath string) bool {
	if dbPath == "" || dbPath == ":memory:" {
		return true
	}
	if strings.Contains(dbPath, "cache=shared") {
		return false
	}
	return strings.HasPrefix(dbPath, "file::memory:") || strings.Contains(dbPath, "mode=memory")
}

func sqliteDSN(dbPath string) string {
	if dbPath == "" || dbPath == ":memory:" {
		return dbPath
	}
	pragmas := "_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=foreign_keys(1)"
	if strings.Contains(dbPath, "?") {
		return dbPath + "&" + pragmas
	}
	return dbPath + "?" + pragmas
}

// Close cierra la conexión.
func (d *DB) Close() error {
	return d.conn.Close()
}

// QueryRowContext ejecuta una consulta de fila única contra la base de datos SQLite.
func (d *DB) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	return d.conn.QueryRowContext(ctx, query, args...)
}

func (d *DB) migrate() error {
	query := `
	CREATE TABLE IF NOT EXISTS contacts (
		id TEXT PRIMARY KEY,
		display_name TEXT NOT NULL,
		avatar_url TEXT,
		email TEXT,
		phone TEXT,
		name_locked INTEGER NOT NULL DEFAULT 0,
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
	);

	CREATE TABLE IF NOT EXISTS contact_channels (
		id TEXT PRIMARY KEY,
		contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
		provider TEXT NOT NULL,
		account_id TEXT NOT NULL DEFAULT '',
		remote_id TEXT NOT NULL,
		handle TEXT,
		is_preferred BOOLEAN DEFAULT FALSE,
		metadata TEXT,
		UNIQUE(provider, account_id, remote_id)
	);

	CREATE TABLE IF NOT EXISTS conversations (
		id TEXT PRIMARY KEY,
		contact_id TEXT REFERENCES contacts(id),
		is_group BOOLEAN DEFAULT FALSE,
		title TEXT NOT NULL,
		last_message_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		active_channel_id TEXT REFERENCES contact_channels(id),
		server_id TEXT,
		server_name TEXT,
		parent_channel_id TEXT,
		channel_type TEXT,
		avatar_url TEXT,
		position INTEGER DEFAULT 0,
		description TEXT NOT NULL DEFAULT '',
		-- Instante (unix, segundos) en que se salió del grupo; NULL = todavía se participa.
		left_at INTEGER
	);

	-- Snapshot de miembros de un grupo. Se reemplaza entero en cada refresco y las
	-- FK en cascada se aplican porque las conexiones abren con foreign_keys = ON.
	CREATE TABLE IF NOT EXISTS conversation_participants (
		conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
		remote_id TEXT NOT NULL,
		contact_id TEXT NOT NULL DEFAULT '',
		provider TEXT NOT NULL DEFAULT '',
		account_id TEXT NOT NULL DEFAULT '',
		channel_id TEXT NOT NULL DEFAULT '',
		display_name TEXT NOT NULL DEFAULT '',
		phone TEXT NOT NULL DEFAULT '',
		handle TEXT NOT NULL DEFAULT '',
		avatar_url TEXT NOT NULL DEFAULT '',
		role TEXT NOT NULL DEFAULT 'unknown',
		is_self INTEGER NOT NULL DEFAULT 0,
		updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		PRIMARY KEY (conversation_id, remote_id)
	);

	CREATE TABLE IF NOT EXISTS messages (
		id TEXT PRIMARY KEY,
		conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
		channel_id TEXT NOT NULL REFERENCES contact_channels(id),
		remote_message_id TEXT NOT NULL,
		sender_type TEXT NOT NULL,
		body TEXT,
		content_type TEXT NOT NULL,
		status TEXT NOT NULL,
		sent_at DATETIME NOT NULL,
		received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		reply_to_message_id TEXT REFERENCES messages(id),
		metadata TEXT,
		UNIQUE(channel_id, remote_message_id)
	);

	CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
		body,
		content='messages',
		content_rowid='rowid'
	);

	-- Triggers para mantener FTS5 sincronizado
	CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
		INSERT INTO messages_fts(rowid, body) VALUES (new.rowid, new.body);
	END;

	CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
		INSERT INTO messages_fts(messages_fts, rowid, body) VALUES('delete', old.rowid, old.body);
	END;

	CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF body ON messages BEGIN
		INSERT INTO messages_fts(messages_fts, rowid, body) VALUES('delete', old.rowid, old.body);
		INSERT INTO messages_fts(rowid, body) VALUES (new.rowid, new.body);
	END;

	CREATE TABLE IF NOT EXISTS attachments (
		id TEXT PRIMARY KEY,
		message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
		file_name TEXT,
		mime_type TEXT NOT NULL,
		file_size INTEGER,
		local_path TEXT,
		download_status TEXT NOT NULL,
		checksum TEXT,
		expires_at DATETIME
	);

	CREATE TABLE IF NOT EXISTS message_reactions (
		message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
		sender_id TEXT NOT NULL,
		emoji TEXT NOT NULL,
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		PRIMARY KEY (message_id, sender_id, emoji)
	);

	CREATE TABLE IF NOT EXISTS favorite_stickers (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL DEFAULT '',
		tags TEXT NOT NULL DEFAULT '',
		file_path TEXT NOT NULL,
		mime_type TEXT NOT NULL DEFAULT 'image/webp',
		file_size INTEGER NOT NULL DEFAULT 0,
		checksum TEXT NOT NULL DEFAULT '',
		is_animated INTEGER NOT NULL DEFAULT 0,
		use_count INTEGER NOT NULL DEFAULT 0,
		last_used_at INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL DEFAULT 0
	);
	CREATE INDEX IF NOT EXISTS idx_favorite_stickers_usage ON favorite_stickers(use_count DESC, last_used_at DESC, created_at DESC);
	`
	if _, err := d.conn.Exec(query); err != nil {
		return err
	}

	// Migraciones seguras para bases de datos existentes
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN server_id TEXT;")
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN server_name TEXT;")
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN parent_channel_id TEXT;")
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN channel_type TEXT;")
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN avatar_url TEXT;")
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN position INTEGER DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN description TEXT NOT NULL DEFAULT '';")
	// Marca de salida de un grupo. Las bases previas quedan en NULL (no se salió),
	// conservando todas sus conversaciones y mensajes.
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN left_at INTEGER;")
	// Fase 3: organización de chats (archivar, silenciar, fijar, no leído, TTL) y carpetas.
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN muted_until INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN unread_marked INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE conversations ADD COLUMN disappearing_ttl INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE messages ADD COLUMN is_starred INTEGER NOT NULL DEFAULT 0;")
	// Fase 4: metadatos ricos de adjuntos (dimensiones, duración, waveform, etc.).
	_, _ = d.conn.Exec("ALTER TABLE attachments ADD COLUMN width INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE attachments ADD COLUMN height INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE attachments ADD COLUMN duration_seconds INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE attachments ADD COLUMN waveform TEXT NOT NULL DEFAULT '[]';")
	_, _ = d.conn.Exec("ALTER TABLE attachments ADD COLUMN is_voice INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE attachments ADD COLUMN is_animated INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE attachments ADD COLUMN thumbnail_path TEXT;")
	_, _ = d.conn.Exec("ALTER TABLE attachments ADD COLUMN view_once INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE attachments ADD COLUMN has_spoiler INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE attachments ADD COLUMN album_id TEXT NOT NULL DEFAULT '';")
	_, _ = d.conn.Exec(`CREATE TABLE IF NOT EXISTS folders (
		id TEXT PRIMARY KEY,
		provider TEXT NOT NULL DEFAULT '',
		account_id TEXT NOT NULL DEFAULT '',
		remote_id TEXT NOT NULL DEFAULT '',
		title TEXT NOT NULL DEFAULT '',
		position INTEGER NOT NULL DEFAULT 0,
		filter_json TEXT NOT NULL DEFAULT '',
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
	);`)
	_, _ = d.conn.Exec("CREATE INDEX IF NOT EXISTS idx_folders_account ON folders(provider, account_id);")
	// Fase 6: estados/historias capturados (solo lectura) y metadatos de eventos.
	_, _ = d.conn.Exec(`CREATE TABLE IF NOT EXISTS status_updates (
		id TEXT PRIMARY KEY,
		provider TEXT NOT NULL DEFAULT '',
		account_id TEXT NOT NULL DEFAULT '',
		remote_jid TEXT NOT NULL DEFAULT '',
		sender_name TEXT NOT NULL DEFAULT '',
		avatar_url TEXT NOT NULL DEFAULT '',
		text TEXT NOT NULL DEFAULT '',
		content_type TEXT NOT NULL DEFAULT 'text',
		media_path TEXT NOT NULL DEFAULT '',
		background_color TEXT NOT NULL DEFAULT '',
		posted_at_unix INTEGER NOT NULL DEFAULT 0,
		expires_at_unix INTEGER NOT NULL DEFAULT 0,
		viewed INTEGER NOT NULL DEFAULT 0,
		is_own INTEGER NOT NULL DEFAULT 0
	);`)
	_, _ = d.conn.Exec("CREATE INDEX IF NOT EXISTS idx_status_provider ON status_updates(provider, account_id);")
	// Fase 5: mensajes programados localmente por el scheduler de conduitd.
	_, _ = d.conn.Exec(`CREATE TABLE IF NOT EXISTS scheduled_messages (
		id TEXT PRIMARY KEY,
		conversation_id TEXT NOT NULL,
		body TEXT NOT NULL DEFAULT '',
		schedule_at_unix INTEGER NOT NULL,
		silent INTEGER NOT NULL DEFAULT 0,
		request_json TEXT NOT NULL DEFAULT '{}',
		attempts INTEGER NOT NULL DEFAULT 0,
		last_error TEXT NOT NULL DEFAULT '',
		created_at INTEGER NOT NULL DEFAULT 0
	);`)
	_, _ = d.conn.Exec("CREATE INDEX IF NOT EXISTS idx_scheduled_due ON scheduled_messages(schedule_at_unix);")
	_, _ = d.conn.Exec("CREATE INDEX IF NOT EXISTS idx_scheduled_conv ON scheduled_messages(conversation_id);")
	_, _ = d.conn.Exec("CREATE INDEX IF NOT EXISTS idx_conversation_participants_contact ON conversation_participants(contact_id);")
	_, _ = d.conn.Exec("ALTER TABLE contacts ADD COLUMN email TEXT;")
	_, _ = d.conn.Exec("ALTER TABLE contacts ADD COLUMN phone TEXT;")
	_, _ = d.conn.Exec("ALTER TABLE contacts ADD COLUMN name_locked INTEGER NOT NULL DEFAULT 0;")
	// Remitente remoto de cada mensaje (WhatsApp exige el participante para marcar leídos en grupos)
	// y marca de leído local todavía no confirmado por el proveedor.
	_, _ = d.conn.Exec("ALTER TABLE messages ADD COLUMN sender_remote_id TEXT;")
	_, _ = d.conn.Exec("ALTER TABLE messages ADD COLUMN read_sync_pending INTEGER NOT NULL DEFAULT 0;")
	_, _ = d.conn.Exec("ALTER TABLE attachments ADD COLUMN remote_ref TEXT;")
	_, _ = d.conn.Exec("CREATE INDEX IF NOT EXISTS idx_messages_read_sync ON messages(conversation_id) WHERE read_sync_pending = 1;")

	// Una identidad canónica (email/teléfono) no puede pertenecer a dos contactos.
	// El índice es parcial: los contactos sin identidad asignada no participan.
	_, _ = d.conn.Exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_email_identity ON contacts(email) WHERE email IS NOT NULL AND email <> '';")
	_, _ = d.conn.Exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_phone_identity ON contacts(phone) WHERE phone IS NOT NULL AND phone <> '';")

	// Índices de alto rendimiento para consultas inmediatas
	_, _ = d.conn.Exec("CREATE INDEX IF NOT EXISTS idx_messages_conv_sent ON messages(conversation_id, sent_at);")
	_, _ = d.conn.Exec("CREATE INDEX IF NOT EXISTS idx_conversations_last_msg ON conversations(last_message_at DESC);")
	_, _ = d.conn.Exec("CREATE INDEX IF NOT EXISTS idx_reactions_message ON message_reactions(message_id);")

	if err := d.EnsureAccountAndSettingsTables(); err != nil {
		return err
	}

	if err := d.migrateContactChannelsAccountID(); err != nil {
		return fmt.Errorf("error migrando account_id en contact_channels: %w", err)
	}
	if err := d.migrateContactChannelsNullableContactID(); err != nil {
		return fmt.Errorf("error permitiendo contact_id NULL en contact_channels: %w", err)
	}
	_, _ = d.conn.Exec("CREATE INDEX IF NOT EXISTS idx_contact_channels_contact ON contact_channels(contact_id);")

	// El ingest 1:1 guardó los ids canónicos de Telegram como teléfonos ("+<dígitos>"):
	// se devuelven a su forma "u<dígitos>" antes de que el ingest los vuelva a buscar.
	if _, _, err := d.migrateTelegramPhoneLikeRemoteIDs(); err != nil {
		fmt.Printf("[storage] advertencia reparando ids de Telegram: %v\n", err)
	}

	// Reparar temas de foro en bases existentes que hayan quedado con channel_type='group' o título pisado por el servidor
	_, _ = d.conn.Exec(`
		UPDATE conversations
		SET channel_type = 'forum',
		    parent_channel_id = server_id
		WHERE id LIKE '%_topic_%'
		  AND (channel_type = 'group' OR coalesce(parent_channel_id, '') = '');
	`)
	_, _ = d.conn.Exec(`
		UPDATE conversations
		SET title = 'Tema ' || substr(id, instr(id, '_topic_') + 7)
		WHERE id LIKE '%_topic_%'
		  AND (title = server_name OR title = '' OR title = id);
	`)

	if err := d.purgeTopicContacts(); err != nil {
		fmt.Printf("[storage] advertencia purgando contactos de temas: %v\n", err)
	}

	if _, err := d.CleanupNonPersonContacts(context.Background()); err != nil {
		fmt.Printf("[storage] advertencia limpiando contactos no-persona: %v\n", err)
	}

	if err := d.cleanupAndMergeWhatsAppLIDs(); err != nil {
		fmt.Printf("[storage] advertencia en migración y unificación de LIDs: %v\n", err)
	}

	// Bases anteriores a la unificación de hilos pueden tener varias conversaciones
	// 1 a 1 para el mismo contacto. Se consolidan en cada arranque (idempotente).
	if err := d.ConsolidateDuplicateDMConversations(context.Background()); err != nil {
		fmt.Printf("[storage] advertencia consolidando hilos duplicados: %v\n", err)
	}

	if err := d.EnsureAccountAndSettingsTables(); err != nil {
		return err
	}
	// Tablas normalizadas de encuestas (polls, poll_options, poll_votes) y
	// migración de las encuestas legacy guardadas en messages.metadata.
	if err := d.EnsurePollTables(); err != nil {
		return err
	}
	// Borradores locales por conversación.
	return d.EnsureDraftTable()
}

// migrateContactChannelsAccountID reconstruye contact_channels en bases existentes para añadir
// account_id y actualizar la restricción única a UNIQUE(provider, account_id, remote_id) sin pérdida de datos.
func (d *DB) migrateContactChannelsAccountID() error {
	rows, err := d.conn.Query("PRAGMA table_info(contact_channels);")
	if err != nil {
		return err
	}
	hasAccountID := false
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err == nil {
			if name == "account_id" {
				hasAccountID = true
			}
		}
	}
	rows.Close()
	if !hasAccountID {
		if err := d.rebuildContactChannels(`CREATE TABLE contact_channels_new (
			id TEXT PRIMARY KEY,
			contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
			provider TEXT NOT NULL,
			account_id TEXT NOT NULL DEFAULT '',
			remote_id TEXT NOT NULL,
			handle TEXT,
			is_preferred BOOLEAN DEFAULT FALSE,
			metadata TEXT,
			UNIQUE(provider, account_id, remote_id)
		);`,
			`INSERT INTO contact_channels_new (id, contact_id, provider, account_id, remote_id, handle, is_preferred, metadata)
		 SELECT id, CASE WHEN contact_id IN (SELECT id FROM contacts) THEN contact_id ELSE NULL END,
		        provider, '', remote_id, handle, is_preferred, metadata FROM contact_channels;`); err != nil {
			return err
		}
	}

	return d.backfillContactChannelsAccountID()
}

// migrateContactChannelsNullableContactID reconstruye contact_channels en bases antiguas para quitar el
// NOT NULL de contact_id: los canales sin contacto (grupos, temas) usan NULL y así la FK no los rechaza.
func (d *DB) migrateContactChannelsNullableContactID() error {
	rows, err := d.conn.Query("PRAGMA table_info(contact_channels);")
	if err != nil {
		return err
	}
	notNull := false
	for rows.Next() {
		var cid int
		var name, colType string
		var notNullFlag int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &colType, &notNullFlag, &dflt, &pk); err == nil {
			if name == "contact_id" && notNullFlag == 1 {
				notNull = true
			}
		}
	}
	rows.Close()
	if !notNull {
		return nil
	}
	return d.rebuildContactChannels(`CREATE TABLE contact_channels_new (
		id TEXT PRIMARY KEY,
		contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
		provider TEXT NOT NULL,
		account_id TEXT NOT NULL DEFAULT '',
		remote_id TEXT NOT NULL,
		handle TEXT,
		is_preferred BOOLEAN DEFAULT FALSE,
		metadata TEXT,
		UNIQUE(provider, account_id, remote_id)
	);`,
		`INSERT INTO contact_channels_new (id, contact_id, provider, account_id, remote_id, handle, is_preferred, metadata)
	 SELECT id,
	        CASE WHEN contact_id IN (SELECT id FROM contacts) THEN contact_id ELSE NULL END,
	        provider, account_id, remote_id, handle, is_preferred, metadata
	 FROM contact_channels;`)
}

// rebuildContactChannels recrea contact_channels en una conexión dedicada con
// foreign_keys desactivado: DROP TABLE sobre una tabla referenciada por messages
// y conversations dispararía borrados en cascada o fallaría con FK activo. Las
// filas cuyo contact_id apunta a un contacto inexistente quedan con NULL.
func (d *DB) rebuildContactChannels(createStmt, copyStmt string) error {
	ctx := context.Background()
	conn, err := d.conn.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	if _, err := conn.ExecContext(ctx, "PRAGMA foreign_keys = OFF;"); err != nil {
		return err
	}
	defer func() { _, _ = conn.ExecContext(ctx, "PRAGMA foreign_keys = ON;") }()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, stmt := range []string{
		createStmt,
		copyStmt,
		`DROP TABLE contact_channels;`,
		`ALTER TABLE contact_channels_new RENAME TO contact_channels;`,
	} {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// backfillContactChannelsAccountID assigns legacy contact_channels rows with empty account_id
// to the primary (connected or first) account for that provider when one exists.
func (d *DB) backfillContactChannelsAccountID() error {
	accRows, err := d.conn.Query(`
		SELECT id, LOWER(provider)
		FROM accounts
		ORDER BY CASE WHEN status = 'connected' THEN 0 ELSE 1 END, created_at ASC
	`)
	if err != nil {
		return err
	}
	primaryByProvider := make(map[string]string)
	for accRows.Next() {
		var id, prov string
		if err := accRows.Scan(&id, &prov); err != nil {
			accRows.Close()
			return err
		}
		if prov != "" && id != "" {
			if _, exists := primaryByProvider[prov]; !exists {
				primaryByProvider[prov] = id
			}
		}
	}
	if err := accRows.Err(); err != nil {
		accRows.Close()
		return err
	}
	accRows.Close()

	for prov, accID := range primaryByProvider {
		if _, err := d.conn.Exec(`
			UPDATE contact_channels
			SET account_id = ?
			WHERE provider = ?
			  AND account_id = ''
			  AND NOT EXISTS (
				SELECT 1 FROM contact_channels cc2
				WHERE cc2.provider = contact_channels.provider
				  AND cc2.account_id = ?
				  AND cc2.remote_id = contact_channels.remote_id
			  )
		`, accID, prov, accID); err != nil {
			return err
		}
	}
	return nil
}

// migrateTelegramPhoneLikeRemoteIDs repara los canales de Telegram cuyo remote_id quedó
// como "+<dígitos>" porque el ingest 1:1 les aplicaba NormalizeIdentifier, y los devuelve
// a su forma canónica "u<dígitos>", que es de donde vinieron. Es idempotente y no toca
// otros proveedores, ids ya canónicos ni ids de tema. Si la forma canónica ya existe para
// el mismo (provider, account_id) se dejan ambas filas y se cuenta como omitida: elegir
// cuál borrar es una decisión de datos que no corresponde tomar a la migración.
func (d *DB) migrateTelegramPhoneLikeRemoteIDs() (repaired, skipped int, err error) {
	rows, err := d.conn.Query(`
		SELECT ch.id, coalesce(ch.account_id, ''), ch.remote_id,
		       EXISTS (
				SELECT 1
				FROM messages m
				JOIN conversations cv ON cv.id = m.conversation_id
				WHERE m.channel_id = ch.id AND cv.id NOT LIKE 'telegram:%'
		       ) AS one_to_one_owner
		FROM contact_channels ch
		WHERE LOWER(ch.provider) = 'telegram'
		  AND ch.remote_id GLOB '+[0-9]*';
	`)
	if err != nil {
		return 0, 0, err
	}

	// Sólo se repara lo que se puede probar 1:1: la fila tiene mensajes y su conversación
	// no lleva prefijo de peer de Telegram (u/g/c). Un id "+<dígitos>" pelado no dice por
	// sí solo si era una persona, un chat básico o un supergrupo, y en la base real hay
	// cientos de filas sin mensajes: renombrarlas a "u<dígitos>" inventaría un dato.
	type legacyTelegramChannel struct {
		id        string
		accountID string
		remoteID  string
		oneToOne  bool
	}
	var legacy []legacyTelegramChannel
	for rows.Next() {
		var ch legacyTelegramChannel
		if scanErr := rows.Scan(&ch.id, &ch.accountID, &ch.remoteID, &ch.oneToOne); scanErr != nil {
			rows.Close()
			return 0, 0, scanErr
		}
		legacy = append(legacy, ch)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return 0, 0, err
	}
	rows.Close()

	ambiguous := 0
	for _, ch := range legacy {
		// Sólo la forma exacta "+<dígitos>": descarta ids de tema y cualquier otra forma.
		digits := strings.TrimPrefix(ch.remoteID, "+")
		if strings.Contains(ch.remoteID, "_topic_") || !isAllDigits(digits) {
			continue
		}
		// Sin hilo 1:1 comprobable no se puede saber qué prefijo le corresponde.
		if !ch.oneToOne {
			ambiguous++
			continue
		}

		canonical := "u" + digits
		var existingID string
		err := d.conn.QueryRow(`
			SELECT id FROM contact_channels
			WHERE LOWER(provider) = 'telegram' AND account_id = ? AND remote_id = ?;
		`, ch.accountID, canonical).Scan(&existingID)
		if err == nil {
			// Colisión con la fila canónica: no se fusiona ni se borra ninguna.
			fmt.Printf("[storage] canal de Telegram %q omitido: ya existe %q en la cuenta %q\n", ch.remoteID, canonical, ch.accountID)
			skipped++
			continue
		}
		if err != sql.ErrNoRows {
			return repaired, skipped, err
		}

		if _, err := d.conn.Exec(`UPDATE contact_channels SET remote_id = ? WHERE id = ?`, canonical, ch.id); err != nil {
			return repaired, skipped, err
		}
		repaired++
	}
	if ambiguous > 0 {
		fmt.Printf("[storage] canales de Telegram con id tipo teléfono sin hilo 1:1 comprobable: %d (sin tocar)\n", ambiguous)
	}

	if repaired > 0 || skipped > 0 {
		fmt.Printf("[storage] ids de Telegram reparados: %d (omitidos por colisión: %d)\n", repaired, skipped)
	}
	return repaired, skipped, nil
}

// isAllDigits informa si todos los caracteres de s son dígitos ASCII y s no está vacío.
func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// cleanupAndMergeWhatsAppLIDs unifica contactos y conversaciones duplicadas entre canales @lid y @s.whatsapp.net,
// y restablece el last_message_at de conversaciones de contactos sin mensajes al timestamp real de su último mensaje.
func (d *DB) cleanupAndMergeWhatsAppLIDs() error {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	waDbPath := filepath.Join(homeDir, ".local", "share", "conduit", "whatsapp", "session.db")
	if _, err := os.Stat(waDbPath); err != nil {
		// No existe aún sesión de WhatsApp, nada que migrar
		return nil
	}

	// Adjuntar la base de datos de whatsmeow temporalmente
	attachQuery := fmt.Sprintf("ATTACH DATABASE '%s' AS wa_session;", waDbPath)
	if _, err := d.conn.Exec(attachQuery); err != nil {
		return fmt.Errorf("error adjuntando wa session: %w", err)
	}
	defer func() {
		_, _ = d.conn.Exec("DETACH DATABASE wa_session;")
	}()

	// 1. Encontrar todos los canales @lid que tienen un mapeo a Phone Number en whatsmeow_lid_map
	rows, err := d.conn.Query(`
		SELECT 
			cc_lid.id, cc_lid.contact_id, cc_lid.remote_id,
			lm.pn,
			coalesce(cc_pn.id, ''), coalesce(cc_pn.contact_id, '')
		FROM contact_channels cc_lid
		JOIN wa_session.whatsmeow_lid_map lm ON lm.lid = replace(cc_lid.remote_id, '@lid', '')
		LEFT JOIN contact_channels cc_pn ON cc_pn.remote_id = lm.pn || '@s.whatsapp.net'
		WHERE cc_lid.remote_id LIKE '%@lid';
	`)
	if err != nil {
		return fmt.Errorf("error consultando canales lid mapeables: %w", err)
	}
	defer rows.Close()

	type lidMergePair struct {
		lidChannelID string
		lidContactID string
		lidRemoteID  string
		pn           string
		pnChannelID  string
		pnContactID  string
	}

	var pairs []lidMergePair
	for rows.Next() {
		var p lidMergePair
		if err := rows.Scan(&p.lidChannelID, &p.lidContactID, &p.lidRemoteID, &p.pn, &p.pnChannelID, &p.pnContactID); err != nil {
			return err
		}
		pairs = append(pairs, p)
	}
	rows.Close()

	for _, p := range pairs {
		targetContactID := p.pnContactID
		targetChannelID := p.pnChannelID

		// Si no existe canal de PN, actualizar el remote_id del canal lid para que sea el PN canónico
		if targetChannelID == "" {
			canonicalRemoteID := p.pn + "@s.whatsapp.net"
			_, _ = d.conn.Exec("UPDATE contact_channels SET remote_id = ? WHERE id = ?", canonicalRemoteID, p.lidChannelID)
			continue
		}

		// Si ya existe un canal de PN y pertenecen a contactos diferentes, fusionar los contactos y mensajes
		if targetContactID != "" && targetContactID != p.lidContactID {
			// Reasignar mensajes que apuntaban a la conversación del contacto @lid
			_, _ = d.conn.Exec("UPDATE messages SET conversation_id = ? WHERE conversation_id = ?", targetContactID, p.lidContactID)
			// Reasignar mensajes que tenían como channel_id el canal @lid al canal PN
			_, _ = d.conn.Exec("UPDATE messages SET channel_id = ? WHERE channel_id = ?", targetChannelID, p.lidChannelID)
			// Eliminar el canal @lid redundante
			_, _ = d.conn.Exec("DELETE FROM contact_channels WHERE id = ?", p.lidChannelID)
			// Los miembros del grupo viajan con la conversación canónica
			_ = d.MoveParticipants(context.Background(), p.lidContactID, targetContactID)
			// Eliminar la conversación duplicada del contacto @lid
			_, _ = d.conn.Exec("DELETE FROM conversations WHERE id = ?", p.lidContactID)
			// Eliminar el contacto @lid redundante
			_, _ = d.conn.Exec("DELETE FROM contacts WHERE id = ?", p.lidContactID)
		} else if targetContactID != "" && targetContactID == p.lidContactID {
			// Mismo contacto pero dos canales: reasignar mensajes al canal PN y eliminar el canal LID
			_, _ = d.conn.Exec("UPDATE messages SET channel_id = ? WHERE channel_id = ?", targetChannelID, p.lidChannelID)
			_, _ = d.conn.Exec("DELETE FROM contact_channels WHERE id = ?", p.lidChannelID)
		}
	}

	// 2. Corregir last_message_at en todas las conversaciones de contactos que fueron contaminadas con time.Now()
	// Las conversaciones con mensajes reales toman el max(sent_at).
	// Las conversaciones sin mensajes se colocan en 1970-01-01 para no tapar los chats con actividad.
	_, _ = d.conn.Exec(`
		UPDATE conversations
		SET last_message_at = coalesce(
			(SELECT max(sent_at) FROM messages WHERE conversation_id = conversations.id),
			'1970-01-01 00:00:00'
		)
		WHERE is_group = 0;
	`)

	return nil
}

// SaveMessage almacena un mensaje de forma idempotente.
func (d *DB) SaveMessage(ctx context.Context, msg *domain.Message) error {
	receivedAt := msg.ReceivedAt
	if receivedAt.IsZero() {
		receivedAt = time.Now()
	}
	// time.Time.String() incluye la lectura monotónica del proceso; el driver la
	// persiste y ensucia el formato. Se quita para que todos los timestamps
	// guarden el mismo formato.
	sentAt := stripMonotonic(msg.SentAt)
	receivedAt = stripMonotonic(receivedAt)

	msg.Metadata = d.buildMessageMetadataJSON(msg)

	// 1. Si ya existe un mensaje con este ID específico, actualizarlo
	var existingID string
	err := d.conn.QueryRowContext(ctx, "SELECT id FROM messages WHERE id = ?", msg.ID).Scan(&existingID)
	if err == nil && existingID != "" {
		_, err := d.conn.ExecContext(ctx, `
			UPDATE messages 
			SET remote_message_id = CASE WHEN ? != '' THEN ? ELSE remote_message_id END,
			    status = CASE WHEN status = 'read' THEN 'read' ELSE ? END,
			    body = ?,
			    content_type = CASE WHEN ? != '' AND ? != 'text' THEN ? ELSE content_type END,
			    metadata = CASE WHEN ? != '' THEN ? ELSE metadata END
			WHERE id = ?`,
			msg.RemoteMessageID, msg.RemoteMessageID, string(msg.Status), msg.Body,
			string(msg.ContentType), string(msg.ContentType), string(msg.ContentType),
			msg.Metadata, msg.Metadata, msg.ID,
		)
		if err != nil {
			return fmt.Errorf("error actualizando mensaje por id: %w", err)
		}
		if err := d.saveMessagePoll(ctx, msg.ID, msg); err != nil {
			return err
		}
		_, _ = d.conn.ExecContext(ctx, "UPDATE conversations SET last_message_at = ? WHERE id = ?", sentAt, msg.ConversationID)
		return nil
	}

	// 2. Si ya existe un mensaje con este remote_message_id en este canal, actualizarlo
	if msg.RemoteMessageID != "" {
		err = d.conn.QueryRowContext(ctx, "SELECT id FROM messages WHERE channel_id = ? AND remote_message_id = ?", msg.ChannelID, msg.RemoteMessageID).Scan(&existingID)
		if err == nil && existingID != "" {
			_, err := d.conn.ExecContext(ctx, `
				UPDATE messages 
				SET status = CASE WHEN status = 'read' THEN 'read' ELSE ? END, 
				    body = ?,
				    content_type = CASE WHEN ? != '' AND ? != 'text' THEN ? ELSE content_type END,
				    metadata = CASE WHEN ? != '' THEN ? ELSE metadata END,
				    sender_remote_id = coalesce(sender_remote_id, ?)
				WHERE id = ?`,
				string(msg.Status), msg.Body,
				string(msg.ContentType), string(msg.ContentType), string(msg.ContentType),
				msg.Metadata, msg.Metadata,
				nullIfEmpty(msg.SenderRemoteID), existingID,
			)
			if err != nil {
				return fmt.Errorf("error actualizando mensaje por remote_id: %w", err)
			}
			if err := d.saveMessagePoll(ctx, existingID, msg); err != nil {
				return err
			}
			_, _ = d.conn.ExecContext(ctx, "UPDATE conversations SET last_message_at = ? WHERE id = ?", sentAt, msg.ConversationID)
			return nil
		}
	}

	// 3. Si es un mensaje saliente ('me') y ya existe un mensaje reciente 'out-%' con el mismo body en la misma conversación,
	// asociar el remote_message_id real a ese mensaje existente para evitar duplicación
	if msg.SenderType == domain.SenderMe && msg.RemoteMessageID != "" && !strings.HasPrefix(msg.RemoteMessageID, "out-") {
		var outMsgID string
		err = d.conn.QueryRowContext(ctx, `
			SELECT id FROM messages 
			WHERE conversation_id = ? AND sender_type = 'me' AND remote_message_id LIKE 'out-%' AND body = ? 
			ORDER BY sent_at DESC LIMIT 1`,
			msg.ConversationID, msg.Body,
		).Scan(&outMsgID)
		if err == nil && outMsgID != "" {
			_, err := d.conn.ExecContext(ctx, `
				UPDATE messages 
				SET remote_message_id = ?, status = ?
				WHERE id = ?`,
				msg.RemoteMessageID, string(msg.Status), outMsgID,
			)
			if err != nil {
				return fmt.Errorf("error vinculando remote_message_id a out- mensaje: %w", err)
			}
			if err := d.saveMessagePoll(ctx, outMsgID, msg); err != nil {
				return err
			}
			_, _ = d.conn.ExecContext(ctx, "UPDATE conversations SET last_message_at = ? WHERE id = ?", sentAt, msg.ConversationID)
			return nil
		}
	}

	// 4. Si no existe, insertar nuevo de forma idempotente
	if msg.Metadata == "" {
		metaMap := make(map[string]any)
		// Las encuestas viven en las tablas polls/poll_options/poll_votes, no en
		// metadata: así un voto o poll_update no pisa is_pinned/is_edited/button_rows.
		if len(msg.ButtonRows) > 0 {
			metaMap["button_rows"] = msg.ButtonRows
		}
		if msg.Location != nil {
			metaMap["location"] = msg.Location
		}
		if msg.SharedContact != nil {
			metaMap["shared_contact"] = msg.SharedContact
		}
		if msg.IsPinned {
			metaMap["is_pinned"] = true
		}
		if msg.IsForwarded {
			metaMap["is_forwarded"] = true
			if msg.ForwardedFrom != "" {
				metaMap["forwarded_from"] = msg.ForwardedFrom
			}
		}
		if msg.IsEdited {
			metaMap["is_edited"] = true
			if msg.EditedAt != nil {
				metaMap["edited_at_unix"] = msg.EditedAt.Unix()
			}
		}
		if len(metaMap) > 0 {
			if data, err := json.Marshal(metaMap); err == nil {
				msg.Metadata = string(data)
			}
		}
	}

	query := `
	INSERT INTO messages (
		id, conversation_id, channel_id, remote_message_id,
		sender_type, body, content_type, status, sent_at, received_at, reply_to_message_id, metadata, sender_remote_id
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT(channel_id, remote_message_id) DO UPDATE SET
		status=CASE WHEN messages.status = 'read' THEN 'read' ELSE excluded.status END,
		body=excluded.body,
		content_type=CASE WHEN excluded.content_type != '' AND excluded.content_type != 'text' THEN excluded.content_type ELSE messages.content_type END,
		metadata=CASE WHEN excluded.metadata != '' THEN excluded.metadata ELSE messages.metadata END;
	`
	_, err = d.conn.ExecContext(ctx, query,
		msg.ID, msg.ConversationID, msg.ChannelID, msg.RemoteMessageID,
		string(msg.SenderType), msg.Body, string(msg.ContentType), string(msg.Status),
		sentAt, receivedAt, msg.ReplyToMessageID, msg.Metadata, nullIfEmpty(msg.SenderRemoteID),
	)
	if err != nil {
		return fmt.Errorf("error guardando mensaje: %w", err)
	}

	// Guardar adjuntos si existen
	for _, att := range msg.Attachments {
		_ = d.SaveAttachment(ctx, &att)
	}

	if err := d.saveMessagePoll(ctx, msg.ID, msg); err != nil {
		return err
	}

	// Actualizar last_message_at en la conversación
	_, _ = d.conn.ExecContext(ctx, "UPDATE conversations SET last_message_at = ? WHERE id = ?", sentAt, msg.ConversationID)
	return nil
}

// saveMessagePoll guarda la encuesta del mensaje en sus tablas normalizadas si la trae.
func (d *DB) saveMessagePoll(ctx context.Context, messageID string, msg *domain.Message) error {
	if msg == nil || msg.Poll == nil {
		return nil
	}
	if err := d.UpsertPollSnapshot(ctx, messageID, msg.Poll.PollID, msg.Poll.CreatorIsMe, msg.Poll); err != nil {
		return fmt.Errorf("error guardando encuesta: %w", err)
	}
	return nil
}

// UpdateMessageMetadata actualiza la columna metadata de un mensaje (usado para encuestas y estados ricos).
func (d *DB) UpdateMessageMetadata(ctx context.Context, messageID, metadata string) error {
	_, err := d.conn.ExecContext(ctx, "UPDATE messages SET metadata = ? WHERE id = ?", metadata, messageID)
	return err
}

// UpdateMessageBody actualiza el texto de un mensaje y lo marca como editado.
func (d *DB) UpdateMessageBody(ctx context.Context, messageID, newBody string) error {
	nowUnix := time.Now().Unix()
	query := `
		UPDATE messages 
		SET body = ?,
		    metadata = json_set(
		        case when json_valid(coalesce(metadata, '')) then metadata else '{}' end,
		        '$.is_edited', json('true'),
		        '$.edited_at_unix', ?
		    )
		WHERE id = ?;
	`
	_, err := d.conn.ExecContext(ctx, query, newBody, nowUnix, messageID)
	return err
}

// DeleteMessage elimina un mensaje de la base de datos de forma permanente,
// borra los archivos locales de sus adjuntos y recalcula la actividad de la
// conversación. Las filas dependientes (adjuntos, reacciones) se eliminan por
// las FK en cascada; las respuestas que citaban al mensaje conservan su texto
// y pierden la referencia.
func (d *DB) DeleteMessage(ctx context.Context, messageID string) error {
	var conversationID string
	err := d.conn.QueryRowContext(ctx, "SELECT conversation_id FROM messages WHERE id = ?", messageID).Scan(&conversationID)
	if err != nil {
		if err == sql.ErrNoRows {
			return nil
		}
		return err
	}

	rows, err := d.conn.QueryContext(ctx, "SELECT coalesce(local_path, ''), coalesce(thumbnail_path, '') FROM attachments WHERE message_id = ?", messageID)
	if err != nil {
		return err
	}
	var paths []string
	for rows.Next() {
		var p, thumb string
		if err := rows.Scan(&p, &thumb); err == nil {
			if p != "" {
				paths = append(paths, p)
			}
			if thumb != "" {
				paths = append(paths, thumb)
			}
		}
	}
	rows.Close()

	tx, err := d.conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, "UPDATE messages SET reply_to_message_id = NULL WHERE reply_to_message_id = ?", messageID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM messages WHERE id = ?", messageID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE conversations
		SET last_message_at = coalesce(
			(SELECT max(sent_at) FROM messages WHERE conversation_id = ?),
			'1970-01-01 00:00:00'
		)
		WHERE id = ?`, conversationID, conversationID); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}

	d.removeManagedAttachmentFiles(ctx, paths)
	return nil
}

// DeleteMessageByRemoteID busca y elimina un mensaje dado su canal y remote_message_id, devolviendo el id local.
// Si channelID es vacío, busca el mensaje únicamente por remote_message_id.
func (d *DB) DeleteMessageByRemoteID(ctx context.Context, channelID, remoteMessageID string) (string, error) {
	var localID string
	var query string
	var args []any
	if channelID != "" {
		query = "SELECT id FROM messages WHERE channel_id = ? AND remote_message_id = ? LIMIT 1"
		args = []any{channelID, remoteMessageID}
	} else {
		query = "SELECT id FROM messages WHERE remote_message_id = ? LIMIT 1"
		args = []any{remoteMessageID}
	}
	err := d.conn.QueryRowContext(ctx, query, args...).Scan(&localID)
	if err != nil {
		return "", err
	}
	err = d.DeleteMessage(ctx, localID)
	return localID, err
}

func (d *DB) buildMessageMetadataJSON(msg *domain.Message) string {
	if msg.Metadata != "" {
		return msg.Metadata
	}
	metaMap := make(map[string]any)
	if len(msg.ButtonRows) > 0 {
		metaMap["button_rows"] = msg.ButtonRows
	}
	if msg.Location != nil {
		metaMap["location"] = msg.Location
	}
	if msg.SharedContact != nil {
		metaMap["shared_contact"] = msg.SharedContact
	}
	if msg.IsPinned {
		metaMap["is_pinned"] = true
	}
	if msg.IsForwarded {
		metaMap["is_forwarded"] = true
		if msg.ForwardedFrom != "" {
			metaMap["forwarded_from"] = msg.ForwardedFrom
		}
	}
	if msg.IsEdited {
		metaMap["is_edited"] = true
		if msg.EditedAt != nil {
			metaMap["edited_at_unix"] = msg.EditedAt.Unix()
		}
	}
	if len(msg.TextEntities) > 0 {
		metaMap["text_entities"] = msg.TextEntities
	}
	if msg.AlbumID != "" {
		metaMap["album_id"] = msg.AlbumID
	}
	if msg.ViewOnce {
		metaMap["view_once"] = true
	}
	if msg.HasSpoiler {
		metaMap["has_spoiler"] = true
	}
	if msg.ExpiresAt != nil {
		metaMap["expires_at_unix"] = msg.ExpiresAt.Unix()
	}
	if msg.CallEventSummary != "" {
		metaMap["call_event_summary"] = msg.CallEventSummary
	}
	if msg.CallEventState != "" {
		metaMap["call_event_state"] = msg.CallEventState
	}
	if msg.Event != nil {
		metaMap["event"] = msg.Event
	}
	if len(metaMap) > 0 {
		if data, err := json.Marshal(metaMap); err == nil {
			return string(data)
		}
	}
	return ""
}

// SetMessagePinned actualiza el estado fijado de un mensaje.
func (d *DB) SetMessagePinned(ctx context.Context, messageID string, pinned bool) error {
	pinnedVal := "false"
	if pinned {
		pinnedVal = "true"
	}
	query := `
		UPDATE messages
		SET metadata = json_set(
		    case when json_valid(coalesce(metadata, '')) then metadata else '{}' end,
		    '$.is_pinned', json(?)
		)
		WHERE id = ?;
	`
	_, err := d.conn.ExecContext(ctx, query, pinnedVal, messageID)
	return err
}

// SaveAttachment guarda un adjunto multimedia en la base de datos (upsert por id).
// Un adjunto ya 'cached' con archivo local es pegajoso: un guardado posterior que no trae
// archivo (remote_only, failed, downloading o ruta vacía) conserva estado y ruta. La remote_ref
// solo se completa cuando la almacenada está vacía.
func (d *DB) SaveAttachment(ctx context.Context, att *domain.Attachment) error {
	query := `
	INSERT INTO attachments (id, message_id, file_name, mime_type, file_size, local_path, download_status, checksum, remote_ref,
	                         expires_at, width, height, duration_seconds, waveform, is_voice, is_animated, thumbnail_path, view_once, has_spoiler, album_id)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT(id) DO UPDATE SET
		file_name=excluded.file_name,
		mime_type=excluded.mime_type,
		file_size=CASE WHEN ` + stickyCached + ` THEN attachments.file_size ELSE excluded.file_size END,
		local_path=CASE WHEN ` + stickyCached + ` THEN attachments.local_path ELSE excluded.local_path END,
		download_status=CASE WHEN ` + stickyCached + ` THEN attachments.download_status ELSE excluded.download_status END,
		checksum=excluded.checksum,
		remote_ref=CASE WHEN coalesce(attachments.remote_ref, '') = '' THEN excluded.remote_ref ELSE attachments.remote_ref END,
		expires_at=coalesce(excluded.expires_at, attachments.expires_at),
		width=CASE WHEN excluded.width > 0 THEN excluded.width ELSE attachments.width END,
		height=CASE WHEN excluded.height > 0 THEN excluded.height ELSE attachments.height END,
		duration_seconds=CASE WHEN excluded.duration_seconds > 0 THEN excluded.duration_seconds ELSE attachments.duration_seconds END,
		waveform=CASE WHEN excluded.waveform <> '[]' THEN excluded.waveform ELSE attachments.waveform END,
		is_voice=CASE WHEN excluded.is_voice THEN 1 ELSE attachments.is_voice END,
		is_animated=CASE WHEN excluded.is_animated THEN 1 ELSE attachments.is_animated END,
		thumbnail_path=CASE WHEN coalesce(excluded.thumbnail_path, '') <> '' THEN excluded.thumbnail_path ELSE attachments.thumbnail_path END,
		view_once=CASE WHEN excluded.view_once THEN 1 ELSE attachments.view_once END,
		has_spoiler=CASE WHEN excluded.has_spoiler THEN 1 ELSE attachments.has_spoiler END,
		album_id=CASE WHEN excluded.album_id <> '' THEN excluded.album_id ELSE attachments.album_id END;
	`
	var expires any
	if att.ExpiresAt != nil {
		// Se guarda como Unix entero: portable con CAST/strftime y consistente con la limpieza.
		expires = att.ExpiresAt.Unix()
	}
	_, err := d.conn.ExecContext(ctx, query,
		att.ID, att.MessageID, att.FileName, att.MimeType, att.FileSize,
		att.LocalPath, string(att.DownloadStatus), att.Checksum, att.RemoteRef,
		expires, att.Width, att.Height, att.DurationSeconds, encodeWaveform(att.Waveform),
		boolToInt(att.IsVoice), boolToInt(att.IsAnimated), nullIfEmpty(att.ThumbnailPath),
		boolToInt(att.ViewOnce), boolToInt(att.HasSpoiler), att.AlbumID,
	)
	return err
}

// stickyCached es la condición SQL que indica que la fila almacenada está cacheada con archivo
// y el guardado entrante no trae un archivo propio.
const stickyCached = `(attachments.download_status = 'cached' AND coalesce(attachments.local_path, '') <> ''
		AND (excluded.download_status <> 'cached' OR coalesce(excluded.local_path, '') = ''))`

// GetAttachmentByID retorna un adjunto (incluida su remote_ref) o sql.ErrNoRows si no existe.
func (d *DB) GetAttachmentByID(ctx context.Context, id string) (*domain.Attachment, error) {
	var att domain.Attachment
	var localPath, statusStr, waveformRaw, thumbnail string
	var expiresUnix int64
	var isVoice, isAnimated, viewOnce, hasSpoiler int
	err := d.conn.QueryRowContext(ctx, `
		SELECT id, message_id, coalesce(file_name, ''), mime_type, coalesce(file_size, 0), coalesce(local_path, ''),
		       download_status, coalesce(checksum, ''), coalesce(remote_ref, ''),
		       coalesce(width, 0), coalesce(height, 0), coalesce(duration_seconds, 0), coalesce(waveform, '[]'),
		       coalesce(is_voice, 0), coalesce(is_animated, 0), coalesce(thumbnail_path, ''),
		       coalesce(view_once, 0), coalesce(has_spoiler, 0), coalesce(album_id, ''),
		       coalesce(CAST(expires_at AS INTEGER), 0)
		FROM attachments WHERE id = ?`, id).Scan(
		&att.ID, &att.MessageID, &att.FileName, &att.MimeType, &att.FileSize, &localPath, &statusStr, &att.Checksum, &att.RemoteRef,
		&att.Width, &att.Height, &att.DurationSeconds, &waveformRaw, &isVoice, &isAnimated, &thumbnail,
		&viewOnce, &hasSpoiler, &att.AlbumID, &expiresUnix)
	if err != nil {
		return nil, err
	}
	if localPath != "" {
		att.LocalPath = &localPath
	}
	att.DownloadStatus = domain.DownloadStatus(statusStr)
	att.Waveform = decodeWaveform(waveformRaw)
	att.IsVoice = isVoice != 0
	att.IsAnimated = isAnimated != 0
	att.ThumbnailPath = thumbnail
	att.ViewOnce = viewOnce != 0
	att.HasSpoiler = hasSpoiler != 0
	if expiresUnix > 0 {
		t := time.Unix(expiresUnix, 0)
		att.ExpiresAt = &t
	}
	return &att, nil
}

// UpdateAttachmentDownload actualiza el estado de descarga, la ruta local y el tamaño de un adjunto.
// Un localPath nil deja la ruta en NULL; un fileSize <= 0 conserva el tamaño almacenado.
func (d *DB) UpdateAttachmentDownload(ctx context.Context, id string, status domain.DownloadStatus, localPath *string, fileSize int64) error {
	_, err := d.conn.ExecContext(ctx, `
		UPDATE attachments
		SET download_status = ?, local_path = ?, file_size = CASE WHEN ? > 0 THEN ? ELSE file_size END
		WHERE id = ?`, string(status), localPath, fileSize, fileSize, id)
	return err
}

// GetMessageWithAttachments carga un mensaje por id junto con sus adjuntos.
func (d *DB) GetMessageWithAttachments(ctx context.Context, id string) (*domain.Message, error) {
	msg, err := d.FindMessageByID(ctx, id)
	if err != nil {
		return nil, err
	}
	atts, err := d.GetAttachmentsByMessageIDs(ctx, []string{id})
	if err != nil {
		return nil, err
	}
	msg.Attachments = atts[id]
	return msg, nil
}

// GetAttachmentsByMessageIDs retorna los adjuntos asociados a una lista de IDs de mensajes.
func (d *DB) GetAttachmentsByMessageIDs(ctx context.Context, messageIDs []string) (map[string][]domain.Attachment, error) {
	result := make(map[string][]domain.Attachment)
	if len(messageIDs) == 0 {
		return result, nil
	}

	placeholders := make([]string, len(messageIDs))
	args := make([]any, len(messageIDs))
	for i, id := range messageIDs {
		placeholders[i] = "?"
		args[i] = id
	}

	query := fmt.Sprintf(`
		SELECT id, message_id, coalesce(file_name, ''), mime_type, coalesce(file_size, 0), coalesce(local_path, ''),
		       download_status, coalesce(checksum, ''), coalesce(remote_ref, ''),
		       coalesce(width, 0), coalesce(height, 0), coalesce(duration_seconds, 0), coalesce(waveform, '[]'),
		       coalesce(is_voice, 0), coalesce(is_animated, 0), coalesce(thumbnail_path, ''),
		       coalesce(view_once, 0), coalesce(has_spoiler, 0), coalesce(album_id, ''),
		       coalesce(CAST(expires_at AS INTEGER), 0)
		FROM attachments
		WHERE message_id IN (%s)
	`, strings.Join(placeholders, ","))

	rows, err := d.conn.QueryContext(ctx, query, args...)
	if err != nil {
		return result, err
	}
	defer rows.Close()

	for rows.Next() {
		var att domain.Attachment
		var localPath, statusStr, waveformRaw, thumbnail string
		var isVoice, isAnimated, viewOnce, hasSpoiler int
		var expiresUnix int64
		if err := rows.Scan(&att.ID, &att.MessageID, &att.FileName, &att.MimeType, &att.FileSize, &localPath, &statusStr, &att.Checksum, &att.RemoteRef,
			&att.Width, &att.Height, &att.DurationSeconds, &waveformRaw, &isVoice, &isAnimated, &thumbnail,
			&viewOnce, &hasSpoiler, &att.AlbumID, &expiresUnix); err != nil {
			return result, err
		}
		if localPath != "" {
			att.LocalPath = &localPath
		}
		att.DownloadStatus = domain.DownloadStatus(statusStr)
		att.Waveform = decodeWaveform(waveformRaw)
		att.IsVoice = isVoice != 0
		att.IsAnimated = isAnimated != 0
		att.ThumbnailPath = thumbnail
		att.ViewOnce = viewOnce != 0
		att.HasSpoiler = hasSpoiler != 0
		if expiresUnix > 0 {
			t := time.Unix(expiresUnix, 0)
			att.ExpiresAt = &t
		}
		result[att.MessageID] = append(result[att.MessageID], att)
	}
	return result, nil
}

// SearchMessages realiza búsqueda de texto completo con FTS5.
// escapeFTS5Query convierte texto libre en una consulta FTS5 segura: cada término
// se encierra en comillas dobladas para que la sintaxis del usuario (comillas, OR,
// NOT, paréntesis, guiones) no rompa el MATCH y se busque literalmente.
func escapeFTS5Query(query string) string {
	fields := strings.Fields(query)
	if len(fields) == 0 {
		return ""
	}
	terms := make([]string, 0, len(fields))
	for _, f := range fields {
		terms = append(terms, `"`+strings.ReplaceAll(f, `"`, `""`)+`"`)
	}
	return strings.Join(terms, " ")
}

// SearchMessageFilters acota la búsqueda global de mensajes.
type SearchMessageFilters struct {
	ConversationID string
	Provider       string
	Sender         string
	SinceUnix      int64
	UntilUnix      int64
	HasMedia       bool
}

func (d *DB) SearchMessages(ctx context.Context, query string, limit int) ([]domain.Message, error) {
	return d.SearchMessagesFiltered(ctx, query, limit, SearchMessageFilters{})
}

func (d *DB) SearchMessagesFiltered(ctx context.Context, query string, limit int, f SearchMessageFilters) ([]domain.Message, error) {
	safeQuery := escapeFTS5Query(query)
	if safeQuery == "" {
		return nil, nil
	}
	sqlQuery := `
	SELECT m.id, m.conversation_id, m.channel_id, m.remote_message_id,
	       m.sender_type, m.body, m.content_type, m.status, m.sent_at, m.received_at
	FROM messages m
	JOIN messages_fts fts ON m.rowid = fts.rowid
	JOIN conversations c ON c.id = m.conversation_id
	WHERE messages_fts MATCH ?`
	args := []any{safeQuery}
	if f.ConversationID != "" {
		sqlQuery += ` AND m.conversation_id = ?`
		args = append(args, f.ConversationID)
	}
	if f.Provider != "" {
		sqlQuery += ` AND coalesce(
			(SELECT ch.provider FROM contact_channels ch WHERE ch.id = c.active_channel_id),
			(SELECT ch.provider FROM contact_channels ch WHERE ch.contact_id = c.contact_id ORDER BY ch.is_preferred DESC LIMIT 1),
			'') = ?`
		args = append(args, f.Provider)
	}
	if f.Sender != "" {
		if strings.EqualFold(f.Sender, "me") {
			sqlQuery += ` AND m.sender_type IN ('me', 'USER', 'OUTGOING')`
		} else {
			sqlQuery += ` AND (m.sender_remote_id = ? OR lower(coalesce(m.sender_remote_id, '')) LIKE ? OR m.sender_type = ?)`
			args = append(args, f.Sender, "%"+strings.ToLower(f.Sender)+"%", f.Sender)
		}
	}
	if f.SinceUnix > 0 {
		sqlQuery += ` AND m.sent_at >= ?`
		args = append(args, time.Unix(f.SinceUnix, 0))
	}
	if f.UntilUnix > 0 {
		sqlQuery += ` AND m.sent_at <= ?`
		args = append(args, time.Unix(f.UntilUnix, 0))
	}
	if f.HasMedia {
		sqlQuery += ` AND EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id)`
	}
	sqlQuery += `
	ORDER BY m.sent_at DESC
	LIMIT ?;`
	args = append(args, limit)
	rows, err := d.conn.QueryContext(ctx, sqlQuery, args...)
	if err != nil {
		return nil, fmt.Errorf("error en busqueda FTS5: %w", err)
	}
	defer rows.Close()

	var results []domain.Message
	for rows.Next() {
		var m domain.Message
		var senderType, contentType, status string
		if err := rows.Scan(
			&m.ID, &m.ConversationID, &m.ChannelID, &m.RemoteMessageID,
			&senderType, &m.Body, &contentType, &status, &m.SentAt, &m.ReceivedAt,
		); err != nil {
			return nil, err
		}
		m.SenderType = domain.SenderType(senderType)
		m.ContentType = domain.ContentType(contentType)
		m.Status = domain.MessageStatus(status)
		results = append(results, m)
	}
	return results, nil
}

// purgeTopicContacts removes misclassified forum topic contacts ("Tema ...")
// created by earlier syncs and converts their conversations into forum channels.
func (d *DB) purgeTopicContacts() error {
	rows, err := d.conn.Query(`
		SELECT id, coalesce(contact_id, ''), provider, remote_id
		FROM contact_channels
		WHERE remote_id LIKE '%_topic_%';
	`)
	if err != nil {
		return err
	}
	type topicChan struct {
		id        string
		contactID string
		provider  string
		remoteID  string
	}
	var chans []topicChan
	for rows.Next() {
		var tc topicChan
		if scanErr := rows.Scan(&tc.id, &tc.contactID, &tc.provider, &tc.remoteID); scanErr == nil {
			chans = append(chans, tc)
		}
	}
	rows.Close()

	for _, tc := range chans {
		idx := strings.Index(tc.remoteID, "_topic_")
		if idx <= 0 {
			continue
		}
		serverID := tc.remoteID[:idx]
		canonicalID := tc.provider + ":" + tc.remoteID

		var canonicalExists int
		_ = d.conn.QueryRow(`SELECT COUNT(*) FROM conversations WHERE id = ?`, canonicalID).Scan(&canonicalExists)

		// Find any misclassified DM conversations linked to this topic contact or channel.
		convRows, convErr := d.conn.Query(`
			SELECT id FROM conversations
			WHERE active_channel_id = ? OR (? <> '' AND contact_id = ?)
		`, tc.id, tc.contactID, tc.contactID)
		var convIDs []string
		if convErr == nil {
			for convRows.Next() {
				var cid string
				if convRows.Scan(&cid) == nil {
					convIDs = append(convIDs, cid)
				}
			}
			convRows.Close()
		}

		for _, cid := range convIDs {
			if cid == canonicalID {
				_, _ = d.conn.Exec(`
					UPDATE conversations
					SET is_group = 1,
					    contact_id = NULL,
					    channel_type = 'forum',
					    server_id = coalesce(nullif(server_id, ''), ?),
					    parent_channel_id = coalesce(nullif(parent_channel_id, ''), ?)
					WHERE id = ?
				`, serverID, serverID, cid)
				continue
			}
			if canonicalExists > 0 {
				_, _ = d.conn.Exec(`UPDATE OR IGNORE messages SET conversation_id = ? WHERE conversation_id = ?`, canonicalID, cid)
				_ = d.MoveParticipants(context.Background(), cid, canonicalID)
				_, _ = d.conn.Exec(`DELETE FROM conversations WHERE id = ?`, cid)
			} else {
				_, _ = d.conn.Exec(`
					UPDATE conversations
					SET is_group = 1,
					    contact_id = NULL,
					    channel_type = 'forum',
					    server_id = coalesce(nullif(server_id, ''), ?),
					    parent_channel_id = coalesce(nullif(parent_channel_id, ''), ?)
					WHERE id = ?
				`, serverID, serverID, cid)
			}
		}

		if tc.contactID != "" {
			_, _ = d.conn.Exec(`UPDATE contact_channels SET contact_id = NULL WHERE id = ?`, tc.id)
			var remaining int
			_ = d.conn.QueryRow(`SELECT COUNT(*) FROM contact_channels WHERE contact_id = ?`, tc.contactID).Scan(&remaining)
			if remaining == 0 {
				_, _ = d.conn.Exec(`DELETE FROM contacts WHERE id = ?`, tc.contactID)
			}
		}
	}

	// Repair any topic conversations missing or having contaminated server_id / parent_channel_id / is_group.
	topicConvRows, err := d.conn.Query(`
		SELECT id FROM conversations
		WHERE id LIKE '%_topic_%'
		  AND (coalesce(server_id, '') = '' OR server_id LIKE '%_topic_%' OR parent_channel_id LIKE '%_topic_%' OR is_group = 0 OR contact_id IS NOT NULL)
	`)
	if err == nil {
		var ids []string
		for topicConvRows.Next() {
			var id string
			if topicConvRows.Scan(&id) == nil {
				ids = append(ids, id)
			}
		}
		topicConvRows.Close()
		for _, id := range ids {
			raw := id
			if colon := strings.Index(raw, ":"); colon >= 0 {
				raw = raw[colon+1:]
			}
			if idx := strings.Index(raw, "_topic_"); idx > 0 {
				serverID := raw[:idx]
				_, _ = d.conn.Exec(`
					UPDATE conversations
					SET is_group = 1,
					    contact_id = NULL,
					    channel_type = 'forum',
					    server_id = ?,
					    parent_channel_id = ?
					WHERE id = ?
				`, serverID, serverID, id)
			}
		}
	}

	// Restore real topic names from contact_channels.handle when conversations.title fell back to "Tema ...".
	_, _ = d.conn.Exec(`
		UPDATE conversations
		SET title = (
			SELECT cc.handle
			FROM contact_channels cc
			WHERE cc.id = conversations.active_channel_id
		)
		WHERE id LIKE '%_topic_%'
		  AND title LIKE 'Tema %'
		  AND EXISTS (
			SELECT 1
			FROM contact_channels cc
			WHERE cc.id = conversations.active_channel_id
			  AND coalesce(cc.handle, '') <> ''
			  AND cc.handle NOT LIKE 'Tema %'
			  AND cc.handle <> coalesce(conversations.server_name, '')
			  AND cc.handle <> cc.remote_id
		  );
	`)

	// Clean up orphaned "Tema ..." contacts that have no remaining channels.
	_, _ = d.conn.Exec(`
		DELETE FROM contacts
		WHERE display_name LIKE 'Tema %'
		  AND NOT EXISTS (SELECT 1 FROM contact_channels cc WHERE cc.contact_id = contacts.id);
	`)

	return nil
}
