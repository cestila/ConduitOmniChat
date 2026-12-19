package storage

import (
	"context"
	"fmt"
)

// keyringMarker es el valor que queda en accounts.credentials cuando el secreto
// vive en el keyring del SO en lugar de SQLite.
const keyringMarker = "keyring:v1"

// SecretStore guarda secretos fuera de SQLite (keyring del SO). DeleteSecret
// debe ser idempotente: borrar una clave ausente devuelve nil.
type SecretStore interface {
	SetSecret(key, secret string) error
	GetSecret(key string) (string, error)
	DeleteSecret(key string) error
}

// SetSecretStore instala el almacén de secretos para las credenciales de cuentas.
// Se llama una sola vez al arrancar; sin llamarlo, las credenciales siguen en SQLite.
func (d *DB) SetSecretStore(s SecretStore) {
	d.secrets = s
}

func accountSecretKey(accountID string) string {
	return "account-credentials:" + accountID
}

// storeCredentials decide qué queda en la columna accounts.credentials: si hay keyring
// disponible guarda el JSON allí y deja un marcador; si falla, conserva el valor tal cual.
func (d *DB) storeCredentials(accountID, credsJSON string) string {
	if credsJSON == "" || credsJSON == keyringMarker || d.secrets == nil {
		return credsJSON
	}
	if err := d.secrets.SetSecret(accountSecretKey(accountID), credsJSON); err != nil {
		fmt.Printf("[storage] advertencia guardando credenciales de cuenta %s en keyring: %v\n", accountID, err)
		return credsJSON
	}
	return keyringMarker
}

// storeCredentialsWithRollback guarda el secreto en el keyring y devuelve una
// función de compensación: si la escritura en SQLite falla, se restaura el
// secreto anterior (o se borra el nuevo) para que SQLite y keyring no queden
// desincronizados.
func (d *DB) storeCredentialsWithRollback(accountID, credsJSON string) (string, func()) {
	if credsJSON == "" || credsJSON == keyringMarker || d.secrets == nil {
		return credsJSON, func() {}
	}
	key := accountSecretKey(accountID)
	previous, previousErr := d.secrets.GetSecret(key)
	hadPrevious := previousErr == nil
	if err := d.secrets.SetSecret(key, credsJSON); err != nil {
		fmt.Printf("[storage] advertencia guardando credenciales de cuenta %s en keyring: %v\n", accountID, err)
		return credsJSON, func() {}
	}
	rollback := func() {
		if hadPrevious {
			_ = d.secrets.SetSecret(key, previous)
			return
		}
		_ = d.secrets.DeleteSecret(key)
	}
	return keyringMarker, rollback
}

// resolveCredentials devuelve el JSON de credenciales venga de SQLite o del keyring.
// Un fallo del keyring es un error explícito: devolver credenciales vacías haría
// que la cuenta se intente conectar sin datos y fallen todas las autenticaciones.
func (d *DB) resolveCredentials(accountID, stored string) (string, error) {
	if stored != keyringMarker {
		return stored, nil
	}
	if d.secrets == nil {
		return "", fmt.Errorf("las credenciales de la cuenta %s viven en el keyring del SO y el keyring no está disponible", accountID)
	}
	secret, err := d.secrets.GetSecret(accountSecretKey(accountID))
	if err != nil {
		return "", fmt.Errorf("no se pudieron leer las credenciales de la cuenta %s del keyring: %w", accountID, err)
	}
	return secret, nil
}

// MigrateAccountSecrets mueve al keyring las credenciales que quedaron en texto plano
// en SQLite. Devuelve cuántas cuentas se migraron; las fallidas conservan su valor.
func (d *DB) MigrateAccountSecrets(ctx context.Context) (int, error) {
	if d.secrets == nil {
		return 0, nil
	}
	rows, err := d.conn.QueryContext(ctx, "SELECT id, COALESCE(credentials, '') FROM accounts")
	if err != nil {
		return 0, err
	}
	type pending struct{ id, creds string }
	var list []pending
	for rows.Next() {
		var id, creds string
		if err := rows.Scan(&id, &creds); err != nil {
			rows.Close()
			return 0, err
		}
		if creds != "" && creds != keyringMarker {
			list = append(list, pending{id, creds})
		}
	}
	rows.Close()

	migrated := 0
	for _, p := range list {
		if err := d.secrets.SetSecret(accountSecretKey(p.id), p.creds); err != nil {
			fmt.Printf("[storage] advertencia migrando credenciales de cuenta %s al keyring: %v\n", p.id, err)
			continue
		}
		if _, err := d.conn.ExecContext(ctx, "UPDATE accounts SET credentials = ? WHERE id = ?", keyringMarker, p.id); err != nil {
			return migrated, err
		}
		migrated++
	}
	return migrated, nil
}
