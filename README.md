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

Dá para atualizar com o Termo aberto, mas a janela aberta só passa para a versão nova, e só funciona direito, depois de fechar e abrir de novo. A versão antiga fica no disco até a próxima instalação em que ela já não esteja em uso. O motor em execução também continua sendo o antigo, com as sessões dele, até encerrar. Vindo de uma versão sem [áreas](#áreas), elas só aparecem depois que o motor reinicia, o que encerra as sessões: veja [Encerrar o motor à mão](#encerrar-o-motor-à-mão).

## Desinstalar

```sh
./scripts/uninstall-local.sh
```

Feche o Termo antes: com a janela aberta, o script avisa e não remove nada. Ele remove só o que o instalador criou. Projetos, layout e log ficam no disco.

## Atalhos

O botão de teclado, no rodapé da lateral, abre esta lista no Termo, com um filtro por nome ou tecla.

| Ação | Linux e Windows | macOS |
| --- | --- | --- |
| Nova sessão | Ctrl+Shift+T | Cmd+T |
| Abrir Terminal, Claude Code ou Codex no projeto atual | Ctrl+Shift+1, 2 ou 3 | Cmd+Option+1, 2 ou 3 |
| Ir para a próxima sessão que precisa de você | Ctrl+Shift+J | Cmd+J |
| Voltar à última sessão | Ctrl+Shift+O | Cmd+Shift+O |
| Próxima sessão do projeto | Ctrl+Tab | Ctrl+Tab |
| Sessão anterior do projeto | Ctrl+Shift+Tab | Ctrl+Shift+Tab |
| Renomear a sessão em foco | Ctrl+Shift+R | Cmd+Shift+R |
| Renomear a sessão selecionada na lateral | F2 | F2 |
| Encerrar a sessão em foco | Ctrl+Shift+Q | Cmd+Shift+W |
| Ir para o painel ao lado | Ctrl+Shift+setas | Cmd+Option+setas |
| Ir para o painel 1 a 4 | Alt+1 a Alt+4 | Cmd+1 a Cmd+4 |
| Focar em um painel ou voltar à grade | Ctrl+Shift+M | Cmd+M |
| Tirar do painel (a sessão continua) | Ctrl+Shift+W | Cmd+W |
| Projeto anterior | Ctrl+Shift+PageUp | Cmd+Shift+↑ |
| Próximo projeto | Ctrl+Shift+PageDown | Cmd+Shift+↓ |
| Trocar de área | Ctrl+Shift+S | Cmd+Shift+S |
| Abrir Agora ou voltar ao projeto | Ctrl+Shift+A | Cmd+Shift+A |
| Copiar a seleção | Ctrl+Shift+C | Cmd+C |
| Colar | Ctrl+Shift+V | Cmd+V |
| Quebra de linha no Claude Code e no Codex | Shift+Enter | Shift+Enter |
| Abrir um link do terminal | Ctrl+clique | Cmd+clique |
| Buscar sessão, projeto ou ação | Ctrl+Shift+K | Cmd+K |
| Abrir Configurações | Ctrl+Shift+, | Cmd+, |
| Abrir os atalhos do teclado | Ctrl+Shift+/ | Cmd+/ |

Encerrar pergunta antes se a sessão ainda roda. No Linux e no Windows, as combinações com Ctrl+Shift desta lista ficam com o Termo e não chegam ao programa do terminal; as mesmas letras só com Ctrl, como Ctrl+R, chegam.

## Áreas

Uma área separa projetos, como os do trabalho e os pessoais. Com pelo menos um projeto, o topo da lateral mostra a área escolhida. Clique nele para trocar de área, criar uma em "Nova área" ou editar uma pelo lápis. Para mover um só projeto, clique nele com o botão direito.

- Com uma área escolhida, a lateral e a tela **Agora** mostram só os projetos dela, e um projeto novo entra nela. Projetos sem área aparecem em "Todas as áreas".
- Os avisos, o número ao lado de Agora, a busca e o atalho para a próxima sessão que precisa de você valem para todas as áreas. Abrir algo de outra área troca a área escolhida.
- Cada projeto fica em uma só área. Excluir uma área não remove os projetos dela.

## Status dos agents

O Termo mostra quando o Claude Code ou o Codex precisa de você, trabalha, termina ou falha. O status vem do próprio agent, por um plugin que você ativa na tela **Agora** ou em **Configurações**. Funciona também com `claude` ou `codex` digitado em um Terminal do Termo.

- **Claude Code:** clique em "Ativar" e abra uma sessão nova.
- **Codex:** clique em "Ativar", abra o Codex, digite `/hooks` e aprove os avisos do Termo. O status aparece a partir do primeiro pedido.

Ativar altera `~/.claude` ou `~/.codex`, pelos comandos de plugin do próprio agent. "Remover", em Configurações, desfaz a instalação e mantém seus outros plugins e hooks. Remova os avisos antes de desinstalar o Termo.

Dentro do Termo, o Codex roda com `--no-daemon`: sem isso, ele usa um servidor compartilhado com os outros terminais, e o status poderia ir para a sessão errada. Dá para desligar em Configurações, mas o Codex fica sem status.

O status não aparece dentro do `tmux`, no Windows, nem com `codex` digitado em um shell que não seja o bash.

## Onde ficam os dados

| | Linux | macOS |
| --- | --- | --- |
| Projetos e suas áreas (`projects.json`), configurações (`settings.json`) e log do motor (`termod.log`) | `~/.local/share/termo` | `~/Library/Application Support/termo` |
| Disposição dos painéis e área escolhida (`layout.json`) e plugins de status (`agent-plugins`) | `~/.config/Termo` | `~/Library/Application Support/Termo` |

No Linux, `XDG_DATA_HOME` e `XDG_CONFIG_HOME` mudam esses lugares. A janela não grava log em arquivo: para ver as mensagens dela, abra pelo terminal com `~/.local/bin/termo`.

## Sessões

- Fechar a janela não encerra nada: o motor continua com as sessões, e ao abrir de novo elas voltam com os últimos 2 MiB de saída de cada uma.
- Ao sair do Claude Code ou do Codex, o painel vira um terminal comum na pasta do projeto. Para fechar a sessão, use o X, o atalho de encerrar ou `exit`.
- Sem sessões rodando e sem janela por 60 segundos, o motor se encerra sozinho. A última saída das sessões encerradas some com ele.
- Sair da conta do sistema (logout) ou reiniciar o computador encerra as sessões. Os projetos, as áreas e a disposição ficam salvos.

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
