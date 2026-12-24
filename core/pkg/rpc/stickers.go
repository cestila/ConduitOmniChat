package rpc

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/cestila/ConduitOmniChat/core/pkg/storage"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func (s *Server) resolvedStickersDir() string {
	if dir := strings.TrimSpace(s.stickersDir); dir != "" {
		return dir
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(os.TempDir(), "conduit-stickers")
	}
	return filepath.Join(home, ".local", "share", "conduit", "stickers")
}

func favoriteStickerToProto(st *storage.FavoriteSticker) *conduitv1.FavoriteSticker {
	if st == nil {
		return nil
	}
	return &conduitv1.FavoriteSticker{
		Id:             st.ID,
		Name:           st.Name,
		Tags:           st.Tags,
		FilePath:       st.FilePath,
		MimeType:       st.MimeType,
		FileSize:       st.FileSize,
		IsAnimated:     st.IsAnimated,
		UseCount:       st.UseCount,
		LastUsedAtUnix: st.LastUsedAtUnix,
		CreatedAtUnix:  st.CreatedAtUnix,
	}
}

// ListFavoriteStickers devuelve los stickers favoritos ordenados por uso descendente.
func (s *Server) ListFavoriteStickers(ctx context.Context, req *conduitv1.ListFavoriteStickersRequest) (*conduitv1.ListFavoriteStickersResponse, error) {
	items, err := s.db.ListFavoriteStickers(ctx, req.GetQuery())
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error listando stickers favoritos: %v", err)
	}
	out := make([]*conduitv1.FavoriteSticker, 0, len(items))
	for i := range items {
		out = append(out, favoriteStickerToProto(&items[i]))
	}
	return &conduitv1.ListFavoriteStickersResponse{Stickers: out}, nil
}

// SaveFavoriteSticker copia un sticker al directorio persistente y lo guarda como favorito.
func (s *Server) SaveFavoriteSticker(ctx context.Context, req *conduitv1.SaveFavoriteStickerRequest) (*conduitv1.SaveFavoriteStickerResponse, error) {
	src := strings.TrimSpace(req.GetSourcePath())
	if src == "" {
		return nil, status.Error(codes.InvalidArgument, "source_path es obligatorio")
	}
	st, err := s.db.SaveFavoriteSticker(
		ctx,
		s.resolvedStickersDir(),
		src,
		req.GetName(),
		req.GetTags(),
		req.GetMimeType(),
		req.GetIsAnimated(),
	)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error guardando sticker favorito: %v", err)
	}
	return &conduitv1.SaveFavoriteStickerResponse{Sticker: favoriteStickerToProto(st)}, nil
}

// DeleteFavoriteSticker elimina un sticker favorito y su archivo local si ya no se referencia.
func (s *Server) DeleteFavoriteSticker(ctx context.Context, req *conduitv1.DeleteFavoriteStickerRequest) (*conduitv1.DeleteFavoriteStickerResponse, error) {
	id := strings.TrimSpace(req.GetId())
	if id == "" {
		return nil, status.Error(codes.InvalidArgument, "id es obligatorio")
	}
	ok, err := s.db.DeleteFavoriteSticker(ctx, id)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error eliminando sticker favorito: %v", err)
	}
	return &conduitv1.DeleteFavoriteStickerResponse{Success: ok}, nil
}

// RecordFavoriteStickerUse incrementa el uso de un sticker favorito para mantener primero los más usados.
func (s *Server) RecordFavoriteStickerUse(ctx context.Context, req *conduitv1.RecordFavoriteStickerUseRequest) (*conduitv1.RecordFavoriteStickerUseResponse, error) {
	id := strings.TrimSpace(req.GetId())
	if id == "" {
		return nil, status.Error(codes.InvalidArgument, "id es obligatorio")
	}
	st, err := s.db.RecordFavoriteStickerUse(ctx, id)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "error actualizando uso de sticker favorito: %v", err)
	}
	return &conduitv1.RecordFavoriteStickerUseResponse{Sticker: favoriteStickerToProto(st)}, nil
}
