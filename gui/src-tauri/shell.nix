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
    # Bandeja del sistema (Fase 3): libappindicator para el icono de Tauri.
    (if pkgs ? libayatana-appindicator then pkgs.libayatana-appindicator else pkgs.libappindicator-gtk3)
  ];

  # GStreamer plugins que WebKitGTK necesita para MediaRecorder en el smoke de
  # T2b (uritranscodebin vive en gst-plugins-bad; opus/vpx en base/good y
  # libav/ugly completan códecs). El empaquetado final es T5.
  gstPlugins = with pkgs.gst_all_1; [
    gst-plugins-base
    gst-plugins-good
    gst-plugins-bad
    gst-plugins-ugly
    gst-libav
  ];
  gstAll = [ pkgs.gst_all_1.gstreamer.out ] ++ gstPlugins;

  # Esquemas GSettings de GTK3 y del escritorio: sin ellos el diálogo nativo
  # FileChooser (tauri-plugin-dialog) aborta con
  # `Settings schema 'org.gtk.Settings.FileChooser' is not installed`.
  gsettingsSchemas = "${pkgs.gtk3}/share/gsettings-schemas/${pkgs.gtk3.name}:${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}";
in
pkgs.mkShell {
  name = "conduit-tauri-shell";

  nativeBuildInputs = with pkgs; [
    cargo
    rustc
    pkg-config
    # T4b: `build.rs` compila `sdk/proto/conduit.proto` con tonic-build.
    protobuf
  ];

  buildInputs = nativeLibs ++ [ pkgs.gst_all_1.gstreamer.out ] ++ gstPlugins ++ [ pkgs.glib-networking pkgs.gsettings-desktop-schemas ];

  # pkg-config de webkit2gtk/gtk3/libsoup vive en la salida `dev` de cada paquete.
  PKG_CONFIG_PATH = pkgs.lib.makeSearchPathOutput "dev" "lib/pkgconfig" nativeLibs;

  # En NixOS no hay FHS: el binario necesita las rutas de las libs en runtime.
  LD_LIBRARY_PATH = pkgs.lib.makeLibraryPath nativeLibs;

  # WebKitGTK descubre los plugins de MediaRecorder vía esta variable; se arma
  # explícita porque el setup hook de webkit2gtk solo aporta base/good.
  GST_PLUGIN_SYSTEM_PATH_1_0 = pkgs.lib.makeSearchPath "lib/gstreamer-1.0" gstAll;

  # Sin el módulo TLS de glib-networking el webview no carga ningún https
  # (íconos remotos, avatares de proveedores, previews de enlaces).
  GIO_EXTRA_MODULES = "${pkgs.glib-networking}/lib/gio/modules";

  shellHook = ''
    export XDG_DATA_DIRS="${gsettingsSchemas}''${XDG_DATA_DIRS:+:$XDG_DATA_DIRS}"
    echo "conduit-tauri-shell listo: $(cargo --version 2>/dev/null || echo 'cargo no disponible')"
  '';
}
