//! What the programs that the engine starts get to do with signals.

/// As for any other program: nothing blocked, and what a signal does by default.
/// The threads of the engine start with some blocked, see
/// [`hold_stop_signals`](crate::handoff::hold_stop_signals), and a program gets
/// that from the one that starts it. Only makes calls that are allowed between
/// `fork` and `exec`.
pub fn restore() {
    // SAFETY: `none` is valid once it was emptied, and nothing else is kept.
    unsafe {
        for signal in [
            libc::SIGCHLD,
            libc::SIGHUP,
            libc::SIGINT,
            libc::SIGQUIT,
            libc::SIGTERM,
            libc::SIGALRM,
        ] {
            libc::signal(signal, libc::SIG_DFL);
        }
        let mut none = std::mem::zeroed();
        libc::sigemptyset(&mut none);
        libc::sigprocmask(libc::SIG_SETMASK, &none, std::ptr::null_mut());
    }
}
