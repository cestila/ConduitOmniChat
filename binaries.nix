# Versión y hashes de los binarios precompilados que publica cada release.
#
# NO editar a mano: .github/workflows/release.yml recalcula este archivo con los
# artefactos del tag recién publicado (job `nix-hashes`) y abre el PR de bump.
# Ver docs/RELEASING.md.
{
  version = "1.0.5";
  # Conduit-Tauri-<version>.AppImage (shell Tauri; placeholder hasta el primer release T5)
  tauriAppImageHash = "sha256-OxdCOFOc3GiYMymjHKyLm+mkagSb/dJIA6bJJ7fwA9k=";
  # conduitd_<version>_linux_amd64.tar.gz
  conduitdHash = "sha256-VjL40HDpk+ZFmgGPcz01Bpdh7hoWCs+olxdWQCFLDvU=";
}
