pub mod history;
pub mod protocol;
pub mod session;

/// Line printed by `termod --version`.
pub const VERSION_LINE: &str = concat!("termod ", env!("CARGO_PKG_VERSION"));
