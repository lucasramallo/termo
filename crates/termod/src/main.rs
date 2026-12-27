use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "--version") {
        println!("{}", termod::VERSION_LINE);
        return ExitCode::SUCCESS;
    }
    if args.len() != 1 || args[0] != "serve" {
        eprintln!("usage: termod serve\n       termod --version");
        return ExitCode::from(2);
    }
    match termod::server::run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("termod: {error:#}");
            ExitCode::FAILURE
        }
    }
}
