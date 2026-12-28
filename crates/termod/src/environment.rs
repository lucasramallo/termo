//! What an environment may have in it. Rules only: nothing here reads, writes or
//! starts anything.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use crate::protocol::{EnvironmentItem, ItemTarget};

const MAX_ITEMS: usize = 50;

const MAX_FILES: usize = 20;

const MAX_KEY: usize = 64;

/// Characters of a path, or of the name of a service of Compose.
const MAX_TEXT: usize = 4096;

/// Checks all that depends on nothing else. The error is for the person.
pub fn check(items: &[EnvironmentItem]) -> Result<(), String> {
    if items.len() > MAX_ITEMS {
        return Err(format!("Um ambiente pode ter até {MAX_ITEMS} itens."));
    }
    let mut keys = BTreeSet::new();
    for (at, item) in items.iter().enumerate() {
        if !(1..=MAX_KEY).contains(&item.key.chars().count()) || !is_line(&item.key) {
            return Err("A chave de um item é inválida.".into());
        }
        if !keys.insert(&*item.key) {
            return Err(format!("A chave {} se repete.", item.key));
        }
        if items[..at].iter().any(|other| other.target == item.target) {
            return Err(format!("O item {} se repete.", item.key));
        }
        if let ItemTarget::Container {
            folder,
            files,
            service,
        } = &item.target
        {
            check_container(folder, files, service)?;
        }
    }
    for item in items {
        if let Some(need) = item.needs.iter().find(|need| !keys.contains(&***need)) {
            let key = &item.key;
            return Err(format!(
                "{key} depende de {need}, que não está no ambiente."
            ));
        }
    }
    match find_cycle(items) {
        Some(key) => Err(format!(
            "{key} depende de si mesmo, direta ou indiretamente."
        )),
        None => Ok(()),
    }
}

fn check_container(folder: &str, files: &[String], service: &str) -> Result<(), String> {
    let is_text = |text: &str| is_line(text) && text.chars().count() <= MAX_TEXT;
    if !Path::new(folder).is_absolute() || !is_text(folder) {
        return Err("A pasta de um contêiner precisa ser um caminho absoluto.".into());
    }
    let valid = |file: &String| !file.is_empty() && is_text(file);
    if files.len() > MAX_FILES || !files.iter().all(valid) {
        return Err("Os arquivos do Compose são inválidos.".into());
    }
    // As Compose wants it. It is about to be an argument.
    let known = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
    let starts = service.starts_with(|c: char| c.is_ascii_alphanumeric());
    if !starts || !service.chars().all(known) || !is_text(service) {
        return Err("O nome do serviço do Compose é inválido.".into());
    }
    Ok(())
}

/// Whether it can be shown in one line, as it is.
fn is_line(text: &str) -> bool {
    !text.contains(|c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
}

/// One of those that wait for themselves. All the needs have to exist.
fn find_cycle(items: &[EnvironmentItem]) -> Option<&str> {
    let mut left: BTreeMap<&str, &[String]> = items
        .iter()
        .map(|item| (&*item.key, &*item.needs))
        .collect();
    loop {
        let before = left.len();
        let waiting: BTreeSet<&str> = left.keys().copied().collect();
        left.retain(|_, needs| needs.iter().any(|need| waiting.contains(&**need)));
        if left.is_empty() {
            return None;
        }
        if left.len() == before {
            // Some of these only wait for one, so follow the needs into it.
            let mut key = *left.keys().next()?;
            for _ in 0..before {
                let mut needs = left[key].iter();
                key = needs.find(|need| left.contains_key(&***need))?;
            }
            return Some(key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(key: &str, needs: &[&str]) -> EnvironmentItem {
        EnvironmentItem {
            key: key.into(),
            needs: needs.iter().map(|need| (*need).into()).collect(),
            target: ItemTarget::Service {
                service_id: format!("of {key}"),
            },
        }
    }

    fn container(folder: &str, files: &[&str], service: &str) -> EnvironmentItem {
        EnvironmentItem {
            target: ItemTarget::Container {
                folder: folder.into(),
                files: files.iter().map(|file| (*file).into()).collect(),
                service: service.into(),
            },
            ..item("c", &[])
        }
    }

    #[test]
    fn items_that_can_start_are_accepted() {
        let all = [
            item("api", &["db", "redis"]),
            item("db", &[]),
            item("worker", &["redis", "api"]),
            item("redis", &["db"]),
            container("/a", &["compose.yaml", "/b/x.yml"], "my_db-1.a"),
        ];
        assert_eq!(check(&all), Ok(()));
        assert_eq!(check(&[]), Ok(()));
    }

    #[test]
    fn items_that_make_no_sense_are_refused() {
        let same = |key: &str| EnvironmentItem {
            key: key.into(),
            ..item("a", &[])
        };
        let many: Vec<_> = (0..=MAX_ITEMS)
            .map(|at| item(&at.to_string(), &[]))
            .collect();
        for items in [
            vec![item("a", &[]), item("a", &[])],
            vec![same("a"), same("b")],
            vec![item("", &[])],
            vec![item("a\nb", &[])],
            vec![item("a", &["b"])],
            vec![item("a", &["a"])],
            vec![container("a", &[], "db")],
            vec![container("/a\n", &[], "db")],
            vec![container("/a", &[""], "db")],
            vec![container("/a", &[], "")],
            vec![container("/a", &[], "--all")],
            vec![container("/a", &[], "a b")],
            many,
        ] {
            assert!(check(&items).is_err(), "{items:?}");
        }
        // The one that is told is in the cycle, and not only after it.
        let items = [
            item("a", &["b"]),
            item("b", &["c"]),
            item("c", &["d"]),
            item("d", &["c"]),
        ];
        let message = check(&items).unwrap_err();
        assert!(
            message.starts_with("c ") || message.starts_with("d "),
            "{message}"
        );
    }
}
