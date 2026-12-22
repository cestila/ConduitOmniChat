# Versión y hashes de los binarios precompilados que publica cada release.
#
# NO editar a mano: .github/workflows/release.yml recalcula este archivo con los
# artefactos del tag recién publicado (job `nix-hashes`) y abre el PR de bump.
# Ver docs/RELEASING.md.
{
  version = "1.0.1";
  # Conduit-Tauri-<version>.AppImage (shell Tauri; placeholder hasta el primer release T5)
  tauriAppImageHash = "sha256-uNRyY8T7dKZNAvqS5UK1a3Y7tpH4J53JUgDwGCJ5Ux4=";
  # conduitd_<version>_linux_amd64.tar.gz
  conduitdHash = "sha256-rN01BJjzsk85jSpDYUz77Ne6vXBQbogKlYte3paMGi8=";
}
