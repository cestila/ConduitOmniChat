//! Helpers compartidos por los tests unitarios del crate.
//!
//! Los directorios temporales siempre viven fuera del worktree (`std::env::temp_dir()`)
//! y se borran en `Drop`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

pub struct TempDir(PathBuf);

impl TempDir {
    pub fn new(prefix: &str) -> Self {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("{}{}-{}", prefix, std::process::id(), n));
        std::fs::create_dir_all(&dir).expect("temp dir must be creatable");
        TempDir(dir)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
