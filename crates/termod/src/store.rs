//! The projects on disk.

use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::protocol::Project;

const FORMAT: u32 = 1;

#[derive(Debug, Clone)]
pub struct Store {
    file: PathBuf,
}

#[derive(Serialize, Deserialize)]
struct Contents {
    version: u32,
    projects: Vec<Project>,
}

impl Store {
    pub fn new(file: PathBuf) -> Self {
        Self { file }
    }

    /// A file that cannot be understood is kept under another name.
    pub fn load(&self) -> io::Result<Vec<Project>> {
        let bytes = match fs::read(&self.file) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        match serde_json::from_slice::<Contents>(&bytes) {
            Ok(contents) if contents.version == FORMAT => Ok(contents.projects),
            _ => {
                let mut name = self.file.clone().into_os_string();
                name.push(format!(".corrupt-{}", crate::now_ms()));
                fs::rename(&self.file, &name)?;
                crate::log::write(format_args!("invalid projects file kept as {name:?}"));
                Ok(Vec::new())
            }
        }
    }

    /// Replaces the file at once: a crash leaves the old one or the new one.
    /// Calls must not overlap.
    pub fn save(&self, projects: Vec<Project>) -> io::Result<()> {
        let contents = Contents {
            version: FORMAT,
            projects,
        };
        let temporary = self.file.with_extension("json.tmp");
        let mut file = File::create(&temporary)?;
        file.write_all(&serde_json::to_vec_pretty(&contents)?)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, &self.file)
    }
}
