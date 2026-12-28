# Termo

Terminal de desktop para agents: motor Rust (`crates/termod`) e janela Electron + React + xterm.js (`app/`).

## Comandos

- Raiz: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`
- `app/`: `npm run dev`, `npm run build`, `npm run typecheck`, `npm test`, `npm run test:e2e` (ponta a ponta, sem abrir janela na tela)
- O shell padrão usa Node 20. Prefixe: `PATH="$HOME/.nvm/versions/node/v24.18.0/bin:$PATH"`

## Regras

- Node 24, npm, Rust estável.
- Texto da interface em português do Brasil; código, nomes e mensagens de commit em inglês (`feat:`, `fix:`, `test:`, `chore:`).
- Comunicação com o motor só por socket Unix ou named pipe; nenhuma porta de rede. Socket em diretório 0700.
- Electron: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, CSP sem `unsafe-eval`; navegação e janelas novas bloqueadas; links externos só `http:` e `https:`.
- Cores, espaçamentos e textos seguem `docs/prototipo/v2.html`. Não implementar o que está em "Fora do escopo" no design, nem mostrar controles inativos.
- Testes nunca tocam os dados reais: usam `TERMO_RUNTIME_DIR` e `TERMO_DATA_DIR` temporários e encerram só os processos que criaram.
- Um só `target/`; sem builds release fora da tarefa de empacotamento.
- Comandos lentos independentes rodam em paralelo; nenhum teste depende de `sleep` fixo.
- Commits só locais: quem faz o push para o repositório remoto é o usuário.

## Documentação

Feita no Lokke, em `docs/`: specs, planos, ADRs, runbooks, postmortems e boards. Mantenha o frontmatter dos documentos. Para boards, use a skill `lokke-board`.
