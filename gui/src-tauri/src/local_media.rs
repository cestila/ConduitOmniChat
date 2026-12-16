//! Protocolo `local-media://` (T2b).
//!
//! Replica el registro de Electron (`gui/main.js:856-865`): el renderer arma
//! `local-media://${encodeURIComponent(absPath)}` y el handler decodifica el
//! path. En Tauri se registra como URI scheme protocol nativo; la conversión
//! URL→path vive en una función pura testeable.

use std::path::{Path, PathBuf};

use tauri::http::{header, Request, Response, StatusCode};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalMediaError {
    UnsupportedScheme,
    MalformedPercentEncoding,
    InvalidUtf8,
    NotAbsolute,
    Traversal,
    InvalidPath,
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
pub fn local_media_url_to_path(url: &str) -> Result<PathBuf, LocalMediaError> {
    let trimmed = url.trim();
    let scheme_end = trimmed.find("://").ok_or(LocalMediaError::UnsupportedScheme)?;
    let scheme = &trimmed[..scheme_end];
    if !scheme.eq_ignore_ascii_case("local-media") {
        return Err(LocalMediaError::UnsupportedScheme);
    }

    let rest = &trimmed[scheme_end + 3..];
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

fn not_found() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(b"FILE_NOT_FOUND".to_vec())
        .expect("static 404 response must build")
}

/// Responde un request del protocolo `local-media://`: mismo decode/rechazo que
/// el handler de Electron (`FILE_NOT_FOUND` si el path es inválido o no existe).
pub fn handle_request(request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    local_media_response(&request.uri().to_string())
}

pub fn local_media_response(url: &str) -> Response<Vec<u8>> {
    let path = match local_media_url_to_path(url) {
        Ok(path) => path,
        Err(_) => return not_found(),
    };
    match std::fs::read(&path) {
        Ok(data) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, content_type_for_path(&path))
            .header(header::CONTENT_LENGTH, data.len().to_string())
            .body(data)
            .unwrap_or_else(|_| not_found()),
        Err(_) => not_found(),
    }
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
    fn rejects_nul_bytes_in_paths() {
        assert_eq!(
            local_media_url_to_path("local-media://%2Fhome%2F%00evil"),
            Err(LocalMediaError::InvalidPath)
        );
    }
}
