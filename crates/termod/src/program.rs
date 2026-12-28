//! The file that this process runs, whatever its name is by now.

use std::fs::File;
use std::io::{self, Read};
use std::sync::{Arc, OnceLock};

const READ_CHUNK: usize = 256 * 1024;

/// Whether this engine can let another program take its place. The code should
/// work on macOS too, but nobody tried it there.
pub const CAN_REPLACE: bool = cfg!(target_os = "linux");

pub struct Program {
    file: File,
    build: Arc<OnceLock<String>>,
}

impl Program {
    pub fn open() -> io::Result<Self> {
        // Leads to the file itself, even if an update moved or removed it.
        #[cfg(target_os = "linux")]
        let file = File::open("/proc/self/exe")?;
        #[cfg(not(target_os = "linux"))]
        let file = File::open(std::env::current_exe()?)?;
        Ok(Self {
            file,
            build: Arc::default(),
        })
    }

    /// Starts working out the [`build`](Self::build), so that nobody waits. If
    /// it cannot, the first one to ask does.
    pub fn prepare(&self) {
        if let Ok(file) = self.file.try_clone() {
            let build = self.build.clone();
            let thread = std::thread::Builder::new().name("build".into());
            let _ = thread.spawn(move || {
                build.get_or_init(|| identify(file));
            });
        }
    }

    /// The same for two files only if they have the same content. Empty if the
    /// file cannot be read.
    pub fn build(&self) -> &str {
        self.build
            .get_or_init(|| self.file.try_clone().map(identify).unwrap_or_default())
    }

    #[cfg(unix)]
    pub fn file(&self) -> &File {
        &self.file
    }
}

fn identify(file: File) -> String {
    hash(file).map_or_else(|_| String::new(), |hash| format!("{hash:016x}"))
}

/// FNV-1a with words of 64 bits instead of bytes, since the file is large. The
/// rotation takes the high bits, which would only matter to themselves, down.
fn hash(mut file: impl Read) -> io::Result<u64> {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    let mut mix = |word: u64| {
        hash = (hash ^ word)
            .wrapping_mul(0x0000_0100_0000_01b3)
            .rotate_left(29);
    };
    let mut total = 0;
    let mut chunk = Vec::with_capacity(READ_CHUNK);
    loop {
        chunk.clear();
        let len = file
            .by_ref()
            .take(READ_CHUNK as u64)
            .read_to_end(&mut chunk)?;
        if len == 0 {
            // The last word may have been completed with zeros.
            mix(total);
            return Ok(hash);
        }
        total += len as u64;
        for word in chunk.chunks(8) {
            let mut bytes = [0; 8];
            bytes[..word.len()].copy_from_slice(word);
            mix(u64::from_le_bytes(bytes));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn any_change_in_the_content_changes_the_hash() {
        let mut data = vec![7; READ_CHUNK + 9];
        let before = hash(&data[..]).unwrap();
        assert_eq!(hash(&data[..]).unwrap(), before);
        for at in [0, 7, READ_CHUNK - 1, READ_CHUNK + 8] {
            data[at] ^= 0x80;
            assert_ne!(hash(&data[..]).unwrap(), before, "{at}");
            data[at] ^= 0x80;
        }
        data.push(0);
        assert_ne!(hash(&data[..]).unwrap(), before);
    }
}
