fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("{}", termod::VERSION_LINE);
    }
}
