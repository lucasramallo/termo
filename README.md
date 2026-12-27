# Termo

Terminal de desktop para trabalhar com agents de código. A janela é feita com Electron, React e xterm.js; o motor, `termod`, é escrito em Rust.

O projeto está no início: por enquanto há só a base do repositório, com a janela vazia e `termod --version`.

## Requisitos

- Node 24 (a versão está em `.nvmrc`) e npm
- Rust estável, instalado pelo [rustup](https://rustup.rs). O `rustfmt` e o `clippy` são instalados a partir de `rust-toolchain.toml`.

## Instalar

```sh
nvm install        # ou outra forma de ter o Node 24
cd app
npm ci
```

Na primeira execução, o Electron baixa o próprio binário.

## Rodar

```sh
cd app
npm run dev        # abre a janela em modo de desenvolvimento
npm run build      # gera os arquivos em app/out
```

O motor, na raiz do repositório:

```sh
cargo run -p termod -- --version
```

## Testar

Na raiz:

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

Em `app/`:

```sh
npm run typecheck
npm test
```

## Estrutura

| Caminho | Conteúdo |
| --- | --- |
| `crates/termod` | Motor em Rust |
| `app/src/main` | Processo principal do Electron |
| `app/src/preload` | Ponte entre o processo principal e a interface |
| `app/src/renderer` | Interface em React |
| `docs/` | Specs, planos, decisões (ADRs) e protótipo |
