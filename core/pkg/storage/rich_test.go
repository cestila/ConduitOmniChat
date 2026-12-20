package storage

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
)

func TestRichMessageMetadataRoundTrip(t *testing.T) {
	ctx := context.Background()
	db := openOrgDB(t)
	if err := db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch-rich", Provider: domain.ProviderTelegram, RemoteID: "u1", IsPreferred: true}); err != nil {
		t.Fatalf("canal: %v", err)
	}
	if err := db.EnsureConversation(ctx, &domain.Conversation{ID: "conv-rich", Title: "Rich"}); err != nil {
		t.Fatalf("conv: %v", err)
	}
	expires := time.Unix(1900000000, 0)
	msg := &domain.Message{
		ID: "m-rich", ConversationID: "conv-rich", ChannelID: "ch-rich", RemoteMessageID: "r-rich",
		SenderType: domain.SenderContact, Body: "hola mundo", ContentType: domain.ContentTypeText,
		Status: domain.StatusDelivered, SentAt: time.Unix(1700000000, 0),
		TextEntities: []domain.TextEntity{{Kind: "bold", Offset: 0, Length: 4}, {Kind: "spoiler", Offset: 5, Length: 5}},
		AlbumID:      "alb-1",
		ViewOnce:     true,
		HasSpoiler:   true,
		ExpiresAt:    &expires,
	}
	if err := db.SaveMessage(ctx, msg); err != nil {
		t.Fatalf("SaveMessage: %v", err)
	}
	list, err := db.GetMessagesByConversation(ctx, "conv-rich", 10, "")
	if err != nil || len(list) != 1 {
		t.Fatalf("GetMessagesByConversation: %v %d", err, len(list))
	}
	got := list[0]
	if len(got.GetTextEntities()) != 2 || got.GetTextEntities()[0].GetKind() != "bold" || got.GetTextEntities()[1].GetKind() != "spoiler" {
		t.Fatalf("entidades no round-trip: %+v", got.GetTextEntities())
	}
	if got.GetAlbumId() != "alb-1" || !got.GetViewOnce() || !got.GetHasSpoiler() || got.GetExpiresAtUnix() != 1900000000 {
		t.Fatalf("metadatos ricos no round-trip: %+v", got)
	}
	domainMsg, err := db.FindMessageByID(ctx, "m-rich")
	if err != nil || domainMsg == nil {
		t.Fatalf("FindMessageByID: %v", err)
	}
	if len(domainMsg.TextEntities) != 2 || domainMsg.AlbumID != "alb-1" || !domainMsg.ViewOnce || !domainMsg.HasSpoiler || domainMsg.ExpiresAt == nil || domainMsg.ExpiresAt.Unix() != 1900000000 {
		t.Fatalf("FindMessageByID no expone metadatos ricos: %+v", domainMsg)
	}
}

func TestRichAttachmentRoundTripAndCacheCleanup(t *testing.T) {
	ctx := context.Background()
	db := openOrgDB(t)
	mediaDir := t.TempDir()
	if err := db.SaveChannel(ctx, &domain.ContactChannel{ID: "ch-att", Provider: domain.ProviderTelegram, RemoteID: "u2", IsPreferred: true}); err != nil {
		t.Fatalf("canal: %v", err)
	}
	if err := db.EnsureConversation(ctx, &domain.Conversation{ID: "conv-att", Title: "Att"}); err != nil {
		t.Fatalf("conv: %v", err)
	}
	if err := db.SaveMessage(ctx, &domain.Message{
		ID: "m-att", ConversationID: "conv-att", ChannelID: "ch-att", RemoteMessageID: "r-att",
		SenderType: domain.SenderContact, Body: "", ContentType: domain.ContentTypeAudio,
		Status: domain.StatusRead, SentAt: time.Unix(1700000000, 0),
	}); err != nil {
		t.Fatalf("mensaje: %v", err)
	}
	expiredPath := filepath.Join(mediaDir, "voz.ogg")
	futurePath := filepath.Join(mediaDir, "futuro.ogg")
	outsidePath := filepath.Join(t.TempDir(), "fuera.ogg")
	for _, p := range []string{expiredPath, futurePath, outsidePath} {
		if err := os.WriteFile(p, []byte("datos"), 0o600); err != nil {
			t.Fatalf("archivo %s: %v", p, err)
		}
	}
	past := time.Unix(1600000000, 0)
	future := time.Unix(2000000000, 0)
	atts := []*domain.Attachment{
		{ID: "att-expired", MessageID: "m-att", FileName: "voz.ogg", MimeType: "audio/ogg", FileSize: 5, LocalPath: &expiredPath,
			DownloadStatus: domain.MediaCached, DurationSeconds: 12, Waveform: []int{0, 40, 100, 20}, IsVoice: true,
			Width: 10, Height: 20, IsAnimated: true, ThumbnailPath: "/tmp/mini.jpg", ViewOnce: true, HasSpoiler: true, AlbumID: "alb-x", ExpiresAt: &past},
		{ID: "att-future", MessageID: "m-att", FileName: "futuro.ogg", MimeType: "audio/ogg", FileSize: 5, LocalPath: &futurePath,
			DownloadStatus: domain.MediaCached, IsVoice: true, ExpiresAt: &future},
		{ID: "att-outside", MessageID: "m-att", FileName: "fuera.ogg", MimeType: "audio/ogg", FileSize: 5, LocalPath: &outsidePath,
			DownloadStatus: domain.MediaCached, ExpiresAt: &past},
	}
	for _, att := range atts {
		if err := db.SaveAttachment(ctx, att); err != nil {
			t.Fatalf("SaveAttachment %s: %v", att.ID, err)
		}
	}
	mapAtts, err := db.GetAttachmentsByMessageIDs(ctx, []string{"m-att"})
	if err != nil || len(mapAtts["m-att"]) != 3 {
		t.Fatalf("GetAttachmentsByMessageIDs: %v %d", err, len(mapAtts["m-att"]))
	}
	var voice domain.Attachment
	for _, a := range mapAtts["m-att"] {
		if a.ID == "att-expired" {
			voice = a
		}
	}
	if voice.Width != 10 || voice.Height != 20 || voice.DurationSeconds != 12 || len(voice.Waveform) != 4 || voice.Waveform[2] != 100 ||
		!voice.IsVoice || !voice.IsAnimated || voice.ThumbnailPath != "/tmp/mini.jpg" || !voice.ViewOnce || !voice.HasSpoiler || voice.AlbumID != "alb-x" || voice.ExpiresAt == nil {
		t.Fatalf("metadata rica del adjunto no round-trip: %+v", voice)
	}

	cleaned, err := db.CleanupExpiredAttachments(ctx, mediaDir, time.Unix(1700000000, 0))
	if err != nil {
		t.Fatalf("CleanupExpiredAttachments: %v", err)
	}
	if cleaned != 1 {
		t.Fatalf("debía limpiar 1 adjunto expirado, limpió %d", cleaned)
	}
	if _, err := os.Stat(expiredPath); !os.IsNotExist(err) {
		t.Fatalf("el archivo expirado debía borrarse: %v", err)
	}
	if _, err := os.Stat(futurePath); err != nil {
		t.Fatalf("el archivo futuro debía conservarse: %v", err)
	}
	if _, err := os.Stat(outsidePath); err != nil {
		t.Fatalf("un archivo fuera de mediaDir nunca se borra: %v", err)
	}
	after, err := db.GetAttachmentByID(ctx, "att-expired")
	if err != nil {
		t.Fatalf("GetAttachmentByID: %v", err)
	}
	if after.LocalPath != nil || after.DownloadStatus != domain.MediaRemoteOnly {
		t.Fatalf("el adjunto limpiado debía quedar remote_only sin local_path: %+v", after)
	}
}
