---
id: mqhzndep
title: "Plano da entrega 1"
status: aprovado
approved_hash: 1bfa1996ffd9c679312f22118fc7865d50a42d38235d73de5314b70b57bfb263
---

# Plano da entrega 1

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Terminal com projetos, shell e agents reais, até 4 painéis e sessões que sobrevivem ao fechar a janela.

**Architecture:** `termod` (Rust) é dono dos PTYs e escuta em socket local. O processo principal do Electron o inicia e faz a ponte com a interface React + xterm.js por um preload tipado.

**Tech Stack:** Rust estável (tokio, portable-pty 0.9, interprocess 2, serde), Node 24, Electron 45, electron-vite 6, React 19, TypeScript, xterm.js 6, Vitest, Playwright.

**Spec:** `docs/specs/design-da-entrega-1.md`

## Global Constraints

- Node 24 (`.nvmrc`); npm; Rust estável. O shell padrão da máquina usa Node 20: prefixe o PATH com `~/.nvm/versions/node/v24.18.0/bin`.
- Texto da interface em português do Brasil; código, nomes e mensagens de commit em inglês (`feat:`, `fix:`, `test:`, `chore:`).
- Só socket Unix ou named pipe; nenhuma porta de rede. Socket em diretório 0700.
- Electron: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, CSP sem `unsafe-eval`; navegação e janelas novas bloqueadas; links externos só `http:` e `https:`.
- Cores, espaçamentos e textos seguem `docs/prototipo/v2.html`. Não implementar nada da lista "Fora do escopo" do design, nem mostrar controles inativos.
- Testes nunca tocam os dados reais: usam `TERMO_RUNTIME_DIR` e `TERMO_DATA_DIR` temporários, e encerram só os processos que criaram.
- Disco quase cheio (9 GB livres): um só `target/`, `debug = "line-tables-only"` no perfil dev, sem builds release além da Task 7.
- Comandos lentos independentes (clippy, testes Rust, typecheck, Vitest) rodam em paralelo; nenhum teste depende de `sleep` fixo.
- Commits só locais: nada é enviado para um repositório remoto.

## Review Focus

- Reconectar com histórico que contém consultas de terminal (DA1, posição do cursor): a resposta do xterm.js não pode virar texto digitado no shell. Task 6.
- Saída gigante (`yes`, `cat` de arquivo grande): memória limitada e Ctrl+C continua respondendo. Tasks 3 e 6.
- UTF-8 e emoji cortados entre dois blocos de leitura: chegam íntegros. Task 2.
- Colagem grande com quebras de linha: chega inteira, sem executar linha a linha quando o programa ativa bracketed paste. Tasks 2 e 6.
- Duas janelas ou dois inícios simultâneos: um só motor, sem apagar o socket do que está vivo. Task 3.

## Protocolo

Quadro: `[u32 BE tamanho do restante][u8 tipo][payload]`. Tamanho máximo 8 MiB; acima disso a conexão é encerrada.

| Tipo | Direção | Payload |
|---|---|---|
| 0 JSON | ambas | UTF-8 |
| 1 saída | motor para cliente | `u32 BE sessionId`, `u64 BE offset` do primeiro byte, bytes |
| 2 entrada | cliente para motor | `u32 BE sessionId`, bytes |

Pedido `{"id":n,"method":s,"params":{}}`; resposta `{"id":n,"result":x}` ou `{"id":n,"error":{"code":s,"message":s}}`; evento `{"event":s,"data":{}}`.

| Método | Params | Result |
|---|---|---|
| `hello` | `{protocol:1}` | `{protocol:1,version,pid}`; erro `protocol_mismatch` |
| `state` | `{}` | `{projects:Project[],sessions:Session[]}` |
| `project.add` | `{path}` | `Project`; repetido devolve o existente; erro `not_a_directory` |
| `project.remove` | `{id}` | `{}`; erro `project_has_sessions` se houver sessão rodando; remove as encerradas |
| `session.create` | `{projectId,kind,cols,rows}` | `Session`; erros `not_found`, `cwd_missing`, `spawn_failed` |
| `session.rename` | `{id,title}` | `Session` |
| `session.close` | `{id}` | `{}`; encerra o grupo de processos e remove a sessão |
| `session.resize` | `{id,cols,rows}` | `{}` |
| `session.attach` | `{id}` | `{replayStart,replayEnd}`; depois envia o histórico como quadros tipo 1 e segue ao vivo |
| `session.detach` | `{id}` | `{}` |
| `session.ack` | `{id,offset}` | `{}`; `offset` é o fim dos bytes já processados |

Eventos: `project.added`, `project.removed` (`{id}`), `session.created`, `session.updated` (objeto completo) e `session.closed` (`{id}`).

`Project = {id:string,name:string,path:string,color:string}`. `Session = {id:number,projectId:string,kind:"shell"|"claude"|"codex",title:string,cwd:string,status:"running"|"exited",exitCode:number|null,cols:number,rows:number,createdAt:number}` (ms).

Todo método, exceto `hello`, exige `hello` antes (`hello_required`). Id inexistente gera `not_found`; parâmetro inválido, `invalid_params`; método desconhecido, `unknown_method`.

### Task 1: Base do repositório

**Files:** Create `Cargo.toml`, `rust-toolchain.toml`, `crates/termod/{Cargo.toml,src/lib.rs,src/main.rs}`, `app/{package.json,electron.vite.config.ts,tsconfig*.json,vitest.config.ts}`, `app/src/{main/index.ts,main/window.ts,preload/index.ts,renderer/index.html,renderer/src/main.tsx}`, `.nvmrc`, `.editorconfig`, `.gitattributes`, `.github/workflows/ci.yml`, `README.md`, `CLAUDE.md`. Modify `.gitignore`.

**Interfaces:** Produces: `cargo test`, `cargo clippy --all-targets -- -D warnings`, `cargo fmt --check` na raiz; em `app/`, scripts npm `dev`, `build`, `typecheck`, `test`. `termod --version` imprime `termod 0.1.0`.

- [ ] Escrever o teste de integração `prints_version`, que executa o binário e compara a saída exata; ver falhar; implementar.
- [ ] Criar o app com uma janela que mostra "Termo" e as opções de segurança das Global Constraints; teste Vitest sobre `windowOptions()` em `app/src/main/window.ts` confere os três flags.
- [ ] CI com matriz `ubuntu-latest`, `macos-latest`, `windows-latest`; jobs `rust` (fmt, clippy, test) e `app` (npm ci, typecheck, test, build), com cache.
- [ ] README em português: requisitos, instalar, rodar, testar, estrutura. `CLAUDE.md` curto: comandos, constraints acima, docs via Lokke.
- [ ] Rodar todos os comandos e abrir o app uma vez para confirmar que inicia sem erro. Commit.

### Task 2: Protocolo e sessão PTY

**Files:** Create `crates/termod/src/{protocol.rs,history.rs,session.rs}`, `crates/termod/tests/session.rs`.

**Interfaces:** Produces:
- `protocol::Frame { Json(serde_json::Value), Output{session:u32,offset:u64,data:Bytes}, Input{session:u32,data:Bytes} }` e `protocol::FrameCodec`, codec de `tokio_util`; tipos `Project`, `Session`, `SessionKind`, `SessionStatus`.
- `history::History::new(cap)`, `push(&[u8])`, `start()->u64`, `end()->u64`, `read_from(offset, max)->(u64, Bytes)`.
- `session::PtySession::spawn(SpawnSpec)->Result<Arc<PtySession>>`, `write(Bytes)`, `resize(cols,rows)`, `kill()`, `set_paused(bool)`, `subscribe()->watch::Receiver<SessionTick>`, `read_from(offset,max)`. `SessionTick { end:u64, status, exit_code }`. A saída vive só em `History`; assinantes leem dela por offset.
- `session::command_for(kind, &Env)->CommandSpec`.

Regras: histórico de 2 MiB. Unix: shell é `$SHELL` (reserva `/bin/bash`) com `-l`; agents são `$SHELL -l -i -c "exec claude"` ou `"exec codex"`. Windows: `pwsh.exe` ou `powershell.exe -NoLogo`; agents por `cmd.exe /c claude` ou `codex`. Ambiente: `TERM=xterm-256color`, `COLORTERM=truecolor`, `TERM_PROGRAM=termo`; remover `ELECTRON_RUN_AS_NODE`, `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` e variáveis `TERMO_*`. Leitura e escrita em threads próprias; a escrita nunca bloqueia quem chama. `kill()` envia SIGHUP ao grupo e SIGKILL após 2 s.

- [ ] Testes do codec: ida e volta dos três tipos, quadro recebido byte a byte, tamanho acima de 8 MiB vira erro, tipo desconhecido vira erro.
- [ ] Testes de `History`: descarta o começo ao passar do limite; offsets nunca voltam; `read_from` antes de `start()` devolve a partir de `start()`.
- [ ] Testes de `command_for` para cada kind e das variáveis removidas.
- [ ] Testes de sessão com shell real: eco de `olá 🚀` íntegro byte a byte; `stty size` após `resize(100,30)` mostra `30 100`; `exit 3` gera status `exited` e código 3; colagem de 256 KiB com o tty em modo raw sem eco chega completa; `kill()` encerra também um `sleep` filho; `set_paused(true)` faz `end` parar de crescer sob `yes`.
- [ ] Implementar até passar, clippy limpo. Commit.

### Task 3: Servidor do motor

**Files:** Create `crates/termod/src/{paths.rs,store.rs,registry.rs,server.rs,client.rs}`, `crates/termod/tests/server.rs`. Modify `main.rs`, `lib.rs`.

**Interfaces:** Consumes: Task 2. Produces: binário `termod serve` com todo o Protocolo; `paths::endpoint()`; escreve `ready` em stdout quando aceita conexões.

Caminhos: `TERMO_RUNTIME_DIR`, senão `$XDG_RUNTIME_DIR/termo`, senão `<tmp>/termo-<uid>`; socket `termod.sock`, trava `termod.lock`. Windows: pipe `\\.\pipe\termo-<usuário>`, com sufixo de hash quando `TERMO_RUNTIME_DIR` existe. Dados: `TERMO_DATA_DIR`, senão diretório de dados do sistema + `termo`; `projects.json` gravado por arquivo temporário e rename; arquivo inválido é renomeado para `projects.json.corrupt-<ms>`, e o motor começa vazio. Log em `<dados>/termod.log`, truncado ao passar de 5 MiB no início, sem conteúdo de terminal.

Regras: trava exclusiva decide o motor único; o segundo processo sai com código 0 sem tocar no socket. Controle de fluxo por cliente e sessão: no máximo 1 MiB enviado sem `ack`; leitura do PTY pausada enquanto algum cliente anexado estiver no limite; sem clientes, lê sempre. Se o histórico descartar bytes ainda não enviados, o próximo quadro sai com offset maior. Sessão que termina continua listada como `exited` até `session.close`. Encerramento ocioso: 60 s sem clientes e sem sessões `running`; `TERMO_IDLE_MS` muda o prazo em testes. SIGTERM encerra as sessões. Títulos iniciais: `shell`, `Claude Code`, `Codex`; `session.rename` apara espaços e aceita de 1 a 80 caracteres (`invalid_params`). Cores de projeto, em ciclo: `#4f9dff #9a78ff #35cfae #ff78b4 #cbd65c #dfe3ea #7f96bd`.

- [ ] Testes de integração contra o binário real em diretórios temporários: cada método e cada código de erro da tabela.
- [ ] Teste `session_survives_disconnect`: conectar, criar shell, desconectar, reconectar, anexar, ver a saída anterior e digitar de novo.
- [ ] Teste `flood_respects_ack_window`: com `yes` e sem ack, recebe no máximo 1 MiB mais um quadro; após ack volta a receber; Ctrl+C (`0x03`) encerra o `yes`.
- [ ] Testes `second_daemon_exits`, `stale_socket_is_replaced`, `idle_exit`, `corrupt_store_is_preserved`, `runtime_dir_is_0700` (Unix), `two_clients_receive_events`.
- [ ] Implementar até passar, clippy limpo. Commit.

### Task 4: Ponte do Electron

**Files:** Create `app/src/shared/{protocol.ts,api.ts}`, `app/src/main/{frames.ts,daemon-client.ts,daemon-process.ts,ipc.ts,layout-store.ts}`, `app/src/main/*.test.ts`. Modify `app/src/main/index.ts`, `app/src/preload/index.ts`.

**Interfaces:** Consumes: Protocolo e `termod serve`. Produces `window.termo: TermoApi`:

```ts
type Result<T> = { ok: true; value: T } | { ok: false; code: string; message: string }
interface TermoApi {
  platform: NodeJS.Platform
  state(): Promise<Result<{ projects: Project[]; sessions: Session[] }>>
  addProject(): Promise<Result<Project | null>>            // abre o seletor de pasta; null se cancelar
  removeProject(id: string): Promise<Result<void>>
  createSession(p: { projectId: string; kind: SessionKind; cols: number; rows: number }): Promise<Result<Session>>
  renameSession(id: number, title: string): Promise<Result<Session>>
  closeSession(id: number): Promise<Result<void>>
  resize(id: number, cols: number, rows: number): void
  attach(id: number): Promise<Result<{ replayStart: number; replayEnd: number }>>
  detach(id: number): void
  ack(id: number, offset: number): void
  input(id: number, data: string | Uint8Array): void
  loadLayout(): Promise<Layout | null>
  saveLayout(layout: Layout): void
  copy(text: string): void
  paste(): Promise<string>
  openLink(url: string): void
  restartDaemon(): Promise<Result<void>>
  onEvent(cb: (e: DaemonEvent) => void): () => void
  onOutput(cb: (id: number, offset: number, data: Uint8Array) => void): () => void
  onConnection(cb: (s: "connecting" | "connected" | "lost") => void): () => void
}
interface Layout { version: 1; projectId: string | null; open: string[]; panes: Record<string, number[]>; split: number }
```

Regras: binário em `TERMO_DAEMON_BIN`, senão `target/debug/termod` em desenvolvimento, senão `resourcesPath/bin/termod`. Inicia com `detached: true`, stdio desligado do Electron e `unref()`; tenta conectar por até 5 s. Uma instância do app por diretório de dados: a segunda foca a janela existente. `protocol_mismatch` vira erro com texto "O motor em execução é de outra versão. Encerre as sessões e reinicie o motor." `lost` não reinicia sozinho. IPC valida tipos dos argumentos e o frame de origem. Layout em `TERMO_DATA_DIR` ou `userData`, em `layout.json`, com gravação atômica; inválido devolve null.

- [ ] Testes de `frames.ts`: mesmos casos do codec Rust, incluindo offset acima de 2^32.
- [ ] Testes de `DaemonClient` contra o binário real: hello, pedido e resposta, evento, quadro de saída, pedidos pendentes rejeitados com `connection_lost` ao cair.
- [ ] Teste de `ensureDaemon()`: inicia quando não há, reutiliza o existente (mesmo pid), e o motor sobrevive ao processo que o iniciou.
- [ ] Testes de layout e de `openLink` recusando `file:` e `javascript:`.
- [ ] Implementar até passar, typecheck limpo. Commit.

### Task 5: Interface, sem os terminais

**Files:** Create em `app/src/renderer/src/`: `state/{store.ts,panes.ts}`, `components/{Sidebar,TopBar,PaneGrid,PaneFrame,NewSessionDialog,ConfirmDialog,ConnectionBanner,Toast,Icon}.tsx`, `App.tsx`, `styles.css`, testes ao lado. Modify `main.tsx`.

**Interfaces:** Consumes: `window.termo`. Produces: `PaneGrid({renderTerminal:(s:Session, focused:boolean)=>ReactNode})`; `panes.ts` com funções puras `showSession(panes,id,focused)`, `hideSession(panes,id)`, `swapPanes(panes,a,b)`, `gridAreas(n)`, `clampSplit(x)`, `pruneLayout(layout,state)`; `useStore()`.

Regras, do protótipo: até 4 painéis, e o 5º substitui o focado; áreas de grade de `V2` para 3 e 4 painéis; `split` entre 0.22 e 0.78, padrão 0.56, com setas em passos de 0.03; arrastar a barra do painel troca posições. Lateral: projetos com seta de abrir, sessões com ícone por tipo e estado encerrado, botões "Adicionar projeto" e "Nova sessão", e remover projeto. Diálogo "Nova sessão": Claude Code, Codex, Shell e o projeto. Vazios: "Adicione uma pasta para começar." e "Nenhuma sessão no painel. Clique em uma na lateral ou abra outra." Encerrar sessão rodando pede confirmação: "Encerrar <título>? O processo será finalizado."; botões "Encerrar" e "Cancelar". Banner: "O motor parou. As sessões abertas foram perdidas." com "Reiniciar motor". Fontes Geist e Geist Mono empacotadas via `@fontsource`. Tudo navegável por teclado, com foco visível, diálogos `<dialog>` e `prefers-reduced-motion`.

- [ ] Testes de `panes.ts` para cada regra acima, incluindo ids de sessões inexistentes removidos por `pruneLayout`.
- [ ] Testes de componentes com `window.termo` falso: adicionar projeto, criar sessão, renomear por duplo clique, tirar do painel não chama `closeSession`, encerrar pede confirmação, erro do motor vira toast com a mensagem, banner em `lost`.
- [ ] Implementar até passar. Conferir screenshots do app em 1440×900 e 900×600 contra o protótipo. Commit.

### Task 6: Terminais

**Files:** Create em `app/src/renderer/src/terminal/`: `TerminalView.tsx`, `output-stream.ts`, `keymap.ts`, `theme.ts`, testes ao lado. Modify `App.tsx`.

**Interfaces:** Consumes: `renderTerminal` da Task 5, `TermoApi`. Produces: `TerminalView({session,focused})`; `keymap(e, platform, hasSelection): Action | null`.

Regras: xterm 6 com fit, webgl (descartado em `onContextLoss`), unicode11 e web-links; fonte Geist Mono 12.5 px; `scrollback` 10000. Anexar só depois do primeiro fit. Durante o histórico (até `replayEnd` ser processado pelo callback de `write`), descartar `onData` e `onBinary`; ao terminar, forçar repintura com resize para `rows-1` e de volta. Ack a cada 128 KiB processados pelo callback de `write`. Quadro com offset maior que o esperado: `reset()` e continuar; offset repetido: descartar a parte já vista. Resize agrupado em 50 ms, ignorando tamanho zero.

Atalhos (Ctrl+Shift; no macOS, Cmd): C copiar, V colar, T nova sessão, W tirar do painel, M focar em uma ou voltar. Alt+1..4 (macOS Cmd+1..4) foca o painel. Shift+Enter envia ESC seguido de CR em `claude` e `codex`. Ctrl+C sem Shift sempre vai ao programa. Colar usa `terminal.paste`, que respeita bracketed paste.

- [ ] Testes de `output-stream.ts`: `ignores_input_during_replay`, `resets_on_gap`, `drops_overlap`, `acks_every_128k`, `acks_final_replay`.
- [ ] Testes de `keymap` para cada atalho em Linux e macOS, e para teclas que devem passar (Ctrl+C, Ctrl+W, Ctrl+R, Alt+B).
- [ ] Implementar até passar; conferir no app real shell, `claude` e `codex` abrindo, sem enviar mensagens aos agents. Commit.

### Task 7: Ponta a ponta e uso no Fedora

**Files:** Create `app/e2e/{fixtures.ts,termo.spec.ts}`, `app/playwright.config.ts`, `app/electron-builder.yml`, `app/build/icon.svg`, `scripts/{install-local.sh,uninstall-local.sh}`. Modify `app/package.json`, `ci.yml`, `README.md`.

**Interfaces:** Consumes: tudo. Produces: `npm run test:e2e`, `npm run dist` (diretório desempacotado com `termod` release em `resources/bin`), `scripts/install-local.sh`.

- [ ] E2E no app construído, com motor e dados temporários: criar shell e ver a saída; fechar o app, reabrir e ver a mesma sessão com o histórico e nenhum texto extra digitado; 4 painéis e o 5º substituindo; `seq 1 300000` termina e mostra `300000`; colar várias linhas; motor morto mostra o banner e reiniciar funciona; layout restaurado.
- [ ] E2E sem abrir janelas na frente da pessoa (`--ozone-platform=headless` no Linux ou janela oculta); no CI Linux, `xvfb-run`.
- [ ] `install-local.sh` copia o diretório desempacotado para `~/.local/share/termo/app`, cria `~/.local/bin/termo` e a entrada `.desktop`; aceita `PREFIX` para teste; avisa sem apagar quando o destino não é uma instalação do Termo. Atualizar não pode quebrar o motor em execução. `uninstall-local.sh` remove só esses arquivos e preserva os dados.
- [ ] Testar os scripts com `PREFIX` temporário. Não instalar na conta real da pessoa.
- [ ] README final com instalação, atalhos, onde ficam os dados e como encerrar o motor. Commit.

## Mudanças durante a implementação

Onde esta seção difere do texto acima, vale o que está aqui.

- **Protocolo:** a resposta de `session.attach` ganhou `prelude`, com os modos do terminal que valiam no começo do histórico. O evento `session.skipped` (`{id, offset, prelude}`) avisa quando parte da saída foi pulada. Nenhum dos dois conta nos offsets.
- **Erros:** existe também o código `internal`, para falhas ao salvar um projeto ou redimensionar.
- **Conexão no Windows:** usa tokio com `windows-sys` no lugar de `interprocess`, para limitar o acesso ao próprio usuário.
- **Início no Linux:** o motor roda em um escopo próprio do systemd, separado do app. Sem suporte do systemd, inicia direto.
- **Fim da sessão do usuário:** sair da conta no Fedora também encerra as sessões do Termo.
- **Processo que se suspende:** se o programa principal de uma sessão parar a si mesmo, como com Ctrl+Z em um agent, o motor o retoma.
