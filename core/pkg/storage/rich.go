package storage

import (
	"encoding/json"
	"strings"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
)

// TextEntitiesToProto convierte entidades de formato del dominio al contrato.
func TextEntitiesToProto(in []domain.TextEntity) []*conduitv1.ProtoTextEntity {
	if len(in) == 0 {
		return nil
	}
	out := make([]*conduitv1.ProtoTextEntity, 0, len(in))
	for _, e := range in {
		out = append(out, &conduitv1.ProtoTextEntity{
			Kind:     e.Kind,
			Offset:   int32(e.Offset),
			Length:   int32(e.Length),
			Url:      e.URL,
			Mention:  e.Mention,
			UserId:   e.UserID,
			Language: e.Language,
		})
	}
	return out
}

// ProtoTextEntitiesToDomain convierte entidades entrantes del contrato al dominio.
func ProtoTextEntitiesToDomain(in []*conduitv1.ProtoTextEntity) []domain.TextEntity {
	if len(in) == 0 {
		return nil
	}
	out := make([]domain.TextEntity, 0, len(in))
	for _, e := range in {
		if e == nil {
			continue
		}
		out = append(out, domain.TextEntity{
			Kind:     e.GetKind(),
			Offset:   int(e.GetOffset()),
			Length:   int(e.GetLength()),
			URL:      e.GetUrl(),
			Mention:  e.GetMention(),
			UserID:   e.GetUserId(),
			Language: e.GetLanguage(),
		})
	}
	return out
}

// ProtoAttachmentFromDomain convierte un adjunto del dominio al contrato con
// toda la metadata rica (dimensiones, duración, waveform, voz, spoiler, etc.).
func ProtoAttachmentFromDomain(a domain.Attachment) *conduitv1.ProtoAttachment {
	locPath := ""
	if a.LocalPath != nil {
		locPath = *a.LocalPath
	}
	waveform := make([]int32, 0, len(a.Waveform))
	for _, v := range a.Waveform {
		waveform = append(waveform, int32(v))
	}
	var expires int64
	if a.ExpiresAt != nil {
		expires = a.ExpiresAt.Unix()
	}
	return &conduitv1.ProtoAttachment{
		Id:              a.ID,
		MessageId:       a.MessageID,
		FileName:        a.FileName,
		MimeType:        a.MimeType,
		FileSize:        a.FileSize,
		LocalPath:       locPath,
		DownloadStatus:  string(a.DownloadStatus),
		Checksum:        a.Checksum,
		Width:           int32(a.Width),
		Height:          int32(a.Height),
		DurationSeconds: int32(a.DurationSeconds),
		Waveform:        waveform,
		IsVoice:         a.IsVoice,
		IsAnimated:      a.IsAnimated,
		ThumbnailPath:   a.ThumbnailPath,
		ExpiresAtUnix:   expires,
		ViewOnce:        a.ViewOnce,
		HasSpoiler:      a.HasSpoiler,
		AlbumId:         a.AlbumID,
	}
}

// encodeWaveform serializa la forma de onda como JSON; un valor inválido queda [].
func encodeWaveform(waveform []int) string {
	if len(waveform) == 0 {
		return "[]"
	}
	if data, err := json.Marshal(waveform); err == nil {
		return string(data)
	}
	return "[]"
}

// decodeWaveform interpreta la columna TEXT waveform; valores inválidos quedan nil.
func decodeWaveform(raw string) []int {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "[]" {
		return nil
	}
	var out []int
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil
	}
	return out
}
