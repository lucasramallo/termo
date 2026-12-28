use std::process::{Command, Stdio};

#[test]
fn prints_version() {
    let output = Command::new(env!("CARGO_BIN_EXE_termod"))
        .arg("--version")
        .output()
        .expect("failed to run termod");

    assert!(output.status.success());
    assert_eq!(String::from_utf8_lossy(&output.stdout), "termod 0.1.0\n");
}

#[test]
fn wrong_arguments_print_the_usage() {
    for args in [&[][..], &["run"], &["serve", "now"]] {
        let output = Command::new(env!("CARGO_BIN_EXE_termod"))
            .args(args)
            .output()
            .expect("failed to run termod");

        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8_lossy(&output.stderr).contains("termod serve"));
    }
}

#[test]
fn prints_the_build() {
    let run = || {
        Command::new(env!("CARGO_BIN_EXE_termod"))
            .arg("build")
            .output()
            .expect("failed to run termod")
    };
    let output = run();
    assert!(output.status.success());
    let build = String::from_utf8(output.stdout).unwrap();
    assert_eq!(build.len(), 17, "{build:?}");
    assert!(build.trim().chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(run().stdout, build.as_bytes());
}

#[cfg(unix)]
#[test]
fn a_state_that_is_not_one_fails_the_check() {
    let output = Command::new(env!("CARGO_BIN_EXE_termod"))
        .arg("handoff-check")
        .stdin(Stdio::from(std::fs::File::open("Cargo.toml").unwrap()))
        .output()
        .expect("failed to run termod");
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
}
