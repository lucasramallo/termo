//! The projects and the settings on disk.

use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::protocol::{Project, Settings};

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

    /// Calls must not overlap.
    pub fn save(&self, projects: Vec<Project>) -> io::Result<()> {
        let contents = Contents {
            version: FORMAT,
            projects,
        };
        replace(&self.file, &contents)
    }
}

/// Where the settings are. Losing them is not serious, so a file that cannot be
/// used counts as the default ones.
#[derive(Debug, Clone)]
pub struct SettingsStore {
    file: PathBuf,
}

#[derive(Serialize, Deserialize)]
struct SettingsContents {
    version: u32,
    #[serde(flatten)]
    settings: Settings,
}

impl SettingsStore {
    pub fn new(file: PathBuf) -> Self {
        Self { file }
    }

    pub fn load(&self) -> Settings {
        let bytes = match fs::read(&self.file) {
            Ok(bytes) => bytes,
            Err(error) => {
                if error.kind() != ErrorKind::NotFound {
                    crate::log::write(format_args!("settings not read: {error}"));
                }
                return Settings::default();
            }
        };
        match serde_json::from_slice::<SettingsContents>(&bytes) {
            Ok(contents) if contents.version == FORMAT => contents.settings,
            _ => {
                crate::log::write("invalid settings file ignored");
                Settings::default()
            }
        }
    }

    /// Calls must not overlap.
    pub fn save(&self, settings: Settings) -> io::Result<()> {
        let contents = SettingsContents {
            version: FORMAT,
            settings,
        };
        replace(&self.file, &contents)
    }
}

/// Replaces the file at once: a crash leaves the old one or the new one.
fn replace(path: &Path, contents: &impl Serialize) -> io::Result<()> {
    let temporary = path.with_extension("json.tmp");
    let mut file = File::create(&temporary)?;
    file.write_all(&serde_json::to_vec_pretty(contents)?)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&temporary, path)
}
