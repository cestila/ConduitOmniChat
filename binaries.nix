# Versión y hashes de los binarios precompilados que publica cada release.
#
# NO editar a mano: .github/workflows/release.yml recalcula este archivo con los
# artefactos del tag recién publicado (job `nix-hashes`) y abre el PR de bump.
# Ver docs/RELEASING.md.
{
  version = "1.0.6";
  # Conduit-Tauri-<version>.AppImage (shell Tauri; placeholder hasta el primer release T5)
  tauriAppImageHash = "sha256-AlA4TJtbXNY9ynIKVAHqL7zWawj7EHLl9HOdjLnl8OM=";
  # conduitd_<version>_linux_amd64.tar.gz
  conduitdHash = "sha256-FXydydRED1GmU9zSuce4A8P642bXuC3CJp67U1QImtc=";
}
