//! Modo smoke de T2b: escribe el reporte JSON del harness y sale de la app.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::Value;

static SMOKE_MODE: AtomicBool = AtomicBool::new(false);

pub fn set_smoke_mode(enabled: bool) {
    SMOKE_MODE.store(enabled, Ordering::SeqCst);
}

pub fn smoke_mode() -> bool {
    SMOKE_MODE.load(Ordering::SeqCst)
}

/// `cargo run -- --smoke` o `CONDUIT_SMOKE=1`.
pub fn is_smoke_requested(args: Vec<String>, env_value: Option<&str>) -> bool {
    args.iter().any(|arg| arg == "--smoke")
        || matches!(env_value, Some("1"))
}

pub fn output_path_from(env_value: Option<&str>) -> PathBuf {
    match env_value.map(str::trim) {
        Some(value) if !value.is_empty() => PathBuf::from(value),
        _ => PathBuf::from("/tmp/conduit-smoke.json"),
    }
}

pub fn smoke_output_path() -> PathBuf {
    output_path_from(std::env::var("CONDUIT_SMOKE_OUT").ok().as_deref())
}

pub fn write_report(report: &Value) -> Result<PathBuf, String> {
    let path = smoke_output_path();
    write_report_to(&path, report)?;
    Ok(path)
}

/// Escribe el reporte con `create_new` (O_CREAT|O_EXCL, R1-002): falla si el
/// path ya existe —incluido un symlink, que O_EXCL no sigue— en lugar de
/// truncar o seguir un enlace en el directorio de salida. Lo comparten el
/// reporte de smoke y el de paridad (T5c) con su propio prefijo de error.
pub fn write_json_new(path: &Path, report: &Value, prefix: &str) -> Result<(), String> {
    let serialized = serde_json::to_string_pretty(report)
        .map_err(|err| format!("{}_serialize_failed: {}", prefix, err))?;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|err| {
            format!("{}_write_failed: {}: {}", prefix, path.display(), err)
        })?;
    file.write_all(format!("{}\n", serialized).as_bytes())
        .map_err(|err| {
            format!("{}_write_failed: {}: {}", prefix, path.display(), err)
        })
}

/// Escribe el reporte de smoke en `path` (ver `write_json_new`).
pub fn write_report_to(path: &Path, report: &Value) -> Result<(), String> {
    write_json_new(path, report, "smoke_report")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoke_mode_accepts_flag_or_env() {
        assert!(is_smoke_requested(
            vec!["conduit-shell".into(), "--smoke".into()],
            None
        ));
        assert!(is_smoke_requested(vec!["conduit-shell".into()], Some("1")));
        assert!(!is_smoke_requested(vec!["conduit-shell".into()], None));
        assert!(!is_smoke_requested(vec!["conduit-shell".into()], Some("0")));
    }

    #[test]
    fn output_path_defaults_to_tmp_and_honors_env() {
        assert_eq!(
            output_path_from(None),
            PathBuf::from("/tmp/conduit-smoke.json")
        );
        assert_eq!(
            output_path_from(Some("")),
            PathBuf::from("/tmp/conduit-smoke.json")
        );
        assert_eq!(
            output_path_from(Some("/tmp/custom-smoke.json")),
            PathBuf::from("/tmp/custom-smoke.json")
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

        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn write_report_to_creates_a_new_file() {
        let dir = TempDir::new("conduit-smoke-");
        let target = dir.path().join("report.json");
        let report = serde_json::json!({"ok": true, "bytes": 12});
        write_report_to(&target, &report).unwrap();

        let content = std::fs::read_to_string(&target).unwrap();
        assert!(content.ends_with('\n'));
        let parsed: Value = serde_json::from_str(&content).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["bytes"], 12);
    }

    #[test]
    fn write_report_to_fails_when_the_target_already_exists() {
        let dir = TempDir::new("conduit-smoke-");
        let target = dir.path().join("report.json");
        std::fs::write(&target, b"previous").unwrap();

        let err = write_report_to(&target, &serde_json::json!({"ok": false})).unwrap_err();
        assert!(err.starts_with("smoke_report_write_failed:"), "err={}", err);
        assert_eq!(std::fs::read(&target).unwrap(), b"previous");
    }

    #[cfg(unix)]
    #[test]
    fn write_report_to_does_not_follow_symlinks() {
        let dir = TempDir::new("conduit-smoke-");
        let victim = dir.path().join("victim.txt");
        std::fs::write(&victim, b"unchanged").unwrap();
        let link = dir.path().join("report.json");
        std::os::unix::fs::symlink(&victim, &link).unwrap();

        let err = write_report_to(&link, &serde_json::json!({"ok": true})).unwrap_err();
        assert!(err.starts_with("smoke_report_write_failed:"), "err={}", err);
        assert_eq!(std::fs::read(&victim).unwrap(), b"unchanged");
    }
}
