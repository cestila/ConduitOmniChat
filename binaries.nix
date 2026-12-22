# Versión y hashes de los binarios precompilados que publica cada release.
#
# NO editar a mano: .github/workflows/release.yml recalcula este archivo con los
# artefactos del tag recién publicado (job `nix-hashes`) y abre el PR de bump.
# Ver docs/RELEASING.md.
{
  version = "1.0.2";
  # Conduit-Tauri-<version>.AppImage (shell Tauri; placeholder hasta el primer release T5)
  tauriAppImageHash = "sha256-iM4mJLGa2DrNmv0j6P0ASv5VdeZ4hp9FAyw/JXQC+oI=";
  # conduitd_<version>_linux_amd64.tar.gz
  conduitdHash = "sha256-ZzBlhY7j+WfZMHdUSvd8EosVqWOKrT5/xR7UNfJKn2g=";
}
