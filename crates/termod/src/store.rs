//! The projects, the services and the settings on disk.

use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

#[cfg(unix)]
use crate::protocol::Environment;
use crate::protocol::{Project, Service, Settings};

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
        load_or_keep(&self.file, |contents: Contents| {
            (contents.version, contents.projects)
        })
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

/// In a file of their own: an engine from before there were services would drop
/// them from the one of the projects.
#[derive(Debug, Clone)]
pub struct ServiceStore {
    file: PathBuf,
}

#[derive(Serialize, Deserialize)]
struct ServiceContents {
    version: u32,
    services: Vec<Service>,
}

impl ServiceStore {
    pub fn new(file: PathBuf) -> Self {
        Self { file }
    }

    /// A file that cannot be understood is kept under another name.
    pub fn load(&self) -> io::Result<Vec<Service>> {
        load_or_keep(&self.file, |contents: ServiceContents| {
            (contents.version, contents.services)
        })
    }

    /// Calls must not overlap.
    pub fn save(&self, services: Vec<Service>) -> io::Result<()> {
        let contents = ServiceContents {
            version: FORMAT,
            services,
        };
        replace(&self.file, &contents)
    }
}

/// Also in a file of their own.
#[cfg(unix)]
#[derive(Debug, Clone)]
pub struct EnvironmentStore {
    file: PathBuf,
}

#[cfg(unix)]
#[derive(Serialize, Deserialize)]
struct EnvironmentContents {
    version: u32,
    environments: Vec<Environment>,
}

#[cfg(unix)]
impl EnvironmentContents {
    /// One that makes no sense, such as one whose items wait for each other,
    /// counts as another format.
    fn parts(self) -> (u32, Vec<Environment>) {
        let mut environments = self.environments.iter();
        let valid = environments.all(|each| crate::environment::check(&each.items).is_ok());
        let version = if valid { self.version } else { 0 };
        (version, self.environments)
    }
}

#[cfg(unix)]
impl EnvironmentStore {
    pub fn new(file: PathBuf) -> Self {
        Self { file }
    }

    /// A file that cannot be understood is kept under another name.
    pub fn load(&self) -> io::Result<Vec<Environment>> {
        load_or_keep(&self.file, EnvironmentContents::parts)
    }

    /// Whether [`load`](Self::load) would work. Changes nothing.
    pub fn check(&self) -> io::Result<()> {
        read(&self.file, EnvironmentContents::parts).map(drop)
    }

    /// Calls must not overlap.
    pub fn save(&self, environments: Vec<Environment>) -> io::Result<()> {
        let contents = EnvironmentContents {
            version: FORMAT,
            environments,
        };
        replace(&self.file, &contents)
    }
}

/// Whether an engine that needs the projects and the services will get them.
/// Changes nothing.
#[cfg(unix)]
pub fn check(projects: &Path, services: &Path) -> io::Result<()> {
    let projects = read(projects, |contents: Contents| {
        (contents.version, contents.projects)
    })?;
    let services = read(services, |contents: ServiceContents| {
        (contents.version, contents.services)
    })?;
    if projects.is_none() || services.is_none() {
        return Err(io::Error::new(ErrorKind::InvalidData, "invalid file"));
    }
    Ok(())
}

/// Nothing if there is no file, and `None` if it cannot be understood.
fn read<C: DeserializeOwned, T>(
    file: &Path,
    parts: impl FnOnce(C) -> (u32, Vec<T>),
) -> io::Result<Option<Vec<T>>> {
    let bytes = match fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Some(Vec::new())),
        Err(error) => return Err(error),
    };
    Ok(match serde_json::from_slice(&bytes).map(parts) {
        Ok((FORMAT, items)) => Some(items),
        _ => None,
    })
}

/// Nothing if there is no file, or if it had to be put aside.
fn load_or_keep<C: DeserializeOwned, T>(
    file: &Path,
    parts: impl FnOnce(C) -> (u32, Vec<T>),
) -> io::Result<Vec<T>> {
    match read(file, parts)? {
        Some(items) => Ok(items),
        None => {
            let mut name = file.to_owned().into_os_string();
            name.push(format!(".corrupt-{}", crate::now_ms()));
            fs::rename(file, &name)?;
            crate::log::write(format_args!("invalid file kept as {name:?}"));
            Ok(Vec::new())
        }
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
    let mut options = File::options();
    options.write(true).create(true).truncate(true);
    // The command of a service may have a password in it.
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&temporary)?;
    file.write_all(&serde_json::to_vec_pretty(contents)?)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&temporary, path)
}
