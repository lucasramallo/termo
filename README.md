# Termo

Terminal de desktop para trabalhar com agents de código: projetos na lateral, até quatro painéis com terminal, Claude Code ou Codex, e sessões que continuam vivas quando a janela fecha. A janela é feita com Electron, React e xterm.js; o motor, `termod`, é escrito em Rust.

## Requisitos

- Node 24 (a versão está em `.nvmrc`) e npm
- Rust estável, instalado pelo [rustup](https://rustup.rs), e um compilador C (`sudo dnf install gcc` no Fedora)
- Para usar as sessões de agent, os comandos `claude` e `codex` no PATH do seu shell

## Instalar no Fedora

Na raiz do repositório:

```sh
nvm install                      # ou outra forma de ter o Node 24
cd app
npm ci
npm run dist                     # gera o pacote em app/dist/linux-unpacked
cd ..
./scripts/install-local.sh
```

A instalação é só para o seu usuário, sem `sudo`. O Termo aparece no menu de aplicativos e também abre com `~/.local/bin/termo`.

| Caminho | Conteúdo |
| --- | --- |
| `~/.local/share/termo/app` | O programa |
| `~/.local/bin/termo` | Comando para abrir pelo terminal |
| `~/.local/share/applications/local.termo.Termo.desktop` | Entrada do menu |

## Atualizar

Atualize o código e repita `npm ci`, `npm run dist` e `./scripts/install-local.sh`. Depois feche e abra o Termo.

Dá para atualizar com o Termo aberto, mas a janela aberta só passa para a versão nova, e só funciona direito, depois de fechar e abrir de novo. A versão antiga fica no disco até a próxima instalação em que ela já não esteja em uso. O motor em execução também continua sendo o antigo, com as sessões dele, até encerrar.

## Desinstalar

```sh
./scripts/uninstall-local.sh
```

Feche o Termo antes: com a janela aberta, o script avisa e não remove nada. Ele remove só o que o instalador criou. Projetos, layout e log ficam no disco.

## Atalhos

| Ação | Linux | macOS |
| --- | --- | --- |
| Nova sessão | Ctrl+Shift+T | Cmd+T |
| Tirar do painel (a sessão continua) | Ctrl+Shift+W | Cmd+W |
| Focar em um painel ou voltar à grade | Ctrl+Shift+M | Cmd+M |
| Ir para o painel 1 a 4 | Alt+1 a Alt+4 | Cmd+1 a Cmd+4 |
| Copiar a seleção | Ctrl+Shift+C | Cmd+C |
| Colar | Ctrl+Shift+V | Cmd+V |
| Quebra de linha no Claude Code e no Codex | Shift+Enter | Shift+Enter |
| Renomear a sessão selecionada na lateral | F2 | F2 |
| Abrir um link do terminal | Ctrl+clique | Cmd+clique |

## Onde ficam os dados

| | Linux | macOS |
| --- | --- | --- |
| Projetos (`projects.json`) e log do motor (`termod.log`) | `~/.local/share/termo` | `~/Library/Application Support/termo` |
| Disposição dos painéis (`layout.json`) | `~/.config/Termo` | `~/Library/Application Support/Termo` |

No Linux, `XDG_DATA_HOME` e `XDG_CONFIG_HOME` mudam esses lugares. A janela não grava log em arquivo: para ver as mensagens dela, abra pelo terminal com `~/.local/bin/termo`.

## Sessões

- Fechar a janela não encerra nada: o motor continua com as sessões, e ao abrir de novo elas voltam com os últimos 2 MiB de saída de cada uma.
- Sem sessões rodando e sem janela por 60 segundos, o motor se encerra sozinho. A última saída das sessões encerradas some com ele.
- Sair da conta do sistema (logout) ou reiniciar o computador encerra as sessões. Os projetos e a disposição ficam salvos.

## Encerrar o motor à mão

```sh
pkill -x termod
```

Isso encerra todas as sessões. É também a saída quando o Termo avisa que o motor em execução é de outra versão: rode o comando e abra o Termo de novo.

## Desenvolvimento

```sh
cargo build                      # o motor que o app usa em desenvolvimento
cd app
npm ci
npm run dev                      # abre a janela
```

Antes de um commit, na raiz:

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

E em `app/`:

```sh
npm run typecheck
npm test
npm run test:e2e                 # compila e testa o app com o motor, sem abrir janela na tela
```

Os testes de ponta a ponta usam pastas temporárias e programas falsos no lugar de `claude` e `codex`. Para testar o pacote gerado por `npm run dist` (só no Linux), em `app/`:

```sh
TERMO_PACKAGED="$PWD/dist/linux-unpacked/termo" npx playwright test packaged
```

| Caminho | Conteúdo |
| --- | --- |
| `crates/termod` | Motor em Rust |
| `app/src/main` | Processo principal do Electron |
| `app/src/preload` | Ponte entre o processo principal e a interface |
| `app/src/renderer` | Interface em React |
| `app/e2e` | Testes de ponta a ponta |
| `scripts` | Instalação local |
| `docs/` | Specs, planos, decisões (ADRs) e protótipo |

## Limitações conhecidas

- Só foi testado no Fedora. macOS e Windows não foram testados, e não há instalador para eles.
- Leitores de tela não leem a saída dos terminais.
- Em distribuições que restringem namespaces de usuário (Ubuntu 23.10 ou mais novo, por exemplo), o Electron pode não abrir a partir desta instalação.
- O instalador recusa uma pasta pessoal com `%` no caminho.
