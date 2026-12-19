package pluginsdk_test

import (
	"testing"

	"github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/cestila/ConduitOmniChat/sdk/pluginsdk"
)

// baseManifest is a minimal manifest that ValidateManifest already accepts.
func baseManifest() *conduitv1.PluginManifest {
	return &conduitv1.PluginManifest{
		Id:              "demo",
		DisplayName:     "Demo",
		Provider:        conduitv1.Provider_PROVIDER_TELEGRAM,
		ProtocolVersion: pluginsdk.ProtocolVersion,
	}
}

// TestCapabilityGroupInfoKey pins the wire value clients and plugins agree on.
func TestCapabilityGroupInfoKey(t *testing.T) {
	if got, want := pluginsdk.CapabilityGroupInfo, "group_info"; got != want {
		t.Fatalf("CapabilityGroupInfo = %q, want %q", got, want)
	}
}

// TestValidateManifestAcceptsOptionalGroupInfo pins that advertising group_info
// is optional: manifests without it keep validating exactly as before.
func TestValidateManifestAcceptsOptionalGroupInfo(t *testing.T) {
	without := baseManifest()
	if err := pluginsdk.ValidateManifest(without); err != nil {
		t.Fatalf("manifest without %s: unexpected error %v", pluginsdk.CapabilityGroupInfo, err)
	}

	with := baseManifest()
	with.Capabilities = []string{"reactions", pluginsdk.CapabilityGroupInfo}
	if err := pluginsdk.ValidateManifest(with); err != nil {
		t.Fatalf("manifest with %s: unexpected error %v", pluginsdk.CapabilityGroupInfo, err)
	}
}

// S2: la capability de crear/cerrar encuestas se declara con el nombre acordado.
func TestCapabilityPollCreateConstant(t *testing.T) {
	if got, want := pluginsdk.CapabilityPollCreate, "poll_create"; got != want {
		t.Fatalf("CapabilityPollCreate = %q, want %q", got, want)
	}
}
