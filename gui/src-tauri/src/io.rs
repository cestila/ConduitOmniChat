//! Canales de I/O del shell (T4): `conduit:pickFiles` y
//! `conduit:saveTempAttachment`.
//!
//! - `pickFiles` abre el diálogo nativo (`tauri-plugin-dialog`) con el mismo
//!   título que `gui/main.js:638` y devuelve `[{ path, name, size }]`. Los paths
//!   elegidos por el usuario se registran como grants en
//!   `local_media::MediaGrantState` para que `local-media://` los sirva (antes
//!   respondían 404 por quedar fuera de la allowlist).
//! - `saveTempAttachment` escribe el buffer en un directorio de staging
//!   `conduit-paste-*` (ya permitido por `local_media`) y devuelve el path o
//!   `""` en error, como `gui/main.js:660-673`. El buffer viaja desde la webview
//!   como `{ "__conduit_binary__": "<base64>" }` (el IPC JSON de Tauri no
//!   transporta binarios).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use base64::Engine;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

use crate::local_media;

/// Clave del envoltorio con el que el shim manda binarios por el IPC JSON.
pub const BINARY_ENVELOPE_KEY: &str = "__conduit_binary__";
/// Prefijo del directorio de staging de adjuntos pegados (`gui/main.js:663`).
pub const PASTE_STAGING_PREFIX: &str = "conduit-paste-";
/// Prefijo del directorio de staging de notas de voz (`gui/main.js:677`).
pub const VOICE_STAGING_PREFIX: &str = "conduit-voice-";
/// MIME de la nota cruda cuando el llamador no manda uno (`gui/main.js:713`).
pub const RAW_VOICE_MIME: &str = "audio/webm";
/// MIME del Ogg Opus convertido (`gui/main.js:694`).
pub const OGG_VOICE_MIME: &str = "audio/ogg; codecs=opus";
/// Título del diálogo de adjuntos (`gui/main.js:638`).
pub const PICK_DIALOG_TITLE: &str = "Attach files";
/// Nombre por defecto cuando el llamador no manda uno (`gui/main.js:665`).
pub const DEFAULT_PASTED_NAME: &str = "pasted-file";

/// Decodifica `{ "__conduit_binary__": "<base64>" }` al buffer original.
pub fn decode_binary_value(value: &Value) -> Option<Vec<u8>> {
    let encoded = value.as_object()?.get(BINARY_ENVELOPE_KEY)?.as_str()?;
    base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()
}

/// `path.basename(String(name || 'pasted-file'))` con separadores POSIX y
/// Windows. A diferencia de Electron, `..` y `.` caen al nombre por defecto
/// para que el staging nunca escriba fuera de su directorio.
pub fn safe_file_name(name: &str, fallback: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return fallback.to_string();
    }
    let base = trimmed
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or("")
        .trim();
    if base.is_empty() || base == "." || base == ".." {
        return fallback.to_string();
    }
    base.to_string()
}

/// Payload de `conduit:pickFiles` (`gui/main.js:642-651`): un objeto por path
/// con `{ path, name, size }`; si `statSync` fallaría, `size` es 0.
pub fn picked_files_payload(paths: &[PathBuf]) -> Vec<Value> {
    paths
        .iter()
        .map(|path| {
            let size = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
            let name = path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default();
            json!({
                "path": path.to_string_lossy(),
                "name": name,
                "size": size,
            })
        })
        .collect()
}

/// Crea `temp_root/<prefix><pid>-<nanos>-<n>` con `create_dir` exclusivo
/// (equivalente a `fs.mkdtempSync`).
pub fn create_staging_dir(temp_root: &Path, prefix: &str) -> std::io::Result<PathBuf> {
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    for _ in 0..64 {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or(0);
        let dir = temp_root.join(format!("{}{}-{}-{}", prefix, std::process::id(), nanos, n));
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "could not create a staging directory",
    ))
}

/// Escribe `bytes` en un staging `conduit-paste-*` y devuelve el path escrito.
pub fn stage_temp_attachment(
    temp_root: &Path,
    name: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    let dir = create_staging_dir(temp_root, PASTE_STAGING_PREFIX).map_err(|err| err.to_string())?;
    let safe_name = safe_file_name(name, DEFAULT_PASTED_NAME);
    let path = dir.join(safe_name);
    std::fs::write(&path, bytes).map_err(|err| err.to_string())?;
    Ok(path)
}

/// Respuesta de `conduit:saveTempAttachment`: el path escrito, o `""` en error
/// (`gui/main.js:662-672`).
pub fn save_temp_attachment_response(args: &Value, temp_root: &Path) -> String {
    let bytes = match args.get(0).and_then(decode_binary_value) {
        Some(bytes) => bytes,
        None => return String::new(),
    };
    let name = args
        .get(1)
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_PASTED_NAME);
    match stage_temp_attachment(temp_root, name, &bytes) {
        Ok(path) => path.to_string_lossy().to_string(),
        Err(_) => String::new(),
    }
}

/// `conduit:pickFiles`: diálogo nativo multiselección; cancelar o fallar
/// devuelve `[]`. Cada path elegido queda autorizado para `local-media://`.
pub fn handle_pick_files(app: &AppHandle) -> Result<Value, String> {
    let picked = app
        .dialog()
        .file()
        .set_title(PICK_DIALOG_TITLE)
        .blocking_pick_files();
    let paths: Vec<PathBuf> = match picked {
        Some(files) => files
            .into_iter()
            .filter_map(|file| file.into_path().ok())
            .collect(),
        None => Vec::new(),
    };
    if let Some(state) = app.try_state::<local_media::MediaGrantState>() {
        for path in &paths {
            let _ = state.grant(path);
        }
    }
    Ok(Value::Array(picked_files_payload(&paths)))
}

/// `conduit:saveTempAttachment`.
pub fn handle_save_temp_attachment(args: &Value) -> Result<Value, String> {
    Ok(Value::String(save_temp_attachment_response(
        args,
        &std::env::temp_dir(),
    )))
}

/// Priority list of image MIME types accepted from native clipboard fallback.
const CLIPBOARD_IMAGE_MIMES: [(&str, &str); 5] = [
    ("image/png", ".png"),
    ("image/jpeg", ".jpg"),
    ("image/webp", ".webp"),
    ("image/gif", ".gif"),
    ("image/bmp", ".bmp"),
];

fn percent_decode_path(encoded: &str) -> Option<String> {
    let bytes = encoded.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Parses a `text/uri-list` payload into local filesystem paths (`file://` only).
pub fn parse_clipboard_uri_list(raw: &str) -> Vec<PathBuf> {
    raw.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| {
            let rest = line.strip_prefix("file://")?;
            let path_part = match rest.strip_prefix("localhost/") {
                Some(tail) => format!("/{}", tail),
                None if rest.starts_with('/') => rest.to_string(),
                None => return None,
            };
            let decoded = percent_decode_path(&path_part)?;
            if decoded.contains('\0') {
                return None;
            }
            let path = PathBuf::from(decoded);
            if path.is_absolute() {
                Some(path)
            } else {
                None
            }
        })
        .collect()
}

/// Selects the highest-priority supported media MIME advertised by the clipboard.
pub fn preferred_clipboard_media_mime(types: &[&str]) -> Option<(&'static str, &'static str)> {
    if types
        .iter()
        .any(|t| t.trim().eq_ignore_ascii_case("text/uri-list"))
    {
        return Some(("text/uri-list", ""));
    }
    for (mime, ext) in CLIPBOARD_IMAGE_MIMES {
        if types.iter().any(|t| t.trim().eq_ignore_ascii_case(mime)) {
            return Some((mime, ext));
        }
    }
    None
}

/// Stages raw clipboard image bytes into `conduit-paste-*` and returns an attachment descriptor.
pub fn stage_clipboard_image(
    temp_root: &Path,
    mime: &str,
    ext: &str,
    bytes: &[u8],
) -> Result<Value, String> {
    if bytes.is_empty() {
        return Err("empty clipboard image".to_string());
    }
    let name = format!("pasted-{}{}", now_millis(), ext);
    let path = stage_temp_attachment(temp_root, &name, bytes)?;
    Ok(json!({
        "path": path.to_string_lossy(),
        "name": name,
        "size": bytes.len(),
        "mime": mime,
    }))
}

#[cfg(target_os = "linux")]
fn run_clipboard_cmd(program: &str, args: &[&str]) -> Option<Vec<u8>> {
    let output = std::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    if output.status.success() {
        Some(output.stdout)
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
fn read_linux_clipboard_raw() -> Option<(&'static str, &'static str, Vec<u8>)> {
    let has_wayland = std::env::var_os("WAYLAND_DISPLAY")
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    let has_x11 = std::env::var_os("DISPLAY")
        .map(|v| !v.is_empty())
        .unwrap_or(false);

    if has_wayland {
        if let Some(list_bytes) = run_clipboard_cmd("wl-paste", &["--list-types"]) {
            let list_text = String::from_utf8_lossy(&list_bytes);
            let types: Vec<&str> = list_text.lines().collect();
            if let Some((mime, ext)) = preferred_clipboard_media_mime(&types) {
                if let Some(data) =
                    run_clipboard_cmd("wl-paste", &["--no-newline", "--type", mime])
                {
                    if !data.is_empty() {
                        return Some((mime, ext, data));
                    }
                }
            }
        }
    }

    if has_x11 {
        if let Some(list_bytes) =
            run_clipboard_cmd("xclip", &["-selection", "clipboard", "-t", "TARGETS", "-o"])
        {
            let list_text = String::from_utf8_lossy(&list_bytes);
            let types: Vec<&str> = list_text.lines().collect();
            if let Some((mime, ext)) = preferred_clipboard_media_mime(&types) {
                if let Some(data) =
                    run_clipboard_cmd("xclip", &["-selection", "clipboard", "-t", mime, "-o"])
                {
                    if !data.is_empty() {
                        return Some((mime, ext, data));
                    }
                }
            }
        }
    }

    None
}

/// `conduit:readClipboardMedia`: native clipboard fallback for WebKitGTK
/// versions that strip images/files from DOM paste events.
#[cfg(target_os = "linux")]
pub fn handle_read_clipboard_media(app: &AppHandle) -> Result<Value, String> {
    let Some((mime, ext, bytes)) = read_linux_clipboard_raw() else {
        return Ok(Value::Array(Vec::new()));
    };
    if mime == "text/uri-list" {
        let text = String::from_utf8_lossy(&bytes);
        let paths: Vec<PathBuf> = parse_clipboard_uri_list(&text)
            .into_iter()
            .filter(|path| {
                std::fs::symlink_metadata(path)
                    .map(|meta| meta.is_file())
                    .unwrap_or(false)
            })
            .collect();
        if let Some(state) = app.try_state::<local_media::MediaGrantState>() {
            for path in &paths {
                let _ = state.grant(path);
            }
        }
        return Ok(Value::Array(picked_files_payload(&paths)));
    }
    match stage_clipboard_image(&std::env::temp_dir(), mime, ext, &bytes) {
        Ok(item) => Ok(Value::Array(vec![item])),
        Err(_) => Ok(Value::Array(Vec::new())),
    }
}

#[cfg(not(target_os = "linux"))]
pub fn handle_read_clipboard_media(_app: &AppHandle) -> Result<Value, String> {
    Ok(Value::Array(Vec::new()))
}

/// `Date.now()` en milisegundos.
pub fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0)
}

/// Paths crudo y convertido de una nota de voz (`gui/main.js:679-682`).
pub fn voice_note_paths(dir: &Path, timestamp_ms: u128) -> (PathBuf, PathBuf) {
    (
        dir.join(format!("voice-raw-{}.webm", timestamp_ms)),
        dir.join(format!("voice-note-{}.ogg", timestamp_ms)),
    )
}

fn positive_file_size(path: &Path) -> Option<u64> {
    std::fs::metadata(path)
        .ok()
        .map(|meta| meta.len())
        .filter(|len| *len > 0)
}

fn any_file_size(path: &Path) -> Option<u64> {
    std::fs::metadata(path).ok().map(|meta| meta.len())
}

/// `conduit:saveVoiceNote` (`gui/main.js:674-716`): escribe el buffer en el
/// staging `conduit-voice-*`, intenta convertirlo a Ogg Opus con `convert` y
/// devuelve el payload `{ path, name, mimeType, size }` del Ogg si la conversión
/// dejó un archivo no vacío (borrando el crudo) o del crudo como fallback. `None`
/// si no se pudo escribir el crudo.
pub fn produce_voice_note(
    dir: &Path,
    timestamp_ms: u128,
    bytes: &[u8],
    mime: &str,
    convert: &dyn Fn(&Path, &Path) -> bool,
) -> Option<Value> {
    let (raw_path, ogg_path) = voice_note_paths(dir, timestamp_ms);
    std::fs::write(&raw_path, bytes).ok()?;
    let ogg_size = if convert(&raw_path, &ogg_path) {
        positive_file_size(&ogg_path)
    } else {
        None
    };
    if let Some(size) = ogg_size {
        let _ = std::fs::remove_file(&raw_path);
        return Some(json!({
            "path": ogg_path.to_string_lossy(),
            "name": format!("voice-note-{}.ogg", timestamp_ms),
            "mimeType": OGG_VOICE_MIME,
            "size": size,
        }));
    }
    let size = any_file_size(&raw_path)?;
    let resolved_mime = if mime.is_empty() { RAW_VOICE_MIME } else { mime };
    Some(json!({
        "path": raw_path.to_string_lossy(),
        "name": format!("voice-note-{}.webm", timestamp_ms),
        "mimeType": resolved_mime,
        "size": size,
    }))
}

fn ffmpeg_attempt(arguments: &[&std::ffi::OsStr]) -> bool {
    std::process::Command::new("ffmpeg")
        .args(arguments)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

/// Conversión real con `ffmpeg`: primero `-vn -c:a copy` y si falla
/// `-vn -c:a libopus -b:a 64k` (`gui/main.js:683-700`).
pub fn ffmpeg_convert(raw: &Path, ogg: &Path) -> bool {
    let copy_args = [
        std::ffi::OsStr::new("-y"),
        std::ffi::OsStr::new("-i"),
        raw.as_os_str(),
        std::ffi::OsStr::new("-vn"),
        std::ffi::OsStr::new("-c:a"),
        std::ffi::OsStr::new("copy"),
        ogg.as_os_str(),
    ];
    if ffmpeg_attempt(&copy_args) && positive_file_size(ogg).is_some() {
        return true;
    }
    let libopus_args = [
        std::ffi::OsStr::new("-y"),
        std::ffi::OsStr::new("-i"),
        raw.as_os_str(),
        std::ffi::OsStr::new("-vn"),
        std::ffi::OsStr::new("-c:a"),
        std::ffi::OsStr::new("libopus"),
        std::ffi::OsStr::new("-b:a"),
        std::ffi::OsStr::new("64k"),
        ogg.as_os_str(),
    ];
    ffmpeg_attempt(&libopus_args) && positive_file_size(ogg).is_some()
}

/// `conduit:saveVoiceNote` sin tocar el filesystem real de staging: devuelve el
/// payload o `null` en error (`gui/main.js:714-716`). `convert` permite testear
/// sin invocar `ffmpeg` real; el canal usa `ffmpeg_convert`.
pub fn save_voice_note_response_with(
    args: &Value,
    temp_root: &Path,
    convert: &dyn Fn(&Path, &Path) -> bool,
) -> Value {
    let bytes = match args.get(0).and_then(decode_binary_value) {
        Some(bytes) => bytes,
        None => return Value::Null,
    };
    let mime = args.get(1).and_then(Value::as_str).unwrap_or("");
    let dir = match create_staging_dir(temp_root, VOICE_STAGING_PREFIX) {
        Ok(dir) => dir,
        Err(_) => return Value::Null,
    };
    match produce_voice_note(&dir, now_millis(), &bytes, mime, convert) {
        Some(payload) => payload,
        None => Value::Null,
    }
}

/// `conduit:saveVoiceNote` sin converter inyectable (usa `ffmpeg_convert`).
pub fn save_voice_note_response(args: &Value, temp_root: &Path) -> Value {
    save_voice_note_response_with(args, temp_root, &ffmpeg_convert)
}

/// `conduit:saveVoiceNote`.
pub fn handle_save_voice_note(args: &Value) -> Result<Value, String> {
    Ok(save_voice_note_response(args, &std::env::temp_dir()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;
    use tauri::http::StatusCode;

    fn envelope(bytes: &[u8]) -> Value {
        json!({ BINARY_ENVELOPE_KEY: base64::engine::general_purpose::STANDARD.encode(bytes) })
    }

    #[test]
    fn decode_binary_value_decodes_the_shim_envelope() {
        assert_eq!(
            decode_binary_value(&envelope(b"opaque-bytes")).as_deref(),
            Some(&b"opaque-bytes"[..])
        );
        assert_eq!(decode_binary_value(&envelope(b"")), Some(Vec::new()));
        assert_eq!(decode_binary_value(&json!("plain string")), None);
        assert_eq!(decode_binary_value(&json!(null)), None);
        assert_eq!(
            decode_binary_value(&json!({ BINARY_ENVELOPE_KEY: "no-es-base64!!" })),
            None
        );
    }

    #[test]
    fn safe_file_name_matches_basename_and_rejects_traversal_names() {
        assert_eq!(safe_file_name("evil.png", DEFAULT_PASTED_NAME), "evil.png");
        assert_eq!(safe_file_name("../evil.png", DEFAULT_PASTED_NAME), "evil.png");
        assert_eq!(
            safe_file_name("C:\\Users\\tester\\foto.PNG", DEFAULT_PASTED_NAME),
            "foto.PNG"
        );
        assert_eq!(safe_file_name("", DEFAULT_PASTED_NAME), DEFAULT_PASTED_NAME);
        assert_eq!(safe_file_name("..", DEFAULT_PASTED_NAME), DEFAULT_PASTED_NAME);
        assert_eq!(safe_file_name("a/b/", DEFAULT_PASTED_NAME), DEFAULT_PASTED_NAME);
    }

    #[test]
    fn picked_files_payload_matches_the_electron_shape() {
        let dir = TempDir::new("conduit-pick-test-");
        let photo = dir.path().join("Photo.PNG");
        std::fs::write(&photo, b"12345").unwrap();
        let empty = dir.path().join("vacio.pdf");
        std::fs::write(&empty, b"").unwrap();
        let missing = dir.path().join("missing.bin");

        let payload = picked_files_payload(&[photo.clone(), empty.clone(), missing.clone()]);
        assert_eq!(
            payload[0],
            json!({
                "path": photo.to_string_lossy(),
                "name": "Photo.PNG",
                "size": 5,
            })
        );
        assert_eq!(payload[1]["name"], json!("vacio.pdf"));
        assert_eq!(payload[1]["size"], json!(0));
        assert_eq!(payload[2]["name"], json!("missing.bin"));
        assert_eq!(payload[2]["size"], json!(0));
    }

    #[test]
    fn staged_temp_attachments_land_in_an_allowlisted_paste_directory() {
        let temp = TempDir::new("conduit-tmp-root-");
        let path = stage_temp_attachment(temp.path(), "Foto 1.PNG", b"png-bytes").unwrap();

        let dir_name = path
            .parent()
            .and_then(|parent| parent.file_name())
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default();
        assert!(
            dir_name.starts_with(PASTE_STAGING_PREFIX),
            "dir={}",
            dir_name
        );
        assert_eq!(path.file_name().unwrap(), "Foto 1.PNG");
        assert_eq!(std::fs::read(&path).unwrap(), b"png-bytes");

        let policy = local_media::MediaPolicy {
            media_root: None,
            temp_root: temp.path().to_path_buf(),
            max_bytes: local_media::MAX_MEDIA_BYTES,
            grants: local_media::MediaGrants::default(),
        };
        let url = format!("local-media://localhost{}", path.to_str().unwrap());
        let response = local_media::local_media_response_with(&url, &policy);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body(), b"png-bytes");

        let second = stage_temp_attachment(temp.path(), "Foto 1.PNG", b"png-bytes").unwrap();
        assert_ne!(second.parent(), path.parent());
    }

    #[test]
    fn save_temp_attachment_response_returns_the_path_or_an_empty_string() {
        let temp = TempDir::new("conduit-tmp-root-");
        let args = json!([envelope(b"clipboard-bytes"), "../note.txt"]);
        let path = save_temp_attachment_response(&args, temp.path());
        assert!(!path.is_empty(), "path={}", path);
        assert_eq!(std::fs::read(&path).unwrap(), b"clipboard-bytes");
        assert_eq!(Path::new(&path).file_name().unwrap(), "note.txt");

        let missing_buffer = json!([null, "note.txt"]);
        assert_eq!(save_temp_attachment_response(&missing_buffer, temp.path()), "");
    }

    #[test]
    fn voice_note_paths_follow_the_main_js_naming() {
        let dir = Path::new("/tmp/conduit-voice-x");
        let (raw, ogg) = voice_note_paths(dir, 1_700_000_000_000);
        assert_eq!(raw, dir.join("voice-raw-1700000000000.webm"));
        assert_eq!(ogg, dir.join("voice-note-1700000000000.ogg"));
    }

    #[test]
    fn produce_voice_note_returns_the_ogg_payload_and_removes_the_raw_file() {
        let temp = TempDir::new("conduit-voice-test-");
        let dir = create_staging_dir(temp.path(), VOICE_STAGING_PREFIX).unwrap();
        let convert = |_raw: &Path, ogg: &Path| {
            std::fs::write(ogg, b"ogg-opus-bytes").unwrap();
            true
        };
        let payload = produce_voice_note(&dir, 1_700_000_000_000, b"raw-bytes", "audio/webm", &convert)
            .expect("payload");
        let ogg_path = dir.join("voice-note-1700000000000.ogg");
        assert_eq!(
            payload,
            json!({
                "path": ogg_path.to_string_lossy(),
                "name": "voice-note-1700000000000.ogg",
                "mimeType": "audio/ogg; codecs=opus",
                "size": 14,
            })
        );
        assert!(ogg_path.exists());
        assert!(!dir.join("voice-raw-1700000000000.webm").exists(), "el crudo se borra");
    }

    #[test]
    fn produce_voice_note_falls_back_to_the_raw_webm_when_conversion_fails() {
        let temp = TempDir::new("conduit-voice-test-");
        let dir = create_staging_dir(temp.path(), VOICE_STAGING_PREFIX).unwrap();
        let payload = produce_voice_note(
            &dir,
            1_700_000_000_001,
            b"raw-bytes",
            "audio/ogg; codecs=opus",
            &|_raw, _ogg| false,
        )
        .expect("payload");
        let raw_path = dir.join("voice-raw-1700000000001.webm");
        assert_eq!(
            payload,
            json!({
                "path": raw_path.to_string_lossy(),
                "name": "voice-note-1700000000001.webm",
                "mimeType": "audio/ogg; codecs=opus",
                "size": 9,
            })
        );
        assert_eq!(std::fs::read(&raw_path).unwrap(), b"raw-bytes");

        // Sin mime del llamador cae a audio/webm.
        let payload = produce_voice_note(
            &dir,
            1_700_000_000_002,
            b"raw",
            "",
            &|_raw, _ogg| false,
        )
        .expect("payload");
        assert_eq!(payload["mimeType"], json!(RAW_VOICE_MIME));
    }

    #[test]
    fn produce_voice_note_treats_an_empty_ogg_as_a_failed_conversion() {
        let temp = TempDir::new("conduit-voice-test-");
        let dir = create_staging_dir(temp.path(), VOICE_STAGING_PREFIX).unwrap();
        let payload = produce_voice_note(
            &dir,
            1_700_000_000_003,
            b"raw-bytes",
            "",
            &|_raw, ogg| {
                std::fs::write(ogg, b"").unwrap();
                true
            },
        )
        .expect("payload");
        assert_eq!(payload["name"], json!("voice-note-1700000000003.webm"));
        assert_eq!(payload["mimeType"], json!(RAW_VOICE_MIME));
    }

    #[test]
    fn save_voice_note_response_decodes_the_envelope_and_stages_in_conduit_voice() {
        let temp = TempDir::new("conduit-voice-tmp-");
        let args = json!([envelope(b"voice-bytes"), "audio/webm;codecs=opus"]);
        // Convertidor falso (sin `ffmpeg` real): escribe un Ogg no vacío.
        let payload = save_voice_note_response_with(&args, temp.path(), &|_raw, ogg| {
            std::fs::write(ogg, b"fake-ogg-opus").unwrap();
            true
        });
        assert!(payload.is_object(), "payload={}", payload);
        let path = PathBuf::from(payload["path"].as_str().expect("path"));
        assert!(path.exists(), "path={}", path.display());
        assert_eq!(payload["name"].as_str().unwrap().ends_with(".ogg"), true);
        assert_eq!(payload["mimeType"], json!(OGG_VOICE_MIME));

        let dir_name = path
            .parent()
            .and_then(|parent| parent.file_name())
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default();
        assert!(
            dir_name.starts_with(VOICE_STAGING_PREFIX),
            "dir={}",
            dir_name
        );
        assert_eq!(payload["size"], json!(std::fs::metadata(&path).unwrap().len()));

        let policy = local_media::MediaPolicy {
            media_root: None,
            temp_root: temp.path().to_path_buf(),
            max_bytes: local_media::MAX_MEDIA_BYTES,
            grants: local_media::MediaGrants::default(),
        };
        let url = format!("local-media://localhost{}", path.to_str().unwrap());
        let response = local_media::local_media_response_with(&url, &policy);
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[test]
    fn save_voice_note_response_returns_null_without_a_binary_buffer() {
        let temp = TempDir::new("conduit-voice-tmp-");
        let convert = |_raw: &Path, _ogg: &Path| false;
        assert_eq!(
            save_voice_note_response_with(&json!([null, "audio/webm"]), temp.path(), &convert),
            Value::Null
        );
        assert_eq!(
            save_voice_note_response_with(&json!([]), temp.path(), &convert),
            Value::Null
        );
        assert_eq!(
            save_voice_note_response_with(
                &json!(["no-es-una-voz", "audio/webm"]),
                temp.path(),
                &convert
            ),
            Value::Null
        );
    }

    #[test]
    fn parse_clipboard_uri_list_decodes_file_uris_and_skips_comments_and_remote_schemes() {
        let raw = "\
# copied files
file:///home/user/My%20Photo.png
file://localhost/tmp/report.pdf

https://example.com/not-a-file.png
file://relative/path.png
file:///tmp/bad%00name.png
";
        assert_eq!(
            parse_clipboard_uri_list(raw),
            vec![
                PathBuf::from("/home/user/My Photo.png"),
                PathBuf::from("/tmp/report.pdf"),
            ]
        );
    }

    #[test]
    fn preferred_clipboard_media_mime_respects_priority_order() {
        assert_eq!(
            preferred_clipboard_media_mime(&["image/png", "text/uri-list", "text/plain"]),
            Some(("text/uri-list", ""))
        );
        assert_eq!(
            preferred_clipboard_media_mime(&["image/jpeg", "image/png", "text/plain"]),
            Some(("image/png", ".png"))
        );
        assert_eq!(
            preferred_clipboard_media_mime(&["image/webp", "text/html"]),
            Some(("image/webp", ".webp"))
        );
        assert_eq!(
            preferred_clipboard_media_mime(&["text/plain", "text/html"]),
            None
        );
    }

    #[test]
    fn stage_clipboard_image_writes_non_empty_bytes_into_paste_staging() {
        let temp = TempDir::new("conduit-clip-img-");
        assert!(stage_clipboard_image(temp.path(), "image/png", ".png", b"").is_err());

        let item = stage_clipboard_image(temp.path(), "image/png", ".png", b"\x89PNGdata").unwrap();
        let path = PathBuf::from(item["path"].as_str().unwrap());
        assert!(path.exists());
        let parent_name = path.parent().unwrap().file_name().unwrap().to_string_lossy();
        assert!(parent_name.starts_with(PASTE_STAGING_PREFIX));
        assert!(item["name"].as_str().unwrap().ends_with(".png"));
        assert_eq!(item["size"], json!(8));
        assert_eq!(item["mime"], json!("image/png"));
        assert_eq!(std::fs::read(&path).unwrap(), b"\x89PNGdata");
    }
}
