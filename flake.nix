{
  description = "ConduitOmniChat - Local-first multi-network chat client";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };

        # Versión y hashes de los binarios precompilados: los mantiene el job
        # `nix-hashes` de .github/workflows/release.yml, nunca a mano.
        binaries = import ./binaries.nix;

        version = binaries.version;

        # -------------------------------------------------------------
        # 0. Librerías nativas del shell Tauri (T5)
        # -------------------------------------------------------------
        # En nixpkgs recientes `webkit2gtk-4_1` se renombró a `webkitgtk_4_1`
        # (misma ABI WebKitGTK 4.1 contra gtk3). Se acepta cualquiera de los dos.
        tauriWebkit =
          if pkgs ? webkit2gtk-4_1 then pkgs.webkit2gtk-4_1 else pkgs.webkitgtk_4_1;
        tauriNativeLibs = [
          tauriWebkit
          pkgs.gtk3
          pkgs.libsoup_3
          pkgs.librsvg
          pkgs.glib
          pkgs.openssl
        ];
        # GStreamer plugins que WebKitGTK necesita para MediaRecorder
        # (uritranscodebin vive en gst-plugins-bad; opus/vpx en base/good y
        # libav/ugly completan códecs).
        tauriGstPlugins = with pkgs.gst_all_1; [
          gst-plugins-base
          gst-plugins-good
          gst-plugins-bad
          gst-plugins-ugly
          gst-libav
        ];
        tauriGstAll = [ pkgs.gst_all_1.gstreamer.out ] ++ tauriGstPlugins;
        tauriPkgConfigPath = pkgs.lib.makeSearchPathOutput "dev" "lib/pkgconfig" tauriNativeLibs;
        tauriLibraryPath = pkgs.lib.makeLibraryPath (tauriNativeLibs ++ tauriGstPlugins);
        tauriGstPluginPath = pkgs.lib.makeSearchPath "lib/gstreamer-1.0" tauriGstAll;
        # Esquemas GSettings de GTK3 y del escritorio (evita abort en FileChooser).
        tauriGsettingsSchemas = "${pkgs.gtk3}/share/gsettings-schemas/${pkgs.gtk3.name}:${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}";

        # -------------------------------------------------------------
        # 1. Official Precompiled Binary Release
        # -------------------------------------------------------------
        # El shell Electron (conduit-gui-bin, AppImage Conduit-<version>.AppImage)
        # se retiró en T5b; el binario precompilado de escritorio es ahora el
        # AppImage del shell Tauri (conduit-gui-tauri-bin).
        conduitd-bin = pkgs.stdenv.mkDerivation {
          pname = "conduitd";
          inherit version;

          src = pkgs.fetchurl {
            url = "https://github.com/cestila/ConduitOmniChat/releases/download/v${version}/conduitd_${version}_linux_amd64.tar.gz";
            hash = binaries.conduitdHash;
          };

          sourceRoot = ".";

          installPhase = ''
            mkdir -p $out/bin
            cp conduitd $out/bin/conduitd
            chmod +x $out/bin/conduitd
          '';

          meta = with pkgs.lib; {
            description = "Background daemon for ConduitOmniChat (Official precompiled binary)";
            homepage = "https://github.com/cestila/ConduitOmniChat";
            license = licenses.asl20;
            mainProgram = "conduitd";
            platforms = [ "x86_64-linux" ];
          };
        };

        # -------------------------------------------------------------
        # 2. Source-Built Targets (Development / Main branch)
        # -------------------------------------------------------------
        conduitd-source = pkgs.buildGoModule {
          pname = "conduitd-source";
          version = "${version}-dev";

          src = pkgs.lib.cleanSourceWith {
            src = ./.;
            filter = path: type:
              let
                rel = pkgs.lib.removePrefix (toString ./.) (toString path);
              in
                type != "socket" && (
                  pkgs.lib.hasPrefix "/core" rel ||
                  pkgs.lib.hasPrefix "/sdk" rel ||
                  rel == ""
                );
          };

          modRoot = "./core";
          vendorHash = "sha256-/jpIrA0s2God7+lG63vsnk4WOkm0w0rx88Tp3i4M6kY=";

          subPackages = [ "cmd/conduitd" ];

          ldflags = [
            "-s"
            "-w"
            "-X github.com/cestila/ConduitOmniChat/core/pkg/buildinfo.Version=v${version}-dev"
            "-X github.com/cestila/ConduitOmniChat/core/pkg/buildinfo.Commit=${self.shortRev or self.dirtyShortRev or "nix"}"
            "-X github.com/cestila/ConduitOmniChat/core/pkg/buildinfo.Date=${self.lastModifiedDate or "unknown"}"
          ];

          meta = with pkgs.lib; {
            description = "Background daemon for ConduitOmniChat (Built from source)";
            homepage = "https://github.com/cestila/ConduitOmniChat";
            license = licenses.asl20;
            mainProgram = "conduitd";
            platforms = platforms.unix;
          };
        };

        # -------------------------------------------------------------
        # 3. Shell Tauri v2 (T5; shell de escritorio único desde T5b)
        # -------------------------------------------------------------
        # Construye `gui/src-tauri` desde fuente con el mismo Cargo.lock del repo.
        # `build.rs` compila `sdk/proto/conduit.proto` y `frontendDist = ../src`
        # embeba el renderer, por eso el source incluye gui/src y sdk/proto.
        conduit-gui-tauri-src = pkgs.rustPlatform.buildRustPackage {
          pname = "conduit-gui-tauri";
          version = "${version}-dev";

          # La fuente del flake ya respeta git (excluye target/gen ignorados) y
          # conserva gui/src-tauri/Cargo.lock, gui/src y sdk/proto que piden
          # cargoLock, frontendDist y build.rs.
          src = ./.;

          cargoRoot = "gui/src-tauri";
          buildAndTestSubdir = "gui/src-tauri";
          cargoLock = {
            lockFile = ./gui/src-tauri/Cargo.lock;
          };
          # Los tests de Rust corren en `cargo test` (y en CI), no en el build.
          doCheck = false;

          nativeBuildInputs = with pkgs; [
            pkg-config
            # `build.rs` compila `sdk/proto/conduit.proto` con tonic-build.
            protobuf
            makeWrapper
          ];

          buildInputs = pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux (tauriNativeLibs ++ [ pkgs.gst_all_1.gstreamer.out ] ++ tauriGstPlugins ++ [ pkgs.gsettings-desktop-schemas ]);

          env = pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
            PKG_CONFIG_PATH = tauriPkgConfigPath;
          };

          postInstall = ''
            mv $out/bin/conduit-shell $out/bin/conduit-gui-tauri

            mkdir -p $out/share/applications
            cat << 'DESKTOP' > $out/share/applications/conduit-gui-tauri.desktop
[Desktop Entry]
Name=Conduit OmniChat (Tauri)
Comment=Local-first multi-network chat client (Tauri shell, built from source)
Exec=conduit-gui-tauri %U
Terminal=false
Type=Application
Icon=conduit-gui-tauri
Categories=Network;Chat;InstantMessaging;
StartupWMClass=Conduit
DESKTOP

            mkdir -p $out/share/icons/hicolor/128x128/apps
            cp ${./gui/src-tauri/icons/icon.png} $out/share/icons/hicolor/128x128/apps/conduit-gui-tauri.png
          '';

          postFixup = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
            wrapProgram $out/bin/conduit-gui-tauri \
              --prefix LD_LIBRARY_PATH : ${tauriLibraryPath} \
              --prefix GST_PLUGIN_SYSTEM_PATH_1_0 : ${tauriGstPluginPath} \
              --prefix GIO_EXTRA_MODULES : ${pkgs.glib-networking}/lib/gio/modules \
              --prefix XDG_DATA_DIRS : ${tauriGsettingsSchemas} \
              --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.wl-clipboard pkgs.xclip pkgs.zenity ]}
          '';

          meta = with pkgs.lib; {
            description = "GUI desktop client for ConduitOmniChat (Tauri shell, built from source)";
            homepage = "https://github.com/cestila/ConduitOmniChat";
            license = licenses.asl20;
            mainProgram = "conduit-gui-tauri";
            platforms = platforms.linux;
          };
        };

        # Binario Tauri precompilado del release; el hash lo actualiza el job
        # `nix-hashes` de .github/workflows/release.yml en `binaries.nix`.
        # Requiere el AppImage publicado en el release (el placeholder actual no
        # es un hash real: el build desde fuente es `conduit-gui-tauri`).
        conduit-gui-tauri-bin = pkgs.appimageTools.wrapType2 {
          pname = "conduit-gui-tauri";
          inherit version;

          src = pkgs.fetchurl {
            url = "https://github.com/cestila/ConduitOmniChat/releases/download/v${version}/Conduit-Tauri-${version}.AppImage";
            hash = binaries.tauriAppImageHash;
          };

          extraPkgs = _: pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux (tauriNativeLibs ++ [ pkgs.gst_all_1.gstreamer.out ] ++ tauriGstPlugins ++ [ pkgs.gsettings-desktop-schemas pkgs.zenity pkgs.wl-clipboard pkgs.xclip ]);

          profile = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
            export GST_PLUGIN_PATH_1_0="${tauriGstPluginPath}''${GST_PLUGIN_PATH_1_0:+:$GST_PLUGIN_PATH_1_0}"
            export GST_PLUGIN_SYSTEM_PATH_1_0="${tauriGstPluginPath}:/usr/lib64/gstreamer-1.0:/usr/lib/gstreamer-1.0''${GST_PLUGIN_SYSTEM_PATH_1_0:+:$GST_PLUGIN_SYSTEM_PATH_1_0}"
            export GST_REGISTRY_FORK=no
            export XDG_DATA_DIRS="${tauriGsettingsSchemas}''${XDG_DATA_DIRS:+:$XDG_DATA_DIRS}"
          '';

          extraInstallCommands = ''
            mkdir -p $out/share/applications
            cat << 'DESKTOP' > $out/share/applications/conduit-gui-tauri.desktop
[Desktop Entry]
Name=Conduit OmniChat (Tauri)
Comment=Local-first multi-network chat client (Tauri shell)
Exec=conduit-gui-tauri %U
Terminal=false
Type=Application
Icon=conduit-gui-tauri
Categories=Network;Chat;InstantMessaging;
StartupWMClass=Conduit
DESKTOP

            mkdir -p $out/share/icons/hicolor/128x128/apps
            cp ${./gui/src-tauri/icons/icon.png} $out/share/icons/hicolor/128x128/apps/conduit-gui-tauri.png
          '';

          meta = with pkgs.lib; {
            description = "GUI desktop client for ConduitOmniChat (Tauri shell, precompiled release)";
            homepage = "https://github.com/cestila/ConduitOmniChat";
            license = licenses.asl20;
            mainProgram = "conduit-gui-tauri";
            platforms = [ "x86_64-linux" ];
          };
        };

        tauriDevShell = pkgs.mkShell {
          name = "conduit-tauri-shell";

          nativeBuildInputs = with pkgs; [
            cargo
            rustc
            pkg-config
            # `build.rs` compila `sdk/proto/conduit.proto` con tonic-build.
            protobuf
          ];

          buildInputs = tauriNativeLibs ++ [ pkgs.gst_all_1.gstreamer.out ] ++ tauriGstPlugins ++ [ pkgs.glib-networking pkgs.gsettings-desktop-schemas pkgs.wl-clipboard pkgs.xclip pkgs.zenity ];

          PKG_CONFIG_PATH = tauriPkgConfigPath;
          LD_LIBRARY_PATH = tauriLibraryPath;
          GST_PLUGIN_SYSTEM_PATH_1_0 = tauriGstPluginPath;
          # Módulo TLS para que el webview cargue https (avatares remotos, previews).
          GIO_EXTRA_MODULES = "${pkgs.glib-networking}/lib/gio/modules";

          shellHook = ''
            export XDG_DATA_DIRS="${tauriGsettingsSchemas}''${XDG_DATA_DIRS:+:$XDG_DATA_DIRS}"
            echo "conduit-tauri-shell listo: $(cargo --version 2>/dev/null || echo 'cargo no disponible')"
          '';
        };
      in
      {
        packages = {
          # Default: shell Tauri v2 (Electron retirado en T5b)
          default = conduit-gui-tauri-src;
          conduit-gui = conduit-gui-tauri-src;
          conduitd = conduitd-bin;

          # Optional: conduitd built from source (main branch / local modifications)
          conduitd-source = conduitd-source;

          # Shell Tauri v2 (T5): desde fuente y AppImage precompilado del release
          conduit-gui-tauri = conduit-gui-tauri-src;
          conduit-gui-tauri-bin = conduit-gui-tauri-bin;
        };

        apps = {
          default = flake-utils.lib.mkApp { drv = conduit-gui-tauri-src; };
          conduit-gui = flake-utils.lib.mkApp { drv = conduit-gui-tauri-src; };
          conduitd = flake-utils.lib.mkApp { drv = conduitd-bin; };

          conduitd-source = flake-utils.lib.mkApp { drv = conduitd-source; };

          conduit-gui-tauri = flake-utils.lib.mkApp { drv = conduit-gui-tauri-src; };
          conduit-gui-tauri-bin = flake-utils.lib.mkApp { drv = conduit-gui-tauri-bin; };
        };

        devShells = {
          default = tauriDevShell;
          conduit-tauri = tauriDevShell;
        };
      }
    );
}
