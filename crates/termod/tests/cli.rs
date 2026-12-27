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
