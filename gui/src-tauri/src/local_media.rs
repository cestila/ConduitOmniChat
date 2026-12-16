//! Protocolo `local-media://` (T2b).
//!
//! Replica el registro de Electron (`gui/main.js:856-865`): el renderer arma
//! `local-media://${encodeURIComponent(absPath)}` y el handler decodifica el
//! path. En Tauri se registra como URI scheme protocol nativo; la conversión
//! URL→path vive en una función pura testeable.

use std::collections::BTreeSet;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use tauri::http::{header, Request, Response, StatusCode};

/// Cota máxima (en bytes) que `local-media://` sirve por request (R4-001):
/// no hay `Range`/streaming, así que el cuerpo completo se lee en memoria y
/// cualquier archivo más grande responde 404.
pub const MAX_MEDIA_BYTES: u64 = 64 * 1024 * 1024;

/// Prefijos de los subdirectorios temporales que el shell usa para adjuntos
/// pegados (`gui/main.js:663`) y notas de voz (`gui/main.js:678`).
pub const STAGING_DIR_PREFIXES: [&str; 2] = ["conduit-paste-", "conduit-voice-"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalMediaError {
    UnsupportedScheme,
    MalformedPercentEncoding,
    InvalidUtf8,
    NotAbsolute,
    Traversal,
    InvalidPath,
    NotFound,
    NotAllowed,
    NotRegularFile,
    TooLarge,
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str) -> Result<String, LocalMediaError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return Err(LocalMediaError::MalformedPercentEncoding);
            }
            let high = hex_value(bytes[index + 1])
                .ok_or(LocalMediaError::MalformedPercentEncoding)?;
            let low = hex_value(bytes[index + 2])
                .ok_or(LocalMediaError::MalformedPercentEncoding)?;
            out.push((high << 4) | low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).map_err(|_| LocalMediaError::InvalidUtf8)
}

/// Converts a `local-media://...` URL into the absolute filesystem path it
/// refers to, rejecting malformed encodings, non-absolute paths and traversal.
///
/// Acepta dos formas:
/// - `local-media://<encodeURIComponent(absPath)>` — la que emite el renderer
///   (`gui/src/app.js:5742-5745,5778`) y que replica Electron.
/// - `local-media://localhost/<absPath>` — la única forma absoluta que
///   `http::Uri` (y por lo tanto wry) acepta: `http::Uri` exige una authority
///   no vacía y rechaza `%2F` en ella, así que la forma del renderer no puede
///   llegar a `handle_request` sin un cambio de URL (T4).
pub fn local_media_url_to_path(url: &str) -> Result<PathBuf, LocalMediaError> {
    let trimmed = url.trim();
    let scheme_end = trimmed.find("://").ok_or(LocalMediaError::UnsupportedScheme)?;
    let scheme = &trimmed[..scheme_end];
    if !scheme.eq_ignore_ascii_case("local-media") {
        return Err(LocalMediaError::UnsupportedScheme);
    }

    let rest = &trimmed[scheme_end + 3..];
    let rest = match rest.strip_prefix("localhost") {
        Some(tail) if tail.starts_with('/') => tail,
        _ => rest,
    };
    let decoded = percent_decode(rest)?;
    if decoded.contains('\0') {
        return Err(LocalMediaError::InvalidPath);
    }

    let path = PathBuf::from(&decoded);
    if !path.is_absolute() {
        return Err(LocalMediaError::NotAbsolute);
    }
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err(LocalMediaError::Traversal);
    }
    Ok(path)
}

pub fn content_type_for_path(path: &Path) -> &'static str {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase());
    match extension.as_deref() {
        Some("webm") => "video/webm",
        Some("ogg") | Some("oga") | Some("opus") => "audio/ogg",
        Some("ogv") => "video/ogg",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("m4a") => "audio/mp4",
        Some("mp4") => "video/mp4",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("pdf") => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// Allowlist de directorios desde los que `local-media://` puede servir (R1-001):
///
/// - `media_root`: el árbol de media del daemon (`~/.local/share/conduit/media`,
///   `core/cmd/conduitd/main.go:40,137` y `gui/main.js:855`).
/// - `temp_root/<conduit-paste-*|conduit-voice-*>/...`: los subdirectorios que
///   el shell crea con `mkdtemp` para adjuntos pegados y notas de voz.
///
/// Cualquier otro path (adjuntos elegidos por el usuario en `pickFiles`, docs,
/// etc.) queda fuera hasta que T4 los cope a un directorio permitido.
/// Paths autorizados explícitamente por el usuario en `conduit:pickFiles`
/// (consentimiento explícito vía diálogo nativo). Se guardan canónicos.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MediaGrants {
    paths: BTreeSet<PathBuf>,
}

impl MediaGrants {
    pub fn allows(&self, path: &Path) -> bool {
        self.paths.contains(path)
    }

    pub fn insert(&mut self, path: PathBuf) {
        self.paths.insert(path);
    }

    pub fn is_empty(&self) -> bool {
        self.paths.is_empty()
    }

    fn canonicalized(&self) -> MediaGrants {
        let mut canonical = MediaGrants::default();
        for path in &self.paths {
            canonical.insert(std::fs::canonicalize(path).unwrap_or_else(|_| path.clone()));
        }
        canonical
    }
}

/// Estado gestionado por Tauri con los grants de la sesión (los agrega
/// `conduit:pickFiles`, los consume el protocolo `local-media://`).
#[derive(Default)]
pub struct MediaGrantState(Mutex<MediaGrants>);

impl MediaGrantState {
    /// Autoriza un path elegido por el usuario: exige archivo regular y guarda
    /// su forma canónica.
    pub fn grant(&self, path: &Path) -> Result<PathBuf, LocalMediaError> {
        let link_meta = std::fs::symlink_metadata(path).map_err(|_| LocalMediaError::NotFound)?;
        if link_meta.file_type().is_symlink() {
            return Err(LocalMediaError::NotAllowed);
        }
        if !link_meta.is_file() {
            return Err(LocalMediaError::NotRegularFile);
        }
        let canonical = std::fs::canonicalize(path).map_err(|_| LocalMediaError::NotFound)?;
        if let Ok(mut grants) = self.0.lock() {
            grants.insert(canonical.clone());
        }
        Ok(canonical)
    }

    pub fn snapshot(&self) -> MediaGrants {
        self.0.lock().map(|grants| grants.clone()).unwrap_or_default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaPolicy {
    pub media_root: Option<PathBuf>,
    pub temp_root: PathBuf,
    pub max_bytes: u64,
    pub grants: MediaGrants,
}

impl MediaPolicy {
    pub fn from_parts(home: Option<&Path>, temp_root: &Path) -> Self {
        MediaPolicy {
            media_root: home.map(|home| home.join(".local").join("share").join("conduit").join("media")),
            temp_root: temp_root.to_path_buf(),
            max_bytes: MAX_MEDIA_BYTES,
            grants: MediaGrants::default(),
        }
    }
}

/// Política por defecto derivada del entorno real del proceso.
pub fn default_media_policy() -> MediaPolicy {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    MediaPolicy::from_parts(home.as_deref(), &std::env::temp_dir())
}

/// Política pura (sin filesystem): decide si un path ya canónico puede servirse.
pub fn path_within_media_policy(path: &Path, policy: &MediaPolicy) -> bool {
    if !policy.grants.is_empty() && policy.grants.allows(path) {
        return true;
    }
    if let Some(root) = &policy.media_root {
        if path.starts_with(root) && path != root.as_path() {
            return true;
        }
    }
    if let Ok(relative) = path.strip_prefix(&policy.temp_root) {
        let mut components = relative.components();
        if let Some(Component::Normal(first)) = components.next() {
            let name = first.to_string_lossy();
            let staged = STAGING_DIR_PREFIXES
                .iter()
                .any(|prefix| name.starts_with(prefix));
            if staged && components.next().is_some() {
                return true;
            }
        }
    }
    false
}

fn canonicalize_roots(policy: &MediaPolicy) -> MediaPolicy {
    MediaPolicy {
        media_root: policy
            .media_root
            .as_ref()
            .and_then(|root| std::fs::canonicalize(root).ok()),
        temp_root: std::fs::canonicalize(&policy.temp_root)
            .unwrap_or_else(|_| policy.temp_root.clone()),
        max_bytes: policy.max_bytes,
        grants: policy.grants.canonicalized(),
    }
}

/// Valida el path pedido contra la allowlist y el filesystem: rechaza
/// symlinks (escape o no), archivos no regulares (FIFO, dispositivo, directorio)
/// y archivos por encima de `max_bytes`. Devuelve el path canónico.
pub fn resolve_media_path(path: &Path, policy: &MediaPolicy) -> Result<PathBuf, LocalMediaError> {
    let link_meta = std::fs::symlink_metadata(path).map_err(|_| LocalMediaError::NotFound)?;
    if link_meta.file_type().is_symlink() {
        return Err(LocalMediaError::NotAllowed);
    }
    if !link_meta.is_file() {
        return Err(LocalMediaError::NotRegularFile);
    }
    let canonical = std::fs::canonicalize(path).map_err(|_| LocalMediaError::NotFound)?;
    if !path_within_media_policy(&canonical, &canonicalize_roots(policy)) {
        return Err(LocalMediaError::NotAllowed);
    }
    if link_meta.len() > policy.max_bytes {
        return Err(LocalMediaError::TooLarge);
    }
    Ok(canonical)
}

/// Respuesta 404 uniforme: no se filtra si el path no existe o fue rechazado.
fn not_found() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(b"FILE_NOT_FOUND".to_vec())
        .expect("static 404 response must build")
}

/// Responde un request del protocolo `local-media://`: mismo decode/rechazo que
/// el handler de Electron (`FILE_NOT_FOUND` si el path es inválido, no existe o
/// queda fuera de la allowlist). Helper de tests; la app usa
/// `handle_request_with_grants`.
#[cfg(test)]
pub fn handle_request(request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    local_media_response(&request.uri().to_string())
}

/// Handler del protocolo en la app real: aplica la allowlist por defecto más los
/// grants de la sesión (`conduit:pickFiles`).
pub fn handle_request_with_grants(
    request: &Request<Vec<u8>>,
    grants: MediaGrants,
) -> Response<Vec<u8>> {
    let policy = MediaPolicy {
        grants,
        ..default_media_policy()
    };
    local_media_response_with(&request.uri().to_string(), &policy)
}

#[cfg(test)]
pub fn local_media_response(url: &str) -> Response<Vec<u8>> {
    local_media_response_with(url, &default_media_policy())
}

pub fn local_media_response_with(url: &str, policy: &MediaPolicy) -> Response<Vec<u8>> {
    let path = match local_media_url_to_path(url) {
        Ok(path) => path,
        Err(_) => return not_found(),
    };
    let canonical = match resolve_media_path(&path, policy) {
        Ok(path) => path,
        Err(_) => return not_found(),
    };
    // Lectura acotada (R4-001): nunca se leen más de `max_bytes + 1` bytes,
    // incluso si el archivo crece entre el `metadata` y el `read`.
    let file = match std::fs::File::open(&canonical) {
        Ok(file) => file,
        Err(_) => return not_found(),
    };
    let mut data = Vec::new();
    if file
        .take(policy.max_bytes.saturating_add(1))
        .read_to_end(&mut data)
        .is_err()
    {
        return not_found();
    }
    if data.len() as u64 > policy.max_bytes {
        return not_found();
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type_for_path(&canonical))
        .header(header::CONTENT_LENGTH, data.len().to_string())
        .body(data)
        .unwrap_or_else(|_| not_found())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_percent_encoded_absolute_paths() {
        assert_eq!(
            local_media_url_to_path("local-media://%2Fhome%2Fuser%2Fmedia%2Fnote.webm").unwrap(),
            PathBuf::from("/home/user/media/note.webm")
        );
        assert_eq!(
            local_media_url_to_path("local-media://%2Fhome%2Fuser%2Fmedia%2Fa%20b%28c%29.png")
                .unwrap(),
            PathBuf::from("/home/user/media/a b(c).png")
        );
    }

    #[test]
    fn accepts_unencoded_paths_and_lowercase_hex() {
        assert_eq!(
            local_media_url_to_path("local-media:///home/user/media/a.png").unwrap(),
            PathBuf::from("/home/user/media/a.png")
        );
        assert_eq!(
            local_media_url_to_path("local-media://%2fhome%2fuser%2fa.txt").unwrap(),
            PathBuf::from("/home/user/a.txt")
        );
    }

    #[test]
    fn rejects_wrong_scheme_and_relative_paths() {
        assert_eq!(
            local_media_url_to_path("file:///home/user/a.png"),
            Err(LocalMediaError::UnsupportedScheme)
        );
        assert_eq!(
            local_media_url_to_path("http://example.com/a.png"),
            Err(LocalMediaError::UnsupportedScheme)
        );
        assert_eq!(
            local_media_url_to_path("local-media://relative%2Fpath.png"),
            Err(LocalMediaError::NotAbsolute)
        );
        assert_eq!(
            local_media_url_to_path("local-media://"),
            Err(LocalMediaError::NotAbsolute)
        );
    }

    #[test]
    fn rejects_malformed_percent_encoding_and_invalid_utf8() {
        assert_eq!(
            local_media_url_to_path("local-media://%E0%A4%A"),
            Err(LocalMediaError::MalformedPercentEncoding)
        );
        assert_eq!(
            local_media_url_to_path("local-media://%2"),
            Err(LocalMediaError::MalformedPercentEncoding)
        );
        assert_eq!(
            local_media_url_to_path("local-media://%ZZ"),
            Err(LocalMediaError::MalformedPercentEncoding)
        );
        assert_eq!(
            local_media_url_to_path("local-media://%FF%FE"),
            Err(LocalMediaError::InvalidUtf8)
        );
    }

    #[test]
    fn rejects_path_traversal() {
        assert_eq!(
            local_media_url_to_path("local-media://%2Fhome%2Fuser%2Fmedia%2F..%2F..%2Fetc%2Fpasswd"),
            Err(LocalMediaError::Traversal)
        );
        assert_eq!(
            local_media_url_to_path("local-media://%2Fhome%2F..%2Fetc%2Fpasswd"),
            Err(LocalMediaError::Traversal)
        );
        assert_eq!(
            local_media_url_to_path("local-media://%2F..%2Fetc%2Fpasswd"),
            Err(LocalMediaError::Traversal)
        );
        assert_eq!(
            local_media_url_to_path("local-media://%2Fhome%2f%2e%2e%2fetc"),
            Err(LocalMediaError::Traversal)
        );
    }

    #[test]
    fn content_types_cover_media_extensions() {
        assert_eq!(super::content_type_for_path(Path::new("/x/a.webm")), "video/webm");
        assert_eq!(super::content_type_for_path(Path::new("/x/a.ogg")), "audio/ogg");
        assert_eq!(super::content_type_for_path(Path::new("/x/a.png")), "image/png");
        assert_eq!(super::content_type_for_path(Path::new("/x/a.bin")), "application/octet-stream");
    }

    #[test]
    fn accepts_the_uri_compatible_localhost_form() {
        assert_eq!(
            local_media_url_to_path("local-media://localhost/tmp/a%20b.png").unwrap(),
            PathBuf::from("/tmp/a b.png")
        );
        assert_eq!(
            local_media_url_to_path("local-media://localhost/home/user/media/note.webm")
                .unwrap(),
            PathBuf::from("/home/user/media/note.webm")
        );
        assert_eq!(
            local_media_url_to_path("local-media://localhost/../etc/passwd"),
            Err(LocalMediaError::Traversal)
        );
        assert_eq!(
            local_media_url_to_path("local-media://localhost"),
            Err(LocalMediaError::NotAbsolute)
        );
    }

    #[test]
    fn rejects_nul_bytes_in_paths() {
        assert_eq!(
            local_media_url_to_path("local-media://%2Fhome%2F%00evil"),
            Err(LocalMediaError::InvalidPath)
        );
    }

    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(prefix: &str) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!("{}{}-{}", prefix, std::process::id(), n));
            std::fs::create_dir_all(&dir).expect("temp dir must be creatable");
            TempDir(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn encode(value: &str) -> String {
        value.bytes().map(|byte| format!("%{:02X}", byte)).collect()
    }

    fn url_for(path: &Path) -> String {
        format!("local-media://{}", encode(path.to_str().unwrap()))
    }

    /// URI válida para `http::Uri`: `local-media://localhost/<path>` (authority
    /// requerida por `http::Uri`). El path crudo se percent-encodea sólo si
    /// hiciera falta; los directorios de prueba son ASCII sin espacios.
    fn request_uri_for(path: &Path) -> String {
        format!("local-media://localhost{}", path.to_str().unwrap())
    }

    fn policy_for(media_root: &Path, temp_root: &Path) -> MediaPolicy {
        MediaPolicy {
            media_root: Some(media_root.to_path_buf()),
            temp_root: temp_root.to_path_buf(),
            max_bytes: MAX_MEDIA_BYTES,
            grants: MediaGrants::default(),
        }
    }

    #[test]
    fn media_policy_allows_only_daemon_media_and_staging_dirs() {
        let policy = MediaPolicy {
            media_root: Some(PathBuf::from("/home/user/.local/share/conduit/media")),
            temp_root: PathBuf::from("/tmp"),
            max_bytes: MAX_MEDIA_BYTES,
            grants: MediaGrants::default(),
        };
        assert!(path_within_media_policy(
            Path::new("/home/user/.local/share/conduit/media/a/b.webm"),
            &policy
        ));
        assert!(path_within_media_policy(
            Path::new("/tmp/conduit-paste-abc123/photo.png"),
            &policy
        ));
        assert!(path_within_media_policy(
            Path::new("/tmp/conduit-voice-xyz/voice.ogg"),
            &policy
        ));

        assert!(!path_within_media_policy(
            Path::new("/home/user/.local/share/conduit/media"),
            &policy
        ));
        assert!(!path_within_media_policy(
            Path::new("/home/user/.local/share/conduit/media-evil/a.webm"),
            &policy
        ));
        assert!(!path_within_media_policy(
            Path::new("/home/user/Documents/secret.pdf"),
            &policy
        ));
        assert!(!path_within_media_policy(Path::new("/tmp/other/file.png"), &policy));
        assert!(!path_within_media_policy(Path::new("/tmp/conduit-paste-"), &policy));
        assert!(!path_within_media_policy(Path::new("/etc/passwd"), &policy));
    }

    #[test]
    fn media_policy_without_media_root_still_allows_staging() {
        let policy = MediaPolicy {
            media_root: None,
            temp_root: PathBuf::from("/tmp"),
            max_bytes: MAX_MEDIA_BYTES,
            grants: MediaGrants::default(),
        };
        assert!(!path_within_media_policy(
            Path::new("/home/user/.local/share/conduit/media/a.webm"),
            &policy
        ));
        assert!(path_within_media_policy(
            Path::new("/tmp/conduit-voice-1/a.ogg"),
            &policy
        ));
    }

    #[test]
    fn handle_request_serves_allowlisted_file_with_content_type_and_length() {
        let dir = TempDir::new("conduit-paste-");
        let file = dir.path().join("note.webm");
        let body = b"opaque-audio-bytes".to_vec();
        std::fs::write(&file, &body).unwrap();

        let request = Request::builder()
            .uri(request_uri_for(&file))
            .body(Vec::new())
            .unwrap();
        let response = handle_request(&request);

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("video/webm")
        );
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_LENGTH)
                .and_then(|value| value.to_str().ok()),
            Some(body.len().to_string().as_str())
        );
        assert_eq!(response.body(), &body);
    }

    #[test]
    fn handle_request_returns_404_for_missing_and_rejected_paths() {
        let dir = TempDir::new("conduit-paste-");
        let missing = dir.path().join("missing.webm");
        let missing_request = Request::builder()
            .uri(request_uri_for(&missing))
            .body(Vec::new())
            .unwrap();
        assert_eq!(handle_request(&missing_request).status(), StatusCode::NOT_FOUND);

        let outside = TempDir::new("conduit-outside-");
        let outside_file = outside.path().join("secret.png");
        std::fs::write(&outside_file, b"secret").unwrap();
        let outside_request = Request::builder()
            .uri(request_uri_for(&outside_file))
            .body(Vec::new())
            .unwrap();
        let outside_response = handle_request(&outside_request);
        assert_eq!(outside_response.status(), StatusCode::NOT_FOUND);
        assert_eq!(outside_response.body(), b"FILE_NOT_FOUND");

        let uris = [
            "http://example.com/a.png".to_string(),
            request_uri_for(Path::new("/etc/passwd")),
            "local-media://localhost/../etc/passwd".to_string(),
            "local-media://relative.png".to_string(),
            "local-media://localhost/etc/passwd%00evil".to_string(),
        ];
        for uri in uris {
            let request = Request::builder()
                .uri(uri.clone())
                .body(Vec::new())
                .unwrap_or_else(|err| panic!("uri={} debe parsear: {}", uri, err));
            assert_eq!(
                handle_request(&request).status(),
                StatusCode::NOT_FOUND,
                "uri={}",
                uri
            );
        }
        assert_eq!(
            local_media_response("local-media://%ZZ").status(),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn local_media_response_enforces_regular_file_and_size_cap() {
        let media = TempDir::new("media-root-");
        let temp = TempDir::new("conduit-tmp-");
        let policy = policy_for(media.path(), temp.path());

        std::fs::create_dir_all(media.path().join("nested")).unwrap();
        let dir_url = url_for(&media.path().join("nested"));
        assert_eq!(
            local_media_response_with(&dir_url, &policy).status(),
            StatusCode::NOT_FOUND
        );

        let tiny = media.path().join("tiny.png");
        std::fs::write(&tiny, b"12345678").unwrap();
        let tiny_url = url_for(&tiny);
        let mut capped = policy.clone();
        capped.max_bytes = 8;
        let ok = local_media_response_with(&tiny_url, &capped);
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(ok.body(), b"12345678");

        let big = media.path().join("big.png");
        std::fs::write(&big, b"123456789").unwrap();
        let big_url = url_for(&big);
        assert_eq!(
            local_media_response_with(&big_url, &capped).status(),
            StatusCode::NOT_FOUND
        );
    }

    #[cfg(unix)]
    #[test]
    fn local_media_response_rejects_symlinked_files() {
        let media = TempDir::new("media-root-");
        let temp = TempDir::new("conduit-tmp-");
        let outside = TempDir::new("outside-");
        let victim = outside.path().join("victim.png");
        std::fs::write(&victim, b"secret").unwrap();

        let policy = policy_for(media.path(), temp.path());

        let escape = media.path().join("escape.png");
        std::os::unix::fs::symlink(&victim, &escape).unwrap();
        assert_eq!(
            local_media_response_with(&url_for(&escape), &policy).status(),
            StatusCode::NOT_FOUND
        );

        let inner = media.path().join("inner.png");
        std::fs::write(&inner, b"ok").unwrap();
        let link = media.path().join("link.png");
        std::os::unix::fs::symlink(&inner, &link).unwrap();
        assert_eq!(
            local_media_response_with(&url_for(&link), &policy).status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            local_media_response_with(&url_for(&inner), &policy).status(),
            StatusCode::OK
        );
    }

    #[cfg(unix)]
    #[test]
    fn local_media_response_rejects_symlinked_directory_escape() {
        let media = TempDir::new("media-root-");
        let temp = TempDir::new("conduit-tmp-");
        let outside = TempDir::new("outside-");
        let victim = outside.path().join("victim.png");
        std::fs::write(&victim, b"secret").unwrap();

        let linked = media.path().join("linked");
        std::os::unix::fs::symlink(outside.path(), &linked).unwrap();
        let policy = policy_for(media.path(), temp.path());
        assert_eq!(
            local_media_response_with(&url_for(&linked.join("victim.png")), &policy).status(),
            StatusCode::NOT_FOUND
        );
    }

    // --- T4: forma localhost, mayúsculas y grants de pickFiles ---

    #[test]
    fn localhost_url_parses_as_http_uri_and_preserves_uppercase_path_case() {
        let url = "local-media://localhost/Home/User/Photos/Photo.PNG";
        let request = Request::builder()
            .uri(url)
            .body(Vec::<u8>::new())
            .unwrap_or_else(|err| panic!("uri={} debe parsear: {}", url, err));
        // http::Uri normaliza el host a minúsculas pero el path conserva su case.
        assert_eq!(request.uri().to_string(), url);
        assert_eq!(
            request.uri().host(),
            Some("localhost"),
            "el host reescrito es localhost en minúsculas"
        );
        assert_eq!(
            local_media_url_to_path(&request.uri().to_string()).unwrap(),
            PathBuf::from("/Home/User/Photos/Photo.PNG")
        );

        let encoded = "local-media://localhost/Home/User/A%20B%28c%29.PNG";
        assert_eq!(
            local_media_url_to_path(encoded).unwrap(),
            PathBuf::from("/Home/User/A B(c).PNG")
        );
    }

    #[test]
    fn renderer_percent_encoded_form_is_not_an_http_uri() {
        // Por esto el shim reescribe la URL antes de que la webview la pida.
        let renderer_url = "local-media://%2FHome%2FUser%2FPhoto.PNG";
        let built = Request::builder()
            .uri(renderer_url)
            .body(Vec::<u8>::new());
        assert!(
            built.is_err(),
            "la forma del renderer no debe llegar al handler: {:?}",
            built.map(|request| request.uri().to_string())
        );
        // El mapeo puro sí la entiende (compatibilidad con el handler Electron).
        assert_eq!(
            local_media_url_to_path(renderer_url).unwrap(),
            PathBuf::from("/Home/User/Photo.PNG")
        );
    }

    #[test]
    fn granted_picked_path_is_served_and_its_siblings_stay_404() {
        let temp = TempDir::new("conduit-tmp-");
        let picked_dir = TempDir::new("conduit-picked-");
        let picked = picked_dir.path().join("Photo.PNG");
        let sibling = picked_dir.path().join("Sibling.PNG");
        std::fs::write(&picked, b"picked-bytes").unwrap();
        std::fs::write(&sibling, b"sibling-bytes").unwrap();

        let state = MediaGrantState::default();
        let base_policy = MediaPolicy {
            media_root: None,
            temp_root: temp.path().to_path_buf(),
            max_bytes: MAX_MEDIA_BYTES,
            grants: state.snapshot(),
        };
        let picked_url = format!("local-media://localhost{}", picked.to_str().unwrap());
        let sibling_url = format!("local-media://localhost{}", sibling.to_str().unwrap());

        assert_eq!(
            local_media_response_with(&picked_url, &base_policy).status(),
            StatusCode::NOT_FOUND,
            "sin grant, un path elegido por el usuario no se sirve"
        );

        let canonical = state.grant(&picked).expect("grant de archivo regular");
        assert_eq!(canonical, std::fs::canonicalize(&picked).unwrap());

        let granted_policy = MediaPolicy {
            grants: state.snapshot(),
            ..base_policy
        };
        let response = local_media_response_with(&picked_url, &granted_policy);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body(), b"picked-bytes");
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("image/png")
        );
        assert_eq!(
            local_media_response_with(&sibling_url, &granted_policy).status(),
            StatusCode::NOT_FOUND,
            "el grant es por archivo, no por directorio"
        );
    }

    #[test]
    fn grant_state_rejects_missing_paths_directories_and_symlinks() {
        let dir = TempDir::new("conduit-picked-");
        let state = MediaGrantState::default();
        assert_eq!(
            state.grant(&dir.path().join("missing.png")),
            Err(LocalMediaError::NotFound)
        );
        assert_eq!(state.grant(dir.path()), Err(LocalMediaError::NotRegularFile));

        #[cfg(unix)]
        {
            let target = dir.path().join("target.png");
            std::fs::write(&target, b"x").unwrap();
            let link = dir.path().join("link.png");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert_eq!(state.grant(&link), Err(LocalMediaError::NotAllowed));
        }
        assert!(state.snapshot().is_empty());
    }
}
