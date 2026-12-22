# Versión y hashes de los binarios precompilados que publica cada release.
#
# NO editar a mano: .github/workflows/release.yml recalcula este archivo con los
# artefactos del tag recién publicado (job `nix-hashes`) y abre el PR de bump.
# Ver docs/RELEASING.md.
{
  version = "1.0.3";
  # Conduit-Tauri-<version>.AppImage (shell Tauri; placeholder hasta el primer release T5)
  tauriAppImageHash = "sha256-ssCubItXEOC+oFVJU3acLxPGV7cSzh2SsjElvN1WGco=";
  # conduitd_<version>_linux_amd64.tar.gz
  conduitdHash = "sha256-aqgE7Uirnbh3xf1TEVkw3CJU+SuO0sDRw69CGaiEhOA=";
}
