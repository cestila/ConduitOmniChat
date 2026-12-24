# Versión y hashes de los binarios precompilados que publica cada release.
#
# NO editar a mano: .github/workflows/release.yml recalcula este archivo con los
# artefactos del tag recién publicado (job `nix-hashes`) y abre el PR de bump.
# Ver docs/RELEASING.md.
{
  version = "1.0.7";
  # Conduit-Tauri-<version>.AppImage (shell Tauri; placeholder hasta el primer release T5)
  tauriAppImageHash = "sha256-Y3ouxoUJZ+rTdzVFH9RiRSNLeyswuj40PWevVYCp4wg=";
  # conduitd_<version>_linux_amd64.tar.gz
  conduitdHash = "sha256-Lccwt5WbS9I/BEI/9efTg01x2iAi1/8oAwtqEPcrcBw=";
}
