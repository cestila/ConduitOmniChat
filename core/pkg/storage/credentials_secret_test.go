package storage

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type fakeSecretStore struct {
	values       map[string]string
	failOn       string
	failDeleteOn string
	deleteCalls  []string
}

func newFakeSecretStore() *fakeSecretStore {
	return &fakeSecretStore{values: map[string]string{}}
}

func (f *fakeSecretStore) SetSecret(key, secret string) error {
	if f.failOn == key {
		return errors.New("keyring no disponible")
	}
	f.values[key] = secret
	return nil
}

func (f *fakeSecretStore) GetSecret(key string) (string, error) {
	v, ok := f.values[key]
	if !ok {
		return "", errors.New("not found")
	}
	return v, nil
}

func (f *fakeSecretStore) DeleteSecret(key string) error {
	f.deleteCalls = append(f.deleteCalls, key)
	if f.failDeleteOn == key {
		return errors.New("keyring no disponible")
	}
	delete(f.values, key)
	return nil
}

func newAccountDB(t *testing.T) *DB {
	t.Helper()
	db, err := NewDB(filepath.Join(t.TempDir(), "accounts.db"))
	require.NoError(t, err)
	t.Cleanup(func() { db.Close() })
	return db
}

func telegramAccount() *conduitv1.ProtoAccount {
	return &conduitv1.ProtoAccount{
		Id: "acc-1", Provider: conduitv1.Provider_PROVIDER_TELEGRAM, Label: "TG", Identifier: "+5491100000000",
		Status: "connected", Credentials: &conduitv1.ProviderCredentials{ApiId: "123", ApiHash: "hash-secreto", Password: "2fa-secreta"},
	}
}

// S2: con keyring disponible, las credenciales no quedan en texto plano en SQLite
// y la cuenta se lee completa desde el keyring.
func TestSaveAccountStoresCredentialsInSecretStore(t *testing.T) {
	db := newAccountDB(t)
	ctx := context.Background()
	store := newFakeSecretStore()
	db.SetSecretStore(store)

	acc := telegramAccount()
	require.NoError(t, db.SaveAccount(ctx, acc))

	var stored string
	require.NoError(t, db.conn.QueryRow("SELECT COALESCE(credentials, '') FROM accounts WHERE id = 'acc-1'").Scan(&stored))
	assert.Equal(t, keyringMarker, stored, "SQLite solo debe guardar el marcador")
	assert.NotContains(t, stored, "hash-secreto")
	assert.Contains(t, store.values[accountSecretKey("acc-1")], "hash-secreto")

	got, err := db.GetAccountByID(ctx, "acc-1")
	require.NoError(t, err)
	assert.Equal(t, "hash-secreto", got.GetCredentials().GetApiHash())
	assert.Equal(t, "2fa-secreta", got.GetCredentials().GetPassword())

	list, err := db.ListAccounts(ctx)
	require.NoError(t, err)
	require.Len(t, list, 1)
	assert.Equal(t, "hash-secreto", list[0].GetCredentials().GetApiHash())
}

// S2: las bases existentes migran el JSON en texto plano al keyring una sola vez.
func TestMigrateAccountSecretsMovesLegacyPlaintext(t *testing.T) {
	db := newAccountDB(t)
	ctx := context.Background()
	legacy, err := encodeCredentials(&conduitv1.ProviderCredentials{ApiHash: "hash-legacy"})
	require.NoError(t, err)
	_, err = db.conn.Exec(`INSERT INTO accounts (id, provider, label, identifier, status, credentials) VALUES ('legacy', 'TELEGRAM', 'TG', '', 'connected', ?)`, legacy)
	require.NoError(t, err)

	store := newFakeSecretStore()
	db.SetSecretStore(store)
	migrated, err := db.MigrateAccountSecrets(ctx)
	require.NoError(t, err)
	assert.Equal(t, 1, migrated)
	assert.Contains(t, store.values[accountSecretKey("legacy")], "hash-legacy")

	var stored string
	require.NoError(t, db.conn.QueryRow("SELECT COALESCE(credentials, '') FROM accounts WHERE id = 'legacy'").Scan(&stored))
	assert.Equal(t, keyringMarker, stored)

	again, err := db.MigrateAccountSecrets(ctx)
	require.NoError(t, err)
	assert.Equal(t, 0, again, "la migración es idempotente")

	acc, err := db.GetAccountByID(ctx, "legacy")
	require.NoError(t, err)
	assert.Equal(t, "hash-legacy", acc.GetCredentials().GetApiHash())
}

// S2: si el keyring falla, la cuenta sigue guardándose y leyéndose (fallback en SQLite).
func TestSaveAccountFallsBackWhenSecretStoreFails(t *testing.T) {
	db := newAccountDB(t)
	ctx := context.Background()
	store := newFakeSecretStore()
	store.failOn = accountSecretKey("acc-1")
	db.SetSecretStore(store)

	require.NoError(t, db.SaveAccount(ctx, telegramAccount()))
	var stored string
	require.NoError(t, db.conn.QueryRow("SELECT COALESCE(credentials, '') FROM accounts WHERE id = 'acc-1'").Scan(&stored))
	assert.Contains(t, stored, "hash-secreto", "sin keyring el JSON queda como respaldo")

	got, err := db.GetAccountByID(ctx, "acc-1")
	require.NoError(t, err)
	assert.Equal(t, "hash-secreto", got.GetCredentials().GetApiHash())
}

// S2: eliminar la cuenta borra también su secreto del keyring.
func TestDeleteAccountRemovesSecret(t *testing.T) {
	db := newAccountDB(t)
	ctx := context.Background()
	store := newFakeSecretStore()
	db.SetSecretStore(store)

	require.NoError(t, db.SaveAccount(ctx, telegramAccount()))
	require.Contains(t, store.values, accountSecretKey("acc-1"))

	require.NoError(t, db.DeleteAccount(ctx, "acc-1"))
	assert.NotContains(t, store.values, accountSecretKey("acc-1"))
	_, err := db.GetAccountByID(ctx, "acc-1")
	require.Error(t, err)
}

// R4-002: si el keyring falla al leer, la cuenta no se devuelve con credenciales vacías.
func TestGetAccountFailsLoudlyWhenKeyringUnavailable(t *testing.T) {
	db := newAccountDB(t)
	ctx := context.Background()
	db.SetSecretStore(newFakeSecretStore())
	require.NoError(t, db.SaveAccount(ctx, telegramAccount()))
	db.SetSecretStore(&fakeSecretStore{values: map[string]string{}})
	_, err := db.GetAccountByID(ctx, "acc-1")
	require.Error(t, err)
	_, err = db.ListAccounts(ctx)
	require.Error(t, err)
	db.SetSecretStore(nil)
	_, err = db.GetAccountByID(ctx, "acc-1")
	require.Error(t, err)
}

// R4-003: si el borrado del secreto falla, DeleteAccount lo informa en vez de callarlo.
func TestDeleteAccountSurfacesKeyringDeleteFailure(t *testing.T) {
	db := newAccountDB(t)
	ctx := context.Background()
	store := newFakeSecretStore()
	db.SetSecretStore(store)
	require.NoError(t, db.SaveAccount(ctx, telegramAccount()))
	store.failDeleteOn = accountSecretKey("acc-1")

	err := db.DeleteAccount(ctx, "acc-1")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "keyring")
	_, getErr := db.GetAccountByID(ctx, "acc-1")
	require.Error(t, getErr, "la cuenta ya no debe existir en SQLite")
}

// R3-001: una cuenta sin entrada en el keyring (sin credenciales, o con el
// fallback en SQLite) se elimina sin error: borrar una clave ausente es no-op.
func TestDeleteAccountWithoutKeyringEntrySucceeds(t *testing.T) {
	db := newAccountDB(t)
	ctx := context.Background()
	store := newFakeSecretStore()
	db.SetSecretStore(store)

	empty := &conduitv1.ProtoAccount{Id: "acc-qr", Provider: conduitv1.Provider_PROVIDER_WHATSAPP, Label: "WA", Status: "connected"}
	require.NoError(t, db.SaveAccount(ctx, empty))
	require.NoError(t, db.DeleteAccount(ctx, "acc-qr"))

	// Fallback en SQLite (keyring caído al guardar): tampoco hay entrada en keyring.
	store.failOn = accountSecretKey("acc-fb")
	require.NoError(t, db.SaveAccount(ctx, telegramAccountWithID("acc-fb")))
	store.failOn = ""
	require.NoError(t, db.DeleteAccount(ctx, "acc-fb"))
}

// Regresión: si el keyring falla tras borrar la fila, un reintento limpia el secreto.
func TestDeleteAccountRetryCleansOrphanedSecret(t *testing.T) {
	db := newAccountDB(t)
	ctx := context.Background()
	store := newFakeSecretStore()
	db.SetSecretStore(store)
	require.NoError(t, db.SaveAccount(ctx, telegramAccount()))
	store.failDeleteOn = accountSecretKey("acc-1")

	require.Error(t, db.DeleteAccount(ctx, "acc-1"))
	store.failDeleteOn = ""
	require.NoError(t, db.DeleteAccount(ctx, "acc-1"), "el reintento debe poder limpiar el secreto huérfano")
	assert.NotContains(t, store.values, accountSecretKey("acc-1"))
}

func telegramAccountWithID(id string) *conduitv1.ProtoAccount {
	acc := telegramAccount()
	acc.Id = id
	return acc
}

// Pendiente menor: si SQLite falla después de escribir el keyring, el secreto
// anterior se restaura (o se borra el nuevo) para no dejar cuentas corruptas.
func TestSaveAccountRollsBackKeyringOnSQLiteFailure(t *testing.T) {
	db := newAccountDB(t)
	ctx := context.Background()
	store := newFakeSecretStore()
	db.SetSecretStore(store)

	acc := telegramAccount()
	require.NoError(t, db.SaveAccount(ctx, acc))
	previous := store.values[accountSecretKey("acc-1")]
	require.Contains(t, previous, "hash-secreto")

	// Base cerrada: el INSERT/UPDATE de SQLite falla después de tocar el keyring.
	require.NoError(t, db.Close())
	updated := telegramAccount()
	updated.Credentials.ApiHash = "hash-nuevo"
	require.Error(t, db.SaveAccount(ctx, updated))
	assert.Equal(t, previous, store.values[accountSecretKey("acc-1")], "el secreto anterior debe restaurarse")

	// Una cuenta nueva fallida no deja secreto huérfano en el keyring.
	fresh := telegramAccountWithID("acc-nueva")
	require.Error(t, db.SaveAccount(ctx, fresh))
	_, orphanExists := store.values[accountSecretKey("acc-nueva")]
	assert.False(t, orphanExists, "no debe quedar secreto huérfano")
	assert.Contains(t, store.deleteCalls, accountSecretKey("acc-nueva"))
}
