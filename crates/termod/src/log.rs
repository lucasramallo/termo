//! The log file of the engine. Never pass it terminal content.

use std::fmt::Display;
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::sync::OnceLock;

const MAX_LEN: u64 = 5 * 1024 * 1024;

static FILE: OnceLock<File> = OnceLock::new();

/// Starts logging to `path`, which begins empty if it had grown too much.
pub fn open(path: &Path) -> io::Result<()> {
    let file = OpenOptions::new().create(true).append(true).open(path)?;
    if file.metadata()?.len() > MAX_LEN {
        file.set_len(0)?;
    }
    let _ = FILE.set(file);
    Ok(())
}

/// Does nothing before [`open`], or if the disk is full.
pub fn write(message: impl Display) {
    if let Some(mut file) = FILE.get() {
        // One call per line, so that threads do not mix theirs.
        let line = format!("{} {message}\n", crate::now_ms());
        let _ = file.write_all(line.as_bytes());
    }
}
