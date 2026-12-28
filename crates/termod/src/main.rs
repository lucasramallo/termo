#[cfg(unix)]
use std::os::fd::BorrowedFd;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "--version") {
        println!("{}", termod::VERSION_LINE);
        return ExitCode::SUCCESS;
    }
    if args.first().is_some_and(|arg| arg == "hook") {
        // Agents take a failure, or anything printed, as an answer.
        termod::hook::run(args.get(1).and_then(|agent| agent.to_str()));
        return ExitCode::SUCCESS;
    }
    if args.first().is_some_and(|arg| arg == "limits") {
        // Under the same terms.
        termod::hook::limits(args.get(1).and_then(|agent| agent.to_str()));
        return ExitCode::SUCCESS;
    }
    #[cfg(unix)]
    if args.first().is_some_and(|arg| arg == "ended") {
        let text = |at: usize| args.get(at).and_then(|arg| arg.to_str());
        termod::hook::ended(text(1), text(2).and_then(|code| code.parse().ok()));
        return ExitCode::SUCCESS;
    }
    #[cfg(unix)]
    if args.first().is_some_and(|arg| arg == "service") {
        let args: Vec<_> = args[1..].iter().map(|arg| arg.to_str()).collect();
        return termod::service::run(&args);
    }
    if args.first().is_some_and(|arg| arg == "build") && args.len() == 1 {
        let build = termod::program::Program::open().map(|program| program.build().to_owned());
        return match build {
            Ok(build) if !build.is_empty() => {
                println!("{build}");
                ExitCode::SUCCESS
            }
            _ => ExitCode::FAILURE,
        };
    }
    #[cfg(unix)]
    if args.first().is_some_and(|arg| arg == "handoff-check") {
        return exit_code(termod::handoff::check());
    }
    #[cfg(unix)]
    if let [serve, how, state, program] = &args[..]
        && serve == "serve"
        && (how == "--resume" || how == "--return")
        && let Some(state) = descriptor(state)
        && let Some(program) = descriptor(program)
    {
        // The other engine left open only what it hands over.
        return exit_code(termod::server::resume(state, program, how == "--return"));
    }
    if args.len() != 1 || args[0] != "serve" {
        eprintln!(
            "usage: termod serve\n       termod hook <claude|codex>\n       termod limits claude\n       termod service <list|logs|apply|wait|start|stop|restart>\n       termod build\n       termod --version"
        );
        return ExitCode::from(2);
    }
    #[cfg(unix)]
    close_inherited_descriptors();
    exit_code(termod::server::run())
}

fn exit_code(result: anyhow::Result<()>) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("termod: {error:#}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(unix)]
fn descriptor(arg: &std::ffi::OsStr) -> Option<i32> {
    arg.to_str()?.parse().ok().filter(|number| *number > 2)
}

/// Whoever starts the engine may leak descriptors into it, and the engine would
/// keep them open long after that program is gone. Only the standard streams
/// stay. Must come before anything opens a file or starts a thread.
#[cfg(unix)]
fn close_inherited_descriptors() {
    // The limit of descriptors can be huge, so ask which ones are open. Linux
    // and macOS list them here; without the list, try the likely ones.
    let open: Vec<i32> = match std::fs::read_dir("/dev/fd") {
        Ok(entries) => entries
            .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
            .collect(),
        Err(_) => (0..1024).collect(),
    };
    for descriptor in open.into_iter().filter(|descriptor| *descriptor > 2) {
        // SAFETY: nothing in this process owns a descriptor yet, so none is
        // closed behind the back of its owner. The check leaves out those that
        // are not open, like the one that read the list.
        unsafe {
            if rustix::io::fcntl_getfd(BorrowedFd::borrow_raw(descriptor)).is_ok() {
                rustix::io::close(descriptor);
            }
        }
    }
}
