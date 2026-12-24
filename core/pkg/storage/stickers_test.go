package storage

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestFavoriteStickersCRUDDedupSearchAndUsageOrder(t *testing.T) {
	ctx := context.Background()
	db, err := NewDB(":memory:")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	tmp := t.TempDir()
	stickersDir := filepath.Join(tmp, "stickers")
	src1 := filepath.Join(tmp, "cat.webp")
	src1Dup := filepath.Join(tmp, "cat-copy.webp")
	src2 := filepath.Join(tmp, "dog.webp")
	if err := os.WriteFile(src1, []byte("fake-cat-webp-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src1Dup, []byte("fake-cat-webp-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src2, []byte("fake-dog-webp-data"), 0o600); err != nil {
		t.Fatal(err)
	}

	s1, err := db.SaveFavoriteSticker(ctx, stickersDir, src1, "Gatito", "felino meme", "image/webp", false)
	if err != nil {
		t.Fatalf("save s1: %v", err)
	}
	// Deduplicación por SHA-256 debe devolver el mismo ID y actualizar metadatos.
	s1Dup, err := db.SaveFavoriteSticker(ctx, stickersDir, src1Dup, "Gatito Feliz", "felino risa", "image/webp", false)
	if err != nil {
		t.Fatalf("save s1Dup: %v", err)
	}
	if s1Dup.ID != s1.ID {
		t.Fatalf("esperaba dedup ID=%s, got %s", s1.ID, s1Dup.ID)
	}

	s2, err := db.SaveFavoriteSticker(ctx, stickersDir, src2, "Perrito", "perro saludo", "image/webp", false)
	if err != nil {
		t.Fatalf("save s2: %v", err)
	}

	// Incrementar uso de s2 dos veces y s1 una vez -> s2 debe aparecer primero.
	if _, err := db.RecordFavoriteStickerUse(ctx, s1.ID); err != nil {
		t.Fatalf("use s1: %v", err)
	}
	if _, err := db.RecordFavoriteStickerUse(ctx, s2.ID); err != nil {
		t.Fatalf("use s2 #1: %v", err)
	}
	if _, err := db.RecordFavoriteStickerUse(ctx, s2.ID); err != nil {
		t.Fatalf("use s2 #2: %v", err)
	}

	all, err := db.ListFavoriteStickers(ctx, "")
	if err != nil {
		t.Fatalf("list all: %v", err)
	}
	if len(all) != 2 {
		t.Fatalf("esperaba 2 stickers, got %d", len(all))
	}
	if all[0].ID != s2.ID || all[0].UseCount != 2 {
		t.Fatalf("esperaba s2 primero con use_count=2, got id=%s use_count=%d", all[0].ID, all[0].UseCount)
	}
	if all[1].ID != s1.ID || all[1].UseCount != 1 {
		t.Fatalf("esperaba s1 segundo con use_count=1, got id=%s use_count=%d", all[1].ID, all[1].UseCount)
	}

	// Búsqueda por etiqueta.
	filtered, err := db.ListFavoriteStickers(ctx, "risa")
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(filtered) != 1 || filtered[0].ID != s1.ID {
		t.Fatalf("búsqueda 'risa' inesperada: %+v", filtered)
	}

	// Borrado elimina la fila y el archivo local.
	ok, err := db.DeleteFavoriteSticker(ctx, s2.ID)
	if err != nil || !ok {
		t.Fatalf("delete s2: ok=%v err=%v", ok, err)
	}
	if _, statErr := os.Stat(s2.FilePath); !os.IsNotExist(statErr) {
		t.Fatalf("esperaba archivo borrado en %s, err=%v", s2.FilePath, statErr)
	}
}
