---
id: jrgtyzrm
title: "Plano da entrega 2"
status: aprovado
approved_hash: a5e107f4dc8668d9c600a1a94f4a000c7b73c8843365af3c40a0e88684bc4dc1
---

# Plano da entrega 2

**Objetivo:** mostrar qual agent precisa de você sem abrir terminal por terminal.

**Base:** [design da entrega 2](../specs/design-da-entrega-2.md) e [ADR-003](../adrs/003-status-dos-agents-por-plugins-com-hooks.md). Em caso de dúvida, vale o design.

**Arquitetura:** os plugins chamam `termod hook`, que manda um aviso curto ao motor. O motor calcula o status e o publica no evento `session.updated`. O processo principal notifica, e a interface mostra.

## Execução

| Tarefa | Depende de | Pode rodar junto com |
|---|---|---|
| 1. Prova com os agents reais | | |
| 2. Status no motor | 1 | 3 |
| 3. Plugins e instalação | 1 | 2 |
| 4. Lateral e notificações | 2 | |
| 5. Tela Agora | 3 e 4 | |
| 6. Busca e atalhos | 5 | |
| 7. Aviso de foco | 2 | |
| 8. Ponta a ponta e documentação | todas | |

- Cada tarefa vai para um subagent de modelo Opus ou menor, sem skills do superpowers. O orquestrador revisa o diff e roda os testes antes de aceitar.
- Tarefas em paralelo não editam os mesmos arquivos.
- Teste primeiro, depois a implementação. Um commit local por tarefa.

## Regras

- Valem as regras do `CLAUDE.md`, com destaque para texto em pt-BR, código em inglês, nenhuma porta de rede e nenhum `sleep` fixo nos testes.
- Fora da tarefa 1, nada executa o `claude` ou o `codex` reais. Os testes usam agents falsos, com `HOME`, `CLAUDE_CONFIG_DIR` e `CODEX_HOME` temporários.
- Ninguém altera o `~/.claude` ou o `~/.codex` reais durante a implementação. Só a pessoa, clicando em "Ativar" no app.
- Conteúdo do agent nunca vai para o log nem para o disco.

## O que revisar com mais cuidado

- **O hook não pode atrapalhar o agent.** Saída vazia e código 0 em todos os casos: motor parado, JSON inválido, `termod` antigo ou ausente. Hoje, um subcomando desconhecido sai com código 2, que no Claude Code bloqueia a ação.
- **"Precisa de você" não some cedo demais.** O aviso de um subagent não apaga o pedido de outro, e setas ou cliques não contam como resposta.
- **"Precisa de você" não fica preso.** Permissão aceita, negada, interrompida, ou agent encerrado à força.
- **Agent dentro de agent** não troca o status do principal.
- **Servidor compartilhado do Codex** nunca põe status na sessão errada, mesmo quando foi iniciado dentro do Termo e herdou os dados de uma sessão.
- **Aviso de foco** nunca vira texto digitado no shell.

## Contratos

### Dados na sessão

O motor define estas variáveis depois de remover as `TERMO_*` herdadas:

| Variável | Conteúdo |
|---|---|
| `TERMO_HOOK` | Caminho do `termod`, resolvido quando o motor inicia |
| `TERMO_SOCKET` | Endereço do motor |
| `TERMO_SESSION` | Número da sessão |
| `TERMO_SESSION_KEY` | Chave aleatória de 128 bits, em hexadecimal |

Para isso, o número da sessão passa a ser reservado antes de o processo abrir.

### Protocolo

A versão continua 1, porque só há acréscimos. Um motor antigo não envia os campos novos, e a janela os trata como ausentes.

| Mensagem | Conteúdo |
|---|---|
| `agent.report` (não exige `hello`) | `{session, key, agent, pid, event}`; responde `{}`. Chave errada ou sessão inexistente: `not_found` |
| `session.seen` | `{id}`; apaga a bolinha |
| `settings.set` | `{codexOwnProcess: boolean}`; grava e responde com as configurações |
| evento `settings.updated` | `{codexOwnProcess: boolean}` |
| evento `session.attention` | `{id, status}`; sai uma vez quando a sessão passa a `needs`, `done` ou `failed` |

`state` passa a devolver também `settings: {codexOwnProcess: boolean}`, com `true` como padrão.

`Session` ganha dois campos:

```ts
agent?: {
  name: 'claude' | 'codex'
  status: 'needs' | 'working' | 'done' | 'failed' | 'idle'
  since: number          // ms
  detail: string | null  // até 200 caracteres, em uma linha
} | null
unread?: boolean
```

`event`, já reduzido pelo `termod hook`:

```ts
{
  name: string            // nome do hook
  conversation: string    // session_id do agent
  subagent?: string       // agent_id
  tool?: string
  toolUse?: string        // tool_use_id
  input?: string          // hash de tool_input, para casar pedido e resposta
  detail?: string
  notification?: string   // notification_type
  subagents?: number      // rodando, no Stop
  background?: number     // outras tarefas em segundo plano, no Stop
}
```

### Comando dos plugins

```sh
sh -c 'test -z "$TERMO_HOOK" || "$TERMO_HOOK" hook claude 2>/dev/null || true'
```

No Codex, muda só o nome. O comando não contém caminho nem versão, para não pedir nova aprovação a cada atualização do Termo. Prazo de 1 segundo.

Eventos dos dois plugins: `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PermissionRequest`, `SubagentStop`, `Stop` e `Interrupt`. Só no Claude Code: `PostToolUseFailure`, `PermissionDenied`, `Notification` (`permission_prompt`), `Elicitation`, `ElicitationResult` e `StopFailure`.

## Tarefa 1: prova com os agents reais

Confirma a base antes de construir. **Só roda com autorização da pessoa.** Usa `HOME`, `CLAUDE_CONFIG_DIR` e `CODEX_HOME` temporários, sem login e sem enviar pedidos a modelos. O código é descartado.

- [x] Instalar um plugin mínimo a partir de uma pasta local, com `claude plugin` e `codex plugin`, listar e remover. Anotar os arquivos alterados, o formato do `--json` e os manifestos aceitos.
- [x] Conferir que o hook recebe as variáveis `TERMO_*` e que uma variável ausente não gera aviso na tela do agent.
- [x] No Codex, conferir a aprovação em `/hooks` e se ela sobrevive à atualização do `termod`.
- [x] Registrar o resultado na pesquisa da entrega 2. O que exigir login fica para o teste final.

**Resultado:** o Claude Code funciona como planejado. O Codex exige `--no-daemon`, aprovado pela pessoa, com opção para desligar. A aprovação em `/hooks` e os hooks do Codex em execução ficam para o teste final, porque exigem login.

## Tarefa 2: status no motor

**Arquivos:** criar `crates/termod/src/agent.rs` (regras de status, sem entrada e saída) e `crates/termod/src/hook.rs`. Alterar `main.rs`, `lib.rs`, `protocol.rs`, `registry.rs`, `session.rs`, `Cargo.toml` e `tests/`.

**`termod hook <claude|codex>`**
- Lê até 16 MiB de JSON na entrada, reduz ao formato de `event` e envia. Tem 200 ms para conectar, enviar e receber a resposta.
- `pid` é o primeiro processo acima dele que não é um shell. Usa a crate `sysinfo`, só com o recurso `system`.
- Sem as variáveis, ou com qualquer erro, sai com 0 e sem imprimir nada.

**Dono da sessão**
- O primeiro agent a avisar vira dono. Avisos de outro `pid` são ignorados enquanto o dono estiver vivo.
- O mesmo `pid` com outro `conversation`, como em `/clear`, continua sendo o dono.
- O motor verifica a cada 2 segundos se o dono existe, só em sessões com dono. Se sumiu, `agent` volta a `null`.

- O dono precisa estar no terminal da sessão: `getsid(pid)` igual ao processo inicial do PTY. Fora disso, o aviso é descartado. É o que barra o servidor compartilhado do Codex.

**Codex em processo próprio**
- `settings.json` fica na pasta de dados, com a mesma gravação atômica dos projetos. Arquivo inválido vale o padrão.
- Ligado, uma sessão `codex` abre com `exec sh -c`, que confere se `command codex --help` cita `--no-daemon` e só então usa a opção. Sem suporte, abre `codex` puro.
- Ligado, toda sessão recebe a função exportada do bash `BASH_FUNC_codex%%`. Ela acrescenta a opção com a mesma conferência, e só quando o comando abre a tela do Codex: sem argumentos, com o primeiro começando por `-`, com `resume` ou `fork`, ou com um pedido de mais de uma palavra. Não mexe quando já há `--no-daemon` ou `--remote`.
- Desligado, nada disso entra. No Windows, nada muda.

**Pedidos pendentes**
- `PermissionRequest` cria um pedido identificado por subagent, ferramenta e `input`. `PreToolUse` de `AskUserQuestion`, `ExitPlanMode` e `request_user_input` cria uma pergunta identificada por `toolUse`. `Elicitation` também cria uma pergunta.
- `PermissionRequest` das ferramentas de pergunta só conta se o aviso da pergunta se perdeu, para não duplicar.
- `PostToolUse`, `PostToolUseFailure`, `PermissionDenied` e `ElicitationResult` retiram só o pedido correspondente. `SubagentStop` retira os daquele subagent. `UserPromptSubmit`, `Stop`, `StopFailure`, `Interrupt` e `SessionEnd` retiram todos.
- Entrada exatamente igual a Enter, Esc, um dígito ou, no Codex, uma das letras `y a p d n c r` marca como respondida a permissão mais antiga. O status vira `working`, com "Respondido". Perguntas não mudam assim.
- `Notification` de `permission_prompt` reabre a última permissão respondida ou, se não houver, cria uma. Cobre um Enter que não respondeu e a permissão de rede.

**Status**
- Com pedido aberto, `needs`. Sem pedido, vale a tabela do design.
- `Stop` com subagents rodando fica em `working`. Com outras tarefas, `done` e "N tarefas em segundo plano".
- Sessão aberta como agent que sai com código diferente de 0, 129, 130 e 143, sem pedido de encerrar, vira `failed`. Ao sair sem erro, `agent` vira `null`.
- `session.attention` sai na mudança de status e liga `unread`. `session.updated` só sai se algo mudou.

- [x] Testes de `agent.rs` para cada linha acima, incluindo dois subagents com pedidos ao mesmo tempo.
- [x] Testes de `termod hook` contra o binário real: caminho feliz, motor parado, motor que não responde, JSON inválido e variáveis ausentes. Sempre código 0 e saída vazia.
- [x] Testes do servidor: chave errada, `/clear`, agent dentro de agent, dono encerrado à força, e status mantido depois de desconectar e reconectar.
- [x] Teste do servidor compartilhado: um processo separado, com as variáveis de uma sessão, não muda o status dela.
- [x] Testes da função do bash com um `codex` falso, para cada forma de chamar, e com a configuração ligada e desligada.
- [x] Teste de que duas sessões recebem chaves diferentes e nenhuma `TERMO_*` do motor vaza.

## Tarefa 3: plugins e instalação

**Arquivos:** criar `app/src/main/agent-plugins.ts` e o teste. Os canais entram na tarefa 5.

**Interface:**

```ts
type PluginState = 'absent' | 'available' | 'installed' | 'needs-approval' | 'outdated' | 'active'
interface AgentPlugins {
  states(): Promise<Record<'claude' | 'codex', PluginState>>
  install(agent): Promise<Result<void>>
  remove(agent): Promise<Result<void>>
  /** Chamado no primeiro aviso de cada agent. */
  markActive(agent): void
}
```

- Grava os arquivos em `<dados>/agent-plugins/<agent>/`, com um marketplace `termo` e o plugin `termo-status`.
- Usa os comandos `plugin` do próprio agent, pelo shell de login, com argumentos escapados e prazo de 60 segundos. Um marcador separa o resultado do que o shell imprime ao abrir.
- `absent` quando o agent não existe. `outdated` quando a versão instalada difere da que o Termo traz.
- `remove` tira o plugin e o marketplace `termo`, e nada mais.
- `needs-approval` só existe no Codex. Vem de `codex app-server`, com `hooks/list`, quando algum hook do plugin não está `trusted`. O Termo só consulta, nunca aprova.
- A versão do plugin é própria e não acompanha a do Termo. No Codex, qualquer byte diferente pede nova aprovação.
- `active` fica salvo em `<dados>/agents.json` e volta a `available` se o plugin sumir.
- No Windows, `states()` devolve `absent` nesta entrega: o comando do plugin ainda não tem versão testada para ele.

- [x] Testes com `claude` e `codex` falsos, que registram os argumentos: instalar, instalar de novo, atualizar, remover, erro do agent, agent ausente, prazo esgotado e pasta com espaço e aspas.
- [x] Teste do conteúdo exato dos hooks. Se ele mudar, o teste lembra que o Codex pedirá nova aprovação.

## Tarefa 4: lateral e notificações

**Arquivos:** criar `app/src/main/notifications.ts`, `app/src/renderer/src/components/StatusGlyph.tsx`, `app/src/renderer/src/state/attention.ts` e testes. Alterar `shared/protocol.ts`, `shared/api.ts`, `main/index.ts`, `main/ipc.ts`, `preload/index.ts`, `state/store.ts`, `Sidebar.tsx`, `PaneFrame.tsx`, `labels.ts` e `styles.css`.

- `StatusGlyph` segue `GL` e `SL` do protótipo. O círculo girando para com `prefers-reduced-motion`. Todo sinal tem texto para leitor de tela.
- `attention.ts` tem funções puras: sessões de agents, ordem, contagem e próxima que espera.
- A sessão conta como vista quando está em foco no painel, na tela do projeto e com a janela ativa. Nesse caso a interface chama `session.seen` e nem chega a desenhar a bolinha.
- Uma sessão `shell` com `agent` mostra o ícone do agent enquanto ele roda. O título não muda.
- Notificação ao receber `session.attention` com a janela sem foco ou minimizada. Título: "Claude Code precisa de você", "Codex terminou" ou "Claude Code falhou". Corpo: "projeto · sessão".
- A notificação anterior da mesma sessão é fechada. Ver ou encerrar a sessão também fecha.
- Clicar traz a janela e envia o canal `termo:open-session`, que chama `showSession`.

- [x] Testes das funções puras, do store e dos componentes, incluindo motor antigo sem os campos novos.
- [x] Testes de `notifications.ts` com `Notification` falso: com foco não notifica, troca a anterior, clique abre a sessão certa, sessão já encerrada não quebra.
- [x] Conferir screenshots contra o protótipo.

## Tarefa 5: tela Agora

**Arquivos:** criar `app/src/renderer/src/components/Now.tsx`, `AgentSetup.tsx`, `SettingsDialog.tsx` e testes. Alterar `App.tsx`, `Sidebar.tsx`, `store.ts`, `shared/api.ts`, `main/ipc.ts`, `main/index.ts`, `preload/index.ts` e `styles.css`.

- `State` ganha `view: 'project' | 'now'`. O app abre no projeto, como hoje.
- Em Agora, os painéis ficam montados e escondidos, para não reanexar os terminais.
- Lista, ordem e textos seguem o design. O tempo é atualizado uma vez por minuto, só com a tela visível.
- Títulos: "Duas sessões esperam você" e "Nada espera você. Os agents seguem trabalhando." Sem agents: "Nenhum agent aberto."
- O pedido aparece em destaque, com o botão "Abrir para responder". Não há botões de permitir ou negar.
- `AgentSetup` mostra um cartão por agent que não esteja `absent` nem `active`. Antes de ativar, avisa qual pasta será alterada. No Codex, depois de instalar, mostra o passo do `/hooks`.
- Com tudo ativo, os cartões somem.
- O botão "Configurações", no fim da lateral, abre um diálogo com o estado dos avisos de cada agent, a remoção e a opção "Usar um processo próprio para o Codex". O texto da opção diz que, desligada, o Codex fica sem status, e que vale para sessões novas.
- Com a opção desligada, o cartão do Codex não aparece em Agora.

- [x] Testes: ordem, abas "Por estado" e "Por projeto", contador, abrir sessão de outro projeto com foco no terminal, cada estado do cartão, inclusive erro, e ligar e desligar o processo próprio.
- [x] Conferir screenshots em 1440×900 e 900×600 contra o protótipo.

## Tarefa 6: busca e atalhos

**Arquivos:** criar `app/src/renderer/src/components/Search.tsx` e teste. Alterar `keymap.ts`, `App.tsx`, `store.ts` e `styles.css`.

- Ctrl+Shift+K (Cmd+K no macOS) abre a busca. Ctrl+Shift+J (Cmd+J) vai para a próxima sessão que precisa de você, em ciclo, começando pela que espera há mais tempo.
- Encontra sessões, projetos e ações: abrir Agora, nova sessão de cada tipo no projeto atual e adicionar projeto. Ignora acentos e maiúsculas. Sem texto, mostra primeiro o que precisa de você.
- Setas, Enter e Esc. Ao fechar, o foco volta ao terminal.

- [x] Testes dos atalhos nos dois sistemas. Ctrl+K e Ctrl+J continuam indo para o programa.
- [x] Testes da busca, incluindo nenhum resultado e sessão encerrada com a busca aberta.

## Tarefa 7: aviso de foco

**Arquivos:** alterar `crates/termod/src/modes.rs`, `client.rs`, `registry.rs`, `app/src/renderer/src/terminal/session-terminal.ts` e testes.

- O modo 1004 entra no `prelude`. A resposta imediata do xterm.js durante o histórico já é descartada.
- Terminado o histórico, o terminal envia uma vez o foco atual, se o modo estiver ligado.
- Quando o último cliente se desanexa, o motor envia `ESC [ O` ao programa, se ele pediu o modo e ainda roda.

- [x] Testes: reconectar com o modo ligado não digita nada durante o histórico; com o modo desligado, nada é enviado; um segundo cliente ainda anexado evita o aviso.

## Tarefa 8: ponta a ponta e documentação

**Arquivos:** alterar `app/e2e/fixtures.ts`, `app/e2e/termo.spec.ts`, `README.md`, o board e os documentos desta entrega.

- Os agents falsos executam os hooks instalados pelo app, na ordem em que os reais os disparam.

- [x] Cenários: ativar pelo cartão; pedido de permissão em outro projeto aparece na lateral, em Agora e na notificação; clique abre a sessão certa; Enter muda para "Respondido"; agent digitado no Terminal; agent encerrado à força; fechar e reabrir mantém o status; remover preserva os hooks que já existiam.
- [x] Rodar toda a verificação: `cargo fmt --check`, clippy, `cargo test`, `typecheck`, `npm test`, `build` e `test:e2e`.
- [x] Revisão final do diff da entrega por um subagent que não a implementou, e correção do que ela encontrar.
- [x] Atualizar o README e o board, trocar as linhas tracejadas por contínuas, e rodar `lokke check`.

**Teste final, feito pela pessoa no app instalado:** ativar os dois agents, aprovar em `/hooks`, pedir uma permissão e uma pergunta a cada um, e clicar em uma notificação no GNOME.
