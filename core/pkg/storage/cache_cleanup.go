package storage

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// CleanupExpiredAttachments borra los archivos locales cacheados cuyo
// expires_at ya pasó y deja el adjunto como remote_only para poder volver a
// descargarlo a demanda. Sólo elimina archivos dentro de mediaDir (nunca rutas
// arbitrarias apuntadas por la base). Devuelve cuántos adjuntos limpió.
func (d *DB) CleanupExpiredAttachments(ctx context.Context, mediaDir string, now time.Time) (int64, error) {
	if strings.TrimSpace(mediaDir) == "" {
		return 0, nil
	}
	absMedia, err := filepath.Abs(mediaDir)
	if err != nil {
		return 0, err
	}
	rows, err := d.conn.QueryContext(ctx, `
		SELECT id, coalesce(local_path, '')
		FROM attachments
		WHERE expires_at IS NOT NULL
		  AND CAST(expires_at AS INTEGER) > 0
		  AND CAST(expires_at AS INTEGER) <= ?
		  AND coalesce(local_path, '') <> ''`,
		now.Unix())
	if err != nil {
		return 0, fmt.Errorf("no se pudieron buscar adjuntos expirados: %w", err)
	}
	type expired struct{ id, path string }
	var pending []expired
	for rows.Next() {
		var item expired
		if err := rows.Scan(&item.id, &item.path); err != nil {
			rows.Close()
			return 0, err
		}
		pending = append(pending, item)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return 0, err
	}
	rows.Close()

	var cleaned int64
	for _, item := range pending {
		absFile, absErr := filepath.Abs(item.path)
		if absErr != nil {
			continue
		}
		rel, relErr := filepath.Rel(absMedia, absFile)
		if relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			// Un archivo fuera de la caché gestionada no se toca.
			continue
		}
		_ = os.Remove(absFile)
		res, err := d.conn.ExecContext(ctx, `
			UPDATE attachments
			SET local_path = NULL, download_status = 'remote_only'
			WHERE id = ?`, item.id)
		if err != nil {
			return cleaned, err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			cleaned += n
		}
	}
	return cleaned, nil
}
