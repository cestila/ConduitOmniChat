package rpc

import (
	"context"
	"testing"

	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
)

// S1/S4: varios adjuntos en un envío comparten album_id y conservan su metadata
// rica (dimensiones, duración, waveform, voz, spoiler) al persistirse y responderse.
func TestSendMessageMultipleAttachmentsFormsAlbumAndKeepsRichMetadata(t *testing.T) {
	srv, db := newMediaTestServer(t)
	ctx := context.Background()
	photo := writeTempFile(t, "foto1.png", []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a})
	voice := writeTempFile(t, "voz.ogg", []byte("OggS\x00\x02"))

	resp, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{
		ConversationId: "conv-album",
		Attachments: []*conduitv1.OutgoingAttachment{
			{FilePath: photo, Width: 640, Height: 480, HasSpoiler: true},
			{FilePath: voice, MimeType: "audio/ogg", DurationSeconds: 7, Waveform: []int32{0, 50, 100}, IsVoice: true, ViewOnce: true},
		},
	})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	msg := resp.GetMessage()
	if msg.GetAlbumId() == "" {
		t.Fatalf("dos adjuntos debían formar un álbum con album_id")
	}
	if len(msg.GetAttachments()) != 2 {
		t.Fatalf("esperaba 2 adjuntos, hay %d", len(msg.GetAttachments()))
	}
	first, second := msg.GetAttachments()[0], msg.GetAttachments()[1]
	if first.GetAlbumId() != msg.GetAlbumId() || second.GetAlbumId() != msg.GetAlbumId() {
		t.Fatalf("los adjuntos debían compartir el album_id del mensaje: %q / %q vs %q", first.GetAlbumId(), second.GetAlbumId(), msg.GetAlbumId())
	}
	if first.GetWidth() != 640 || first.GetHeight() != 480 || !first.GetHasSpoiler() {
		t.Fatalf("metadata rica de la foto perdida: %+v", first)
	}
	if second.GetDurationSeconds() != 7 || len(second.GetWaveform()) != 3 || second.GetWaveform()[2] != 100 || !second.GetIsVoice() || !second.GetViewOnce() {
		t.Fatalf("metadata rica de la voz perdida: %+v", second)
	}

	// La misma información queda persistida y se relee de SQLite.
	saved, err := db.GetMessagesByConversation(ctx, "conv-album", 10, "")
	if err != nil || len(saved) != 1 {
		t.Fatalf("GetMessagesByConversation: %v len=%d", err, len(saved))
	}
	if saved[0].GetAlbumId() != msg.GetAlbumId() || len(saved[0].GetAttachments()) != 2 {
		t.Fatalf("el álbum persistido no coincide: %+v", saved[0])
	}
	for _, att := range saved[0].GetAttachments() {
		if att.GetAlbumId() != msg.GetAlbumId() {
			t.Fatalf("adjunto persistido sin album_id: %+v", att)
		}
	}

	// Un solo adjunto no forma álbum.
	single, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{
		ConversationId: "conv-album",
		Attachments:    []*conduitv1.OutgoingAttachment{{FilePath: photo}},
	})
	if err != nil {
		t.Fatalf("SendMessage simple: %v", err)
	}
	if single.GetMessage().GetAlbumId() != "" {
		t.Fatalf("un solo adjunto no debía tener album_id, obtuvo %q", single.GetMessage().GetAlbumId())
	}
}

// El contrato hacia el plugin también lleva la metadata rica y el album_id.
func TestOutgoingProtoAttachmentsKeepsRichFields(t *testing.T) {
	out := outgoingProtoAttachments([]resolvedAttachment{{
		path: "/tmp/a.ogg", name: "a.ogg", mimeType: "audio/ogg", size: 10,
		width: 2, height: 3, durationSeconds: 9, waveform: []int{1, 2, 3},
		isVoice: true, isAnimated: true, viewOnce: true, hasSpoiler: true, albumID: "alb-9",
	}})
	if len(out) != 1 {
		t.Fatalf("esperaba 1 adjunto, hay %d", len(out))
	}
	att := out[0]
	if att.GetWidth() != 2 || att.GetHeight() != 3 || att.GetDurationSeconds() != 9 || len(att.GetWaveform()) != 3 ||
		!att.GetIsVoice() || !att.GetIsAnimated() || !att.GetViewOnce() || !att.GetHasSpoiler() || att.GetAlbumId() != "alb-9" {
		t.Fatalf("metadata rica no viajó al plugin: %+v", att)
	}
}

// S6: ubicación y contacto salientes se persisten con su metadata y se marcan
// con content_type propio; las entradas inválidas se rechazan.
func TestSendMessageLocationAndContact(t *testing.T) {
	srv, db := newMediaTestServer(t)
	ctx := context.Background()

	locResp, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{
		ConversationId: "conv-loc",
		Location: &conduitv1.ProtoLocation{
			Latitude: -34.6037, Longitude: -58.3816, Title: "Obelisco", Address: "CABA",
		},
	})
	if err != nil {
		t.Fatalf("ubicación saliente: %v", err)
	}
	locMsg := locResp.GetMessage()
	if locMsg.GetContentType() != "location" || locMsg.GetLocation() == nil ||
		locMsg.GetLocation().GetLatitude() != -34.6037 || locMsg.GetLocation().GetTitle() != "Obelisco" ||
		locMsg.GetBody() != "Obelisco" {
		t.Fatalf("ubicación mal armada: %+v", locMsg)
	}
	saved, err := db.GetMessagesByConversation(ctx, "conv-loc", 10, "")
	if err != nil || len(saved) != 1 || saved[0].GetLocation() == nil || saved[0].GetLocation().GetLongitude() != -58.3816 {
		t.Fatalf("ubicación no persistida: %v %+v", err, saved)
	}

	contactResp, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{
		ConversationId: "conv-contact",
		SharedContact: &conduitv1.ProtoSharedContact{
			DisplayName: "Ana Pérez", PhoneNumber: "+5491155550101", Vcard: "BEGIN:VCARD",
		},
	})
	if err != nil {
		t.Fatalf("contacto saliente: %v", err)
	}
	contactMsg := contactResp.GetMessage()
	if contactMsg.GetContentType() != "contact" || contactMsg.GetSharedContact() == nil ||
		contactMsg.GetSharedContact().GetDisplayName() != "Ana Pérez" || contactMsg.GetSharedContact().GetPhoneNumber() != "+5491155550101" ||
		contactMsg.GetBody() != "Ana Pérez" {
		t.Fatalf("contacto mal armado: %+v", contactMsg)
	}

	// Validaciones: coordenadas fuera de rango, contacto sin datos, mensaje vacío.
	if _, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{ConversationId: "conv-loc", Location: &conduitv1.ProtoLocation{Latitude: 120, Longitude: 0}}); err == nil {
		t.Fatalf("latitud fuera de rango debía fallar")
	}
	if _, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{ConversationId: "conv-loc", SharedContact: &conduitv1.ProtoSharedContact{}}); err == nil {
		t.Fatalf("contacto vacío debía fallar")
	}
	if _, err := srv.SendMessage(ctx, &conduitv1.SendMessageRequest{ConversationId: "conv-loc"}); err == nil {
		t.Fatalf("mensaje vacío debía fallar")
	}
}
