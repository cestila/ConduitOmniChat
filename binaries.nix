# Versión y hashes de los binarios precompilados que publica cada release.
#
# NO editar a mano: .github/workflows/release.yml recalcula este archivo con los
# artefactos del tag recién publicado (job `nix-hashes`) y abre el PR de bump.
# Ver docs/RELEASING.md.
{
  version = "1.0.4";
  # Conduit-Tauri-<version>.AppImage (shell Tauri; placeholder hasta el primer release T5)
  tauriAppImageHash = "sha256-iabsbudc6Tf6ibcGutpCRW9olfvVeqWQLKrw8hCLyDM=";
  # conduitd_<version>_linux_amd64.tar.gz
  conduitdHash = "sha256-ePo79FkiTWE0HVBUPtJ+nC7sPRqEjtO2JY85pXd4xx4=";
}
