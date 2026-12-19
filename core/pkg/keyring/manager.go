package keyring

import (
	"errors"
	"fmt"

	"github.com/zalando/go-keyring"
)

const ServiceName = "ConduitOmniChat"

// KeyringManager maneja el almacenamiento seguro de credenciales usando el SO.
type KeyringManager struct {
	service string
}

// NewKeyringManager crea una nueva instancia de KeyringManager.
func NewKeyringManager() *KeyringManager {
	return &KeyringManager{
		service: ServiceName,
	}
}

// SetSecret guarda un secreto en el keyring del SO.
func (k *KeyringManager) SetSecret(key, secret string) error {
	if err := keyring.Set(k.service, key, secret); err != nil {
		return fmt.Errorf("error guardando secreto en keyring: %w", err)
	}
	return nil
}

// GetSecret obtiene un secreto desde el keyring del SO.
func (k *KeyringManager) GetSecret(key string) (string, error) {
	secret, err := keyring.Get(k.service, key)
	if err != nil {
		return "", fmt.Errorf("error obteniendo secreto de keyring: %w", err)
	}
	return secret, nil
}

// Available informa si el keyring del SO responde en este entorno.
// Un "no encontrado" cuenta como disponible: el servicio respondió.
func (k *KeyringManager) Available() bool {
	_, err := keyring.Get(k.service, "availability-probe")
	return err == nil || errors.Is(err, keyring.ErrNotFound)
}

// DeleteSecret elimina un secreto del keyring del SO. Un secreto inexistente no
// es un error: borrar dos veces la misma entrada es idempotente.
func (k *KeyringManager) DeleteSecret(key string) error {
	if err := keyring.Delete(k.service, key); err != nil && !errors.Is(err, keyring.ErrNotFound) {
		return fmt.Errorf("error eliminando secreto de keyring: %w", err)
	}
	return nil
}
