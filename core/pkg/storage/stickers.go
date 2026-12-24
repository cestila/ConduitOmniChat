package storage

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
)

// FavoriteSticker representa un sticker favorito local disponible para cualquier
// cuenta y proveedor.
type FavoriteSticker struct {
	ID             string
	Name           string
	Tags           string
	FilePath       string
	MimeType       string
	FileSize       int64
	Checksum       string
	IsAnimated     bool
	UseCount       int32
	LastUsedAtUnix int64
	CreatedAtUnix  int64
}

func scanFavoriteSticker(row interface{ Scan(dest ...any) error }) (*FavoriteSticker, error) {
	var s FavoriteSticker
	var isAnim int
	if err := row.Scan(
		&s.ID,
		&s.Name,
		&s.Tags,
		&s.FilePath,
		&s.MimeType,
		&s.FileSize,
		&s.Checksum,
		&isAnim,
		&s.UseCount,
		&s.LastUsedAtUnix,
		&s.CreatedAtUnix,
	); err != nil {
		return nil, err
	}
	s.IsAnimated = isAnim != 0
	return &s, nil
}

// ListFavoriteStickers lista los stickers favoritos ordenados siempre por uso
// descendente (el más usado primero), luego último uso y creación.
func (d *DB) ListFavoriteStickers(ctx context.Context, query string) ([]FavoriteSticker, error) {
	q := strings.ToLower(strings.TrimSpace(query))
	var rows *sql.Rows
	var err error
	if q == "" {
		rows, err = d.conn.QueryContext(ctx, `
			SELECT id, name, tags, file_path, mime_type, file_size, checksum, is_animated, use_count, last_used_at, created_at
			FROM favorite_stickers
			ORDER BY use_count DESC, last_used_at DESC, created_at DESC;
		`)
	} else {
		like := "%" + q + "%"
		rows, err = d.conn.QueryContext(ctx, `
			SELECT id, name, tags, file_path, mime_type, file_size, checksum, is_animated, use_count, last_used_at, created_at
			FROM favorite_stickers
			WHERE lower(name) LIKE ? OR lower(tags) LIKE ?
			ORDER BY use_count DESC, last_used_at DESC, created_at DESC;
		`, like, like)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]FavoriteSticker, 0)
	for rows.Next() {
		s, scanErr := scanFavoriteSticker(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, *s)
	}
	return out, rows.Err()
}

// SaveFavoriteSticker copia el archivo del sticker a stickersDir (fuera de la
// caché temporal) y lo registra en favorite_stickers. Si ya existe un favorito
// con el mismo SHA-256, lo reutiliza actualizando name/tags si se pasaron.
func (d *DB) SaveFavoriteSticker(ctx context.Context, stickersDir, sourcePath, name, tags, mimeType string, isAnimated bool) (*FavoriteSticker, error) {
	sourcePath = strings.TrimSpace(sourcePath)
	if sourcePath == "" {
		return nil, fmt.Errorf("source_path es obligatorio")
	}
	info, err := os.Stat(sourcePath)
	if err != nil {
		return nil, fmt.Errorf("no se pudo leer el sticker: %w", err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("source_path no es un archivo regular")
	}
	src, err := os.Open(sourcePath)
	if err != nil {
		return nil, err
	}
	defer src.Close()

	hasher := sha256.New()
	if _, err := io.Copy(hasher, src); err != nil {
		return nil, err
	}
	checksum := hex.EncodeToString(hasher.Sum(nil))

	name = strings.TrimSpace(name)
	if name == "" {
		name = filepath.Base(sourcePath)
	}
	tags = strings.TrimSpace(tags)
	mimeType = strings.TrimSpace(mimeType)
	if mimeType == "" {
		mimeType = "image/webp"
	}

	// Deduplicar por SHA-256
	existing, err := scanFavoriteSticker(d.conn.QueryRowContext(ctx, `
		SELECT id, name, tags, file_path, mime_type, file_size, checksum, is_animated, use_count, last_used_at, created_at
		FROM favorite_stickers
		WHERE checksum = ? LIMIT 1;
	`, checksum))
	if err == nil && existing != nil {
		if _, statErr := os.Stat(existing.FilePath); statErr == nil {
			if name != "" || tags != "" {
				newName := existing.Name
				if name != "" {
					newName = name
				}
				newTags := existing.Tags
				if tags != "" {
					newTags = tags
				}
				_, _ = d.conn.ExecContext(ctx, `UPDATE favorite_stickers SET name = ?, tags = ? WHERE id = ?`, newName, newTags, existing.ID)
				existing.Name = newName
				existing.Tags = newTags
			}
			return existing, nil
		}
	}

	if err := os.MkdirAll(stickersDir, 0o700); err != nil {
		return nil, fmt.Errorf("no se pudo crear el directorio de stickers: %w", err)
	}
	ext := strings.ToLower(filepath.Ext(sourcePath))
	if ext == "" {
		switch mimeType {
		case "application/x-tgsticker":
			ext = ".tgs"
		case "video/webm":
			ext = ".webm"
		case "image/png":
			ext = ".png"
		case "image/gif":
			ext = ".gif"
		default:
			ext = ".webp"
		}
	}
	destPath := filepath.Join(stickersDir, checksum[:16]+ext)
	if err := copyFileAtomic(sourcePath, destPath); err != nil {
		return nil, err
	}

	now := time.Now().Unix()
	isAnimInt := 0
	if isAnimated {
		isAnimInt = 1
	}

	if existing != nil {
		_, err = d.conn.ExecContext(ctx, `
			UPDATE favorite_stickers
			SET name = ?, tags = ?, file_path = ?, mime_type = ?, file_size = ?, is_animated = ?
			WHERE id = ?;
		`, name, tags, destPath, mimeType, info.Size(), isAnimInt, existing.ID)
		if err != nil {
			return nil, err
		}
		existing.Name = name
		existing.Tags = tags
		existing.FilePath = destPath
		existing.MimeType = mimeType
		existing.FileSize = info.Size()
		existing.IsAnimated = isAnimated
		return existing, nil
	}

	id := uuid.NewString()
	_, err = d.conn.ExecContext(ctx, `
		INSERT INTO favorite_stickers (id, name, tags, file_path, mime_type, file_size, checksum, is_animated, use_count, last_used_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?);
	`, id, name, tags, destPath, mimeType, info.Size(), checksum, isAnimInt, now)
	if err != nil {
		return nil, err
	}
	return &FavoriteSticker{
		ID:            id,
		Name:          name,
		Tags:          tags,
		FilePath:      destPath,
		MimeType:      mimeType,
		FileSize:      info.Size(),
		Checksum:      checksum,
		IsAnimated:    isAnimated,
		UseCount:      0,
		CreatedAtUnix: now,
	}, nil
}

// DeleteFavoriteSticker elimina un sticker favorito y su archivo local si
// ninguna otra fila lo referencia.
func (d *DB) DeleteFavoriteSticker(ctx context.Context, id string) (bool, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return false, fmt.Errorf("id es obligatorio")
	}
	var filePath string
	err := d.conn.QueryRowContext(ctx, `SELECT file_path FROM favorite_stickers WHERE id = ? LIMIT 1`, id).Scan(&filePath)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	res, err := d.conn.ExecContext(ctx, `DELETE FROM favorite_stickers WHERE id = ?`, id)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	if n > 0 && filePath != "" {
		var refs int
		if err := d.conn.QueryRowContext(ctx, `SELECT count(*) FROM favorite_stickers WHERE file_path = ?`, filePath).Scan(&refs); err == nil && refs == 0 {
			_ = os.Remove(filePath)
		}
	}
	return n > 0, nil
}

// RecordFavoriteStickerUse incrementa el contador de uso y actualiza
// last_used_at para que los stickers más usados aparezcan primero.
func (d *DB) RecordFavoriteStickerUse(ctx context.Context, id string) (*FavoriteSticker, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, fmt.Errorf("id es obligatorio")
	}
	now := time.Now().Unix()
	res, err := d.conn.ExecContext(ctx, `
		UPDATE favorite_stickers
		SET use_count = use_count + 1, last_used_at = ?
		WHERE id = ?;
	`, now, id)
	if err != nil {
		return nil, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return nil, sql.ErrNoRows
	}
	return scanFavoriteSticker(d.conn.QueryRowContext(ctx, `
		SELECT id, name, tags, file_path, mime_type, file_size, checksum, is_animated, use_count, last_used_at, created_at
		FROM favorite_stickers
		WHERE id = ? LIMIT 1;
	`, id))
}

func copyFileAtomic(srcPath, dstPath string) error {
	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()
	tmp := dstPath + ".tmp"
	dst, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		_ = dst.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := dst.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, dstPath)
}
