# Versión y hashes de los binarios precompilados que publica cada release.
#
# NO editar a mano: .github/workflows/release.yml recalcula este archivo con los
# artefactos del tag recién publicado (job `nix-hashes`) y abre el PR de bump.
# Ver docs/RELEASING.md.
{
  version = "0.4.0";
  # Conduit-<version>.AppImage (shell Electron)
  appImageHash = "sha256-ESPViHOl9cDtkjd5/Vg+eEbhEKPv75cK5Q93ilv4+/I=";
  # Conduit-Tauri-<version>.AppImage (shell Tauri; placeholder hasta el primer release T5)
  tauriAppImageHash = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
  # conduitd_<version>_linux_amd64.tar.gz
  conduitdHash = "sha256-o0ITY1927EYgbmLzY9j4B+qO9YHWg64aoRlpgT8WUDM=";
}
