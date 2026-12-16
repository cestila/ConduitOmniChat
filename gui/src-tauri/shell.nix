# Entorno de desarrollo del shell Tauri v2 (tareas T2 y T5).
#
#   nix-shell gui/src-tauri/shell.nix --run 'cargo --version'
#   nix-shell gui/src-tauri/shell.nix --run 'cargo check --manifest-path gui/src-tauri/Cargo.toml'
#   nix-shell gui/src-tauri/shell.nix --run 'cargo run --manifest-path gui/src-tauri/Cargo.toml'
#
# El empaquetado (flake.nix / binaries.nix / release) es T5: este archivo es
# solo el entorno de desarrollo para compilar y ejecutar el shell.
{ pkgs ? import <nixpkgs> { } }:

let
  # En nixpkgs recientes `webkit2gtk-4_1` se renombró a `webkitgtk_4_1` (misma ABI
  # WebKitGTK 4.1 construida contra gtk3). Se acepta cualquiera de los dos nombres.
  webkit2gtk = if pkgs ? webkit2gtk-4_1 then pkgs.webkit2gtk-4_1 else pkgs.webkitgtk_4_1;

  # Bibliotecas nativas que webkit2gtk-4.1/gtk3 necesitan vía pkg-config.
  nativeLibs = [
    webkit2gtk
    pkgs.gtk3
    pkgs.libsoup_3
    pkgs.librsvg
    pkgs.glib
    pkgs.openssl
  ];
in
pkgs.mkShell {
  name = "conduit-tauri-shell";

  nativeBuildInputs = with pkgs; [
    cargo
    rustc
    pkg-config
  ];

  buildInputs = nativeLibs;

  # pkg-config de webkit2gtk/gtk3/libsoup vive en la salida `dev` de cada paquete.
  PKG_CONFIG_PATH = pkgs.lib.makeSearchPathOutput "dev" "lib/pkgconfig" nativeLibs;

  # En NixOS no hay FHS: el binario necesita las rutas de las libs en runtime.
  LD_LIBRARY_PATH = pkgs.lib.makeLibraryPath nativeLibs;

  shellHook = ''
    echo "conduit-tauri-shell listo: $(cargo --version 2>/dev/null || echo 'cargo no disponible')"
  '';
}
