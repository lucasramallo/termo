//! The endpoint where clients connect. Only the engine that holds the lock may
//! have one.

pub use sys::{Listener, Stream};

#[cfg(unix)]
mod sys {
    use std::io::{self, ErrorKind};
    use std::os::unix::fs::FileTypeExt;
    use std::path::{Path, PathBuf};

    use rustix::net::{Shutdown, shutdown};
    use tokio::net::UnixListener;
    pub use tokio::net::UnixStream as Stream;

    pub struct Listener {
        socket: UnixListener,
        path: PathBuf,
    }

    impl Listener {
        /// Replaces a socket left by an engine that did not end well.
        pub fn bind(path: &Path) -> io::Result<Self> {
            match std::fs::symlink_metadata(path) {
                Ok(metadata) if metadata.file_type().is_socket() => std::fs::remove_file(path)?,
                // `bind` reports anything else in the way.
                _ => {}
            }
            Ok(Self {
                socket: UnixListener::bind(path)?,
                path: path.to_owned(),
            })
        }

        pub async fn accept(&mut self) -> io::Result<Stream> {
            Ok(self.socket.accept().await?.0)
        }

        /// Stops listening and returns the clients that had connected but were
        /// not accepted yet: for them the connection has already succeeded.
        pub async fn retire(self) -> io::Result<Vec<Stream>> {
            std::fs::remove_file(&self.path)?;
            // Not through tokio, which might not have noticed them yet.
            let socket = self.socket.into_std()?;
            // Linux refuses connections from here on, even those that found the
            // socket before it was removed, and still hands over the old ones.
            // Elsewhere this may fail, and only the removal protects us.
            let _ = shutdown(&socket, Shutdown::Read);
            let mut waiting = Vec::new();
            loop {
                match socket.accept() {
                    Ok((stream, _)) => {
                        stream.set_nonblocking(true)?;
                        waiting.push(Stream::from_std(stream)?);
                    }
                    Err(error)
                        if matches!(
                            error.kind(),
                            ErrorKind::Interrupted | ErrorKind::ConnectionAborted
                        ) => {}
                    Err(_) => return Ok(waiting),
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[tokio::test]
        async fn retiring_returns_who_is_waiting_and_refuses_the_rest() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("s");
            let listener = Listener::bind(&path).unwrap();
            let clients: Vec<_> = (0..3)
                .map(|_| std::os::unix::net::UnixStream::connect(&path).unwrap())
                .collect();
            assert_eq!(listener.retire().await.unwrap().len(), clients.len());
            assert!(!path.exists());

            let listener = Listener::bind(&path).unwrap();
            assert!(listener.retire().await.unwrap().is_empty());
            assert!(std::os::unix::net::UnixStream::connect(&path).is_err());
        }

        #[tokio::test]
        async fn does_not_remove_what_is_not_a_socket() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("s");
            std::fs::write(&path, "mine").unwrap();
            assert!(Listener::bind(&path).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "mine");
        }
    }
}

#[cfg(windows)]
mod sys {
    use std::ffi::c_void;
    use std::io;
    use std::path::{Path, PathBuf};
    use std::ptr::null_mut;
    use std::time::Duration;

    pub use tokio::net::windows::named_pipe::NamedPipeServer as Stream;
    use tokio::net::windows::named_pipe::ServerOptions;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;

    const BUFFER: u32 = 64 * 1024;

    /// Full access for the owner of the pipe and nothing for anybody else. By
    /// default everybody could read from it.
    const OWNER_ONLY: &str = "D:P(A;;GA;;;OW)\0";

    pub struct Listener {
        path: PathBuf,
        security: SecurityDescriptor,
        /// The instance that the next client will connect to.
        next: Stream,
    }

    impl Listener {
        pub fn bind(path: &Path) -> io::Result<Self> {
            let security = SecurityDescriptor::parse(OWNER_ONLY)?;
            // Being the first one means that nobody else took the name.
            let next = security.create_pipe(path, true)?;
            Ok(Self {
                path: path.to_owned(),
                security,
                next,
            })
        }

        pub async fn accept(&mut self) -> io::Result<Stream> {
            if let Err(error) = self.next.connect().await {
                // The client may be gone already. Make the instance usable again.
                let _ = self.next.disconnect();
                return Err(error);
            }
            let next = self.security.create_pipe(&self.path, false)?;
            Ok(std::mem::replace(&mut self.next, next))
        }

        /// Stops listening and returns a client that had just connected. There
        /// is no way to refuse one that connects right after this look.
        pub async fn retire(mut self) -> io::Result<Vec<Stream>> {
            match tokio::time::timeout(Duration::from_millis(20), self.accept()).await {
                Ok(Ok(stream)) => Ok(vec![stream]),
                _ => Ok(Vec::new()),
            }
        }
    }

    struct SecurityDescriptor(*mut c_void);

    // SAFETY: it is never modified, and memory from `LocalAlloc` can be used
    // and freed by any thread.
    unsafe impl Send for SecurityDescriptor {}
    unsafe impl Sync for SecurityDescriptor {}

    impl SecurityDescriptor {
        /// `sddl` has to end with a NUL.
        fn parse(sddl: &str) -> io::Result<Self> {
            let wide: Vec<u16> = sddl.encode_utf16().collect();
            let mut descriptor = null_mut();
            // SAFETY: the text ends with a NUL and `descriptor` outlives the call.
            let ok = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    wide.as_ptr(),
                    SDDL_REVISION_1,
                    &mut descriptor,
                    null_mut(),
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(descriptor))
        }

        fn create_pipe(&self, path: &Path, first: bool) -> io::Result<Stream> {
            let mut attributes = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: self.0,
                bInheritHandle: 0,
            };
            // SAFETY: `attributes` and its descriptor are valid during the call.
            // Remote clients are rejected by default.
            unsafe {
                ServerOptions::new()
                    .first_pipe_instance(first)
                    .in_buffer_size(BUFFER)
                    .out_buffer_size(BUFFER)
                    .create_with_security_attributes_raw(path, (&raw mut attributes).cast())
            }
        }
    }

    impl Drop for SecurityDescriptor {
        fn drop(&mut self) {
            // SAFETY: allocated by the conversion and freed only here.
            unsafe { LocalFree(self.0) };
        }
    }
}
