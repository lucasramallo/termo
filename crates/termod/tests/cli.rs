use std::process::Command;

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
