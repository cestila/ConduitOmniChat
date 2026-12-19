//! Política de permisos de la webview (T2b).
//!
//! WebKitGTK no trae prompt de micrófono utilizable desde la app: el shell debe
//! responder el permiso desde Rust. La decisión se concentra en funciones puras
//! testeables (`media_permission_allowed`, `origin_from_url`,
//! `permission_response_for`); el handler de Tauri solo las invoca.
//!
//! Límite real de la API (R1-003, verificado en tauri 2.13.1 / wry 0.58.2):
//! `WebviewBuilder::on_permission_request` entrega `(Webview<R>, PermissionKind)`
//! y `Webview::url()` es la URL del documento top-level; wry solo pasa
//! `PermissionKind` al handler (`with_permission_handler(Fn(PermissionKind) -> ..)`)
//! y `WebKitUserMediaPermissionRequest` no expone frame ni origen. No hay, por
//! tanto, señal por frame: un iframe de terceros que pida el micrófono vería el
//! mismo `PermissionKind::Microphone` que el frame propio. La mitigación es
//! `SUBFRAME_MEDIA_GUARD_SCRIPT`, inyectada en todos los frames con
//! `initialization_script_for_all_frames`, que rechaza la captura fuera del
//! frame principal. El gap residual está documentado en `README.md`.

use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::Url;

/// Script inyectado en todos los frames (`initialization_script_for_all_frames`):
/// en subframes reemplaza `getUserMedia`/`getDisplayMedia` por un rechazo
/// `NotAllowedError`; en el frame principal no hace nada.
pub const SUBFRAME_MEDIA_GUARD_SCRIPT: &str = include_str!("../shim/subframe-media-guard.js");

/// Decides whether an origin is our own Tauri app origin.
///
/// On Linux the embedded assets are served from `tauri://localhost`; on Windows
/// Tauri uses `http(s)://tauri.localhost`. Every other origin is denied.
pub fn media_permission_allowed(origin: &str) -> bool {
    let normalized = origin.trim().to_ascii_lowercase();
    let normalized = normalized.strip_suffix('/').unwrap_or(&normalized);
    matches!(
        normalized,
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    )
}

/// Extracts a canonical `scheme://host[:port]` origin string from a URL.
///
/// `url::Url::origin()` returns an opaque origin for custom schemes such as
/// `tauri://`, so the shell canonicalizes scheme/host/port itself.
pub fn origin_from_url(url: &Url) -> String {
    match url.host_str() {
        Some(host) => match url.port() {
            Some(port) => format!("{}://{}:{}", url.scheme(), host, port),
            None => format!("{}://{}", url.scheme(), host),
        },
        None => "null".to_string(),
    }
}

/// Pure policy for a webview permission request.
pub fn permission_response_for(origin: &str, kind: PermissionKind) -> PermissionResponse {
    if media_permission_allowed(origin) && kind == PermissionKind::Microphone {
        PermissionResponse::Allow
    } else {
        PermissionResponse::Deny
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_the_tauri_app_origin() {
        assert!(media_permission_allowed("tauri://localhost"));
        assert!(media_permission_allowed("http://tauri.localhost"));
        assert!(media_permission_allowed("https://tauri.localhost"));
    }

    #[test]
    fn normalizes_case_and_trailing_slash() {
        assert!(media_permission_allowed("TAURI://LOCALHOST"));
        assert!(media_permission_allowed("tauri://localhost/"));
        assert!(!media_permission_allowed("tauri://localhost/evil"));
    }

    #[test]
    fn denies_every_other_origin() {
        assert!(!media_permission_allowed(""));
        assert!(!media_permission_allowed("null"));
        assert!(!media_permission_allowed("https://example.com"));
        assert!(!media_permission_allowed("http://localhost:3000"));
        assert!(!media_permission_allowed("tauri://localhost.evil.com"));
        assert!(!media_permission_allowed("https://tauri.localhost.evil.com"));
        assert!(!media_permission_allowed("tauri://127.0.0.1"));
        assert!(!media_permission_allowed("file://"));
    }

    #[test]
    fn origin_from_url_extracts_scheme_host_and_port() {
        let tauri = Url::parse("tauri://localhost/index.html").unwrap();
        assert_eq!(origin_from_url(&tauri), "tauri://localhost");
        let https = Url::parse("https://tauri.localhost/foo?x=1").unwrap();
        assert_eq!(origin_from_url(&https), "https://tauri.localhost");
        let local = Url::parse("http://localhost:3000/index.html").unwrap();
        assert_eq!(origin_from_url(&local), "http://localhost:3000");
        let data = Url::parse("data:text/plain,hi").unwrap();
        assert_eq!(origin_from_url(&data), "null");
    }

    #[test]
    fn only_microphone_is_granted_and_only_to_the_app_origin() {
        assert_eq!(
            permission_response_for("tauri://localhost", PermissionKind::Microphone),
            PermissionResponse::Allow
        );
        assert_eq!(
            permission_response_for("tauri://localhost", PermissionKind::Camera),
            PermissionResponse::Deny
        );
        assert_eq!(
            permission_response_for("tauri://localhost", PermissionKind::Geolocation),
            PermissionResponse::Deny
        );
        assert_eq!(
            permission_response_for("tauri://localhost", PermissionKind::DisplayCapture),
            PermissionResponse::Deny
        );
        assert_eq!(
            permission_response_for("https://evil.example", PermissionKind::Microphone),
            PermissionResponse::Deny
        );
        assert_eq!(
            permission_response_for("https://evil.example", PermissionKind::Other),
            PermissionResponse::Deny
        );
    }

    #[test]
    fn subframe_guard_script_is_wired_for_all_frames() {
        let script = SUBFRAME_MEDIA_GUARD_SCRIPT;
        assert!(!script.trim().is_empty());
        assert!(script.contains("window.top"));
        assert!(script.contains("getUserMedia"));
        assert!(script.contains("NotAllowedError"));
    }
}
