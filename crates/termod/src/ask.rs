//! What an agent asks to run, checked and with nothing left to interpret. The
//! person is shown exactly what is in here, and that is what runs. The errors are
//! for the agent.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::agent::is_hidden;

/// More than this nobody reads before answering.
const MAX_ITEMS: usize = 20;

const MAX_FILES: usize = 20;

const MAX_NAME: usize = 40;

const MAX_COMMAND: usize = 1000;

const MAX_PATH: usize = 1000;

type Result<T> = std::result::Result<T, String>;

/// Fields that are not known are refused: the person would not see them.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Asked {
    environment: Option<String>,
    #[serde(default)]
    services: Vec<AskedService>,
    #[serde(default)]
    containers: Vec<AskedContainer>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AskedService {
    name: String,
    folder: String,
    command: String,
    port: Option<u16>,
    needs: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AskedContainer {
    name: String,
    folder: String,
    #[serde(default)]
    files: Vec<String>,
    needs: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Wanted {
    pub environment: Option<String>,
    pub items: Vec<WantedItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WantedItem {
    pub name: String,
    /// The real one, without links.
    pub folder: String,
    /// The project to add if none has the folder.
    pub root: String,
    /// Names. `None` leaves them as they are.
    pub needs: Option<Vec<String>>,
    pub what: What,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum What {
    Service { command: String, port: Option<u16> },
    Container { files: Vec<String> },
}

/// Checks all of it, and finds the folders. Reads the disk.
pub fn read(request: Value) -> Result<Wanted> {
    let asked: Asked = serde_json::from_value(request)
        .map_err(|error| format!("The request is not valid: {error}."))?;
    let environment = asked
        .environment
        .map(|name| check_name(&name))
        .transpose()?;
    let count = asked.services.len() + asked.containers.len();
    if count == 0 {
        return Err("The request has no services and no containers.".into());
    }
    if count > MAX_ITEMS {
        return Err(format!("A request may have up to {MAX_ITEMS} items."));
    }
    let mut items = Vec::new();
    for container in asked.containers {
        let name = check_name(&container.name)?;
        let known = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
        // It is about to be an argument.
        if !name.starts_with(|c: char| c.is_ascii_alphanumeric()) || !name.chars().all(known) {
            return Err(format!("{name} cannot be a service of a compose file."));
        }
        if container.files.len() > MAX_FILES {
            return Err(format!("{name} may have up to {MAX_FILES} files."));
        }
        let files = container.files.iter();
        let files = files.map(|file| find(&name, "file", file, Path::is_file));
        let files = files.collect::<Result<_>>()?;
        items.push(item(
            name,
            &container.folder,
            container.needs,
            What::Container { files },
        )?);
    }
    for service in asked.services {
        let name = check_name(&service.name)?;
        let command = service.command.trim();
        if !(1..=MAX_COMMAND).contains(&command.chars().count()) {
            return Err(format!(
                "The command of {name} must have from 1 to {MAX_COMMAND} characters. \
                 Put a longer one in a script of the project."
            ));
        }
        if command.contains(is_reversed) {
            return Err(reversed("command", &name));
        }
        if command.contains(is_unclear) {
            return Err(format!(
                "The command of {name} must be a single line, without control or invisible \
                 characters."
            ));
        }
        if service.port == Some(0) {
            return Err(format!("The port of {name} must be from 1 to 65535."));
        }
        let what = What::Service {
            command: command.into(),
            port: service.port,
        };
        items.push(item(name, &service.folder, service.needs, what)?);
    }
    let mut names = BTreeSet::new();
    if let Some(twice) = items.iter().find(|item| !names.insert(&*item.name)) {
        return Err(format!("The name {} is used twice.", twice.name));
    }
    let needs = items
        .iter()
        .any(|item| item.needs.as_ref().is_some_and(|all| !all.is_empty()));
    let containers = items
        .iter()
        .any(|item| matches!(item.what, What::Container { .. }));
    if environment.is_none() && (needs || containers) {
        return Err("A request with `containers` or `needs` must have an `environment`.".into());
    }
    Ok(Wanted { environment, items })
}

fn item(name: String, folder: &str, needs: Option<Vec<String>>, what: What) -> Result<WantedItem> {
    let folder = find(&name, "folder", folder, Path::is_dir)?;
    let root = root_of(Path::new(&folder), home().as_deref());
    let root = root.to_str().unwrap_or(&folder).to_owned();
    if needs
        .iter()
        .flatten()
        .any(|need| check_name(need).as_ref() != Ok(need))
    {
        return Err(format!("The needs of {name} are not valid names."));
    }
    Ok(WantedItem {
        name,
        folder,
        root,
        needs,
        what,
    })
}

fn check_name(name: &str) -> Result<String> {
    let name = name.trim();
    if name.contains(is_reversed) {
        return Err(format!("A name {REVERSED}"));
    }
    if !(1..=MAX_NAME).contains(&name.chars().count()) || name.contains(is_unclear) {
        return Err(format!(
            "A name must have from 1 to {MAX_NAME} characters, all of them visible."
        ));
    }
    Ok(name.into())
}

const REVERSED: &str = "cannot have letters that are written from right to left: they show the \
     rest in another order.";

fn reversed(what: &str, name: &str) -> String {
    format!("The {what} of {name} {REVERSED}")
}

/// Letters and digits that are written from right to left. In a command, what is
/// between two of them, such as a `>`, shows with its sides swapped.
fn is_reversed(c: char) -> bool {
    matches!(c, '\u{590}'..='\u{8ff}' | '\u{fb1d}'..='\u{fdcf}' | '\u{fdf0}'..='\u{fdff}'
        | '\u{fe70}'..='\u{fefe}' | '\u{10800}'..='\u{10fff}' | '\u{1e800}'..='\u{1efff}')
}

/// Whether who reads it sees all of it, in the order that it has.
pub fn shows_as_it_is(text: &str) -> bool {
    !text.contains(|c| is_reversed(c) || is_unclear(c))
}

/// Stricter than what is hidden elsewhere: also what most fonts do not have, or show
/// as a space.
fn is_unclear(c: char) -> bool {
    is_hidden(c)
        || matches!(c, '\u{fff0}'..='\u{fffc}' | '\u{fdd0}'..='\u{fdef}' | '\u{e000}'..='\u{f8ff}'
            | '\u{13430}'..='\u{1345f}' | '\u{16fe4}' | '\u{1bca0}'..='\u{1bcaf}'
            | '\u{1d159}' | '\u{f0000}'..)
        || u32::from(c) & 0xfffe == 0xfffe
}

/// The real path of something that has to exist.
fn find(name: &str, what: &str, path: &str, is_right: fn(&Path) -> bool) -> Result<String> {
    if path.contains(is_reversed) {
        return Err(reversed(what, name));
    }
    if path.contains(is_unclear) || path.chars().count() > MAX_PATH {
        return Err(format!("The {what} of {name} is not a valid path."));
    }
    if !Path::new(path).is_absolute() {
        return Err(format!(
            "The {what} of {name} must be an absolute path: {path}"
        ));
    }
    let real = Path::new(path)
        .canonicalize()
        .ok()
        .filter(|real| is_right(real));
    let real = real.ok_or_else(|| format!("The {what} of {name} does not exist: {path}"))?;
    if real.to_str().is_some_and(|real| real.contains(is_reversed)) {
        return Err(reversed(what, name));
    }
    let real = real.to_str().filter(|real| !real.contains(is_unclear));
    real.filter(|real| real.chars().count() <= MAX_PATH)
        .map(str::to_owned)
        .ok_or_else(|| format!("The {what} of {name} is not a valid path."))
}

fn home() -> Option<PathBuf> {
    Path::new(&std::env::var_os("HOME")?).canonicalize().ok()
}

/// The repository that has the folder, or else the folder. One that has the whole
/// home of the person, as some keep their settings, is not a project.
fn root_of<'a>(folder: &'a Path, home: Option<&Path>) -> &'a Path {
    let root = folder.ancestors().find(|dir| dir.join(".git").exists());
    let is_project =
        |root: &&Path| root.parent().is_some() && !home.is_some_and(|home| home.starts_with(root));
    root.filter(is_project).unwrap_or(folder)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn service(command: &str) -> Value {
        json!({"services": [{"name": "api", "folder": "/", "command": command}]})
    }

    #[test]
    fn what_shows_in_another_order_is_refused() {
        for text in [
            "echo \u{5d0} > \u{5d1}",
            "a \u{627}",
            "a \u{661}",
            "a \u{fb2a}",
            "a \u{1e900}",
        ] {
            let error = read(service(text)).unwrap_err();
            assert!(error.contains("right to left"), "{text:?}: {error}");
            assert!(check_name(text).unwrap_err().contains("right to left"));
        }
        for c in [
            '\u{1bca0}',
            '\u{16fe4}',
            '\u{13430}',
            '\u{1345f}',
            '\u{1d159}',
            '\u{fff0}',
            '\u{e000}',
            '\u{fdd0}',
            '\u{1ffff}',
            '\u{100000}',
            '\u{2800}',
        ] {
            assert!(read(service(&format!("a{c}b"))).is_err(), "{c:?}");
        }
        for text in [
            "echo olá",
            "echo 日本",
            "echo \u{1f680}",
            "echo привет",
            "echo ¥ ß ≠",
        ] {
            assert!(read(service(text)).is_ok(), "{text}");
        }
        // Folders, and through a link too.
        let dir = tempfile::tempdir().unwrap();
        let hebrew = dir.path().join("\u{5d0}");
        fs::create_dir(&hebrew).unwrap();
        let link = dir.path().join("plain");
        std::os::unix::fs::symlink(&hebrew, &link).unwrap();
        for folder in [&hebrew, &link] {
            let mut request = service("ls");
            request["services"][0]["folder"] = json!(folder);
            assert!(read(request).unwrap_err().contains("right to left"));
        }
    }

    #[test]
    fn what_could_deceive_the_person_is_refused() {
        assert!(read(service("  npm run dev  ")).is_ok());
        for hidden in [
            "\n",
            "\r",
            "\t",
            "\0",
            "\u{1b}",
            "\u{7f}",
            "\u{85}",
            "\u{a0}",
            "\u{ad}",
            "\u{200b}",
            "\u{200d}",
            "\u{202e}",
            "\u{2028}",
            "\u{2066}",
            "\u{2800}",
            "\u{3164}",
            "\u{3000}",
            "\u{fe0f}",
            "\u{feff}",
            "\u{e0041}",
            "\u{e0100}",
        ] {
            let command = format!("echo a{hidden}b");
            assert!(read(service(&command)).is_err(), "{hidden:?}");
            let name = json!({"services": [
                {"name": format!("a{hidden}b"), "folder": "/", "command": "true"},
            ]});
            assert!(read(name).is_err(), "{hidden:?}");
            let folder = json!({"services": [
                {"name": "a", "folder": format!("/{hidden}"), "command": "true"},
            ]});
            assert!(read(folder).is_err(), "{hidden:?}");
        }
        // Never cut.
        assert!(read(service(&"é".repeat(MAX_COMMAND))).is_ok());
        assert!(read(service(&"é".repeat(MAX_COMMAND + 1))).is_err());
        let mut unknown = service("true");
        unknown["services"][0]["env"] = json!({"A": "b"});
        assert!(read(unknown).unwrap_err().contains("env"));
    }

    #[test]
    fn requests_that_make_no_sense_are_refused() {
        let one = |name: &str| json!({"name": name, "folder": "/", "command": "true"});
        let many: Vec<_> = (0..=MAX_ITEMS).map(|at| one(&at.to_string())).collect();
        let mut needs = one("a");
        needs["needs"] = json!(["b"]);
        let mut port = one("a");
        port["port"] = json!(0);
        for request in [
            json!({}),
            json!([]),
            json!({"services": []}),
            json!({"services": many}),
            json!({"services": [one("a"), one("a")]}),
            json!({"services": [one("")]}),
            json!({"services": [one(&"a".repeat(MAX_NAME + 1))]}),
            json!({"services": [port]}),
            json!({"services": [needs]}),
            json!({"services": [{"name": "a", "folder": "b", "command": "true"}]}),
            json!({"services": [{"name": "a", "folder": "/missing", "command": "true"}]}),
            json!({"containers": [{"name": "db", "folder": "/"}]}),
            json!({"environment": "a", "containers": [{"name": "--all", "folder": "/"}]}),
            json!({"environment": "a", "containers": [
                {"name": "db", "folder": "/", "files": ["compose.yaml"]},
            ]}),
        ] {
            assert!(read(request.clone()).is_err(), "{request}");
        }
    }

    #[test]
    fn folders_are_real_and_know_their_repository() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path().canonicalize().unwrap();
        fs::create_dir_all(dir.join("home/shop/.git")).unwrap();
        fs::create_dir_all(dir.join("home/shop/api")).unwrap();
        fs::create_dir_all(dir.join("home/other")).unwrap();
        std::os::unix::fs::symlink(dir.join("home/shop"), dir.join("link")).unwrap();
        let request = json!({"services": [
            {"name": "a", "folder": dir.join("link/api"), "command": "true"},
        ]});
        let wanted = read(request).unwrap();
        assert_eq!(
            Path::new(&wanted.items[0].folder),
            dir.join("home/shop/api")
        );
        assert_eq!(Path::new(&wanted.items[0].root), dir.join("home/shop"));

        let home = dir.join("home");
        let other = home.join("other");
        assert_eq!(root_of(&other, Some(&home)), other);
        fs::create_dir(home.join(".git")).unwrap();
        assert_eq!(root_of(&other, Some(&home)), other);
        assert_eq!(
            root_of(&home.join("shop/api"), Some(&home)),
            home.join("shop")
        );
    }
}
