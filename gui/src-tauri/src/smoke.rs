//! Modo smoke de T2b: escribe el reporte JSON del harness y sale de la app.

use std::path::PathBuf;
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
    let serialized = serde_json::to_string_pretty(report)
        .map_err(|err| format!("smoke_report_serialize_failed: {}", err))?;
    std::fs::write(&path, format!("{}\n", serialized)).map_err(|err| {
        format!(
            "smoke_report_write_failed: {}: {}",
            path.display(),
            err
        )
    })?;
    Ok(path)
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
}
