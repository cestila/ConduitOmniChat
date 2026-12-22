# Versión y hashes de los binarios precompilados que publica cada release.
#
# NO editar a mano: .github/workflows/release.yml recalcula este archivo con los
# artefactos del tag recién publicado (job `nix-hashes`) y abre el PR de bump.
# Ver docs/RELEASING.md.
{
  version = "1.0.0";
  # Conduit-Tauri-<version>.AppImage (shell Tauri; placeholder hasta el primer release T5)
  tauriAppImageHash = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
  # conduitd_<version>_linux_amd64.tar.gz
  conduitdHash = "sha256-/Vwr5reGttX5Q4hy+ecm6jNpLKT6+E/C0L9mALEyJ2I=";
}
