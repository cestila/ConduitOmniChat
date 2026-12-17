//! Modo de verificación de paridad en ventana real (T5c): escribe el reporte
//! JSON del harness `gui/src/parity-smoke.html` y sale de la app.
//!
//! A diferencia de `--smoke` (T2b), este modo **no** saltea el daemon: arranca
//! el `conduitd` real con la misma resolución de binario y `CONDUITD_PATH`, carga
//! la página de paridad con el initialization script del shim y reporta metadata
//! de los canales reales (nunca mensajes, tokens ni credenciales).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::Value;

static PARITY_MODE: AtomicBool = AtomicBool::new(false);

pub fn set_parity_mode(enabled: bool) {
    PARITY_MODE.store(enabled, Ordering::SeqCst);
}

pub fn parity_mode() -> bool {
    PARITY_MODE.load(Ordering::SeqCst)
}

/// `--parity-smoke` o `CONDUIT_PARITY=1`.
pub fn is_parity_requested(args: Vec<String>, env_value: Option<&str>) -> bool {
    args.iter().any(|arg| arg == "--parity-smoke")
        || matches!(env_value, Some("1"))
}

/// `CONDUIT_PARITY_OUT` (default `/tmp/conduit-parity.json`).
pub fn output_path_from(env_value: Option<&str>) -> PathBuf {
    match env_value.map(str::trim) {
        Some(value) if !value.is_empty() => PathBuf::from(value),
        _ => PathBuf::from("/tmp/conduit-parity.json"),
    }
}

pub fn parity_output_path() -> PathBuf {
    output_path_from(std::env::var("CONDUIT_PARITY_OUT").ok().as_deref())
}

pub fn write_report(report: &Value) -> Result<PathBuf, String> {
    let path = parity_output_path();
    write_report_to(&path, report)?;
    Ok(path)
}

/// Reusa la escritura `create_new` de `smoke.rs` (misma garantía anti-symlink),
/// con prefijo de error propio `parity_report_*`.
pub fn write_report_to(path: &Path, report: &Value) -> Result<(), String> {
    crate::smoke::write_json_new(path, report, "parity_report")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parity_mode_accepts_flag_or_env() {
        assert!(is_parity_requested(
            vec![
                "conduit-shell".into(),
                "--parity-smoke".into()
            ],
            None
        ));
        assert!(is_parity_requested(vec!["conduit-shell".into()], Some("1")));
        assert!(!is_parity_requested(vec!["conduit-shell".into()], None));
        assert!(!is_parity_requested(
            vec!["conduit-shell".into(), "--smoke".into()],
            Some("0")
        ));
    }

    #[test]
    fn output_path_defaults_to_tmp_and_honors_env() {
        assert_eq!(
            output_path_from(None),
            PathBuf::from("/tmp/conduit-parity.json")
        );
        assert_eq!(
            output_path_from(Some("")),
            PathBuf::from("/tmp/conduit-parity.json")
        );
        assert_eq!(
            output_path_from(Some("  /tmp/custom-parity.json  ")),
            PathBuf::from("/tmp/custom-parity.json")
        );
    }

    use std::sync::atomic::{AtomicUsize, Ordering as TestOrdering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(prefix: &str) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let n = COUNTER.fetch_add(1, TestOrdering::SeqCst);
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
    fn write_report_to_creates_a_new_json_file() {
        let dir = TempDir::new("conduit-parity-");
        let target = dir.path().join("report.json");
        let report = json!({"ok": true, "channels": {"getStatus": {"ok": true}}});
        write_report_to(&target, &report).unwrap();

        let content = std::fs::read_to_string(&target).unwrap();
        assert!(content.ends_with('\n'));
        let parsed: Value = serde_json::from_str(&content).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["channels"]["getStatus"]["ok"], true);
    }

    #[test]
    fn write_report_to_fails_when_the_target_already_exists() {
        let dir = TempDir::new("conduit-parity-");
        let target = dir.path().join("report.json");
        std::fs::write(&target, b"previous").unwrap();

        let err = write_report_to(&target, &json!({"ok": false})).unwrap_err();
        assert!(
            err.starts_with("parity_report_write_failed:"),
            "err={}",
            err
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"previous");
    }

    #[cfg(unix)]
    #[test]
    fn write_report_to_does_not_follow_symlinks() {
        let dir = TempDir::new("conduit-parity-");
        let victim = dir.path().join("victim.txt");
        std::fs::write(&victim, b"unchanged").unwrap();
        let link = dir.path().join("report.json");
        std::os::unix::fs::symlink(&victim, &link).unwrap();

        let err = write_report_to(&link, &json!({"ok": true})).unwrap_err();
        assert!(
            err.starts_with("parity_report_write_failed:"),
            "err={}",
            err
        );
        assert_eq!(std::fs::read(&victim).unwrap(), b"unchanged");
    }
}
