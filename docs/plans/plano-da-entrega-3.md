---
id: zf87j35d
title: "Plano da entrega 3"
status: rascunho
---

# Plano da entrega 3

**Objetivo:** separar os projetos por área e permitir que abrir, trocar e fechar sessões seja feito pelo teclado.

**Base:** [design da entrega 3](../specs/design-da-entrega-3.md). Em caso de dúvida, vale o design.

**Arquitetura:** uma lista única descreve cada atalho. Dela saem as teclas, o dicionário, as dicas dos botões e as teclas mostradas na busca. A área é um campo do projeto, gravado pelo motor. A área escolhida fica no layout da janela.

## Ponto de partida

- Branch `entrega-3`, criada a partir da `entrega-2`. Só commits locais, sem push e sem merge.
- A implementação começou em 27/12/2026, a pedido da pessoa, com o design e este plano ainda em rascunho no Lokke.
- A entrega 2 está em teste no uso diário. Uma correção dela que surgir no caminho vai em commit próprio.

## Execução

| Tarefa | Depende de | Pode rodar junto com |
|---|---|---|
| 1. Conferência das teclas | | 2 |
| 2. Áreas no motor | | 1, 3 e 4 |
| 3. Lista única e atalhos novos | 1 | 2 |
| 4. Dicionário de atalhos | 3 | 2 |
| 5. Áreas na janela | 2 e 4 | |
| 6. Ponta a ponta e documentação | todas | |

- Cada tarefa vai para um subagent de modelo Opus ou menor, sem skills do superpowers. O orquestrador revisa o diff e roda os testes antes de aceitar.
- Tarefas em paralelo não editam os mesmos arquivos. A tarefa 2 fica só em `crates/termod`; o lado TypeScript do protocolo é da tarefa 5.
- Teste primeiro, depois a implementação. Um commit local por tarefa.

## Regras

- Valem as regras do `CLAUDE.md`, com destaque para texto em pt-BR, código em inglês, nenhuma porta de rede e nenhum `sleep` fixo nos testes.
- Nada executa o `claude` ou o `codex` reais, nem toca nos dados reais do Termo ou no motor em uso.
- Nenhuma dependência nova.

## O que revisar com mais cuidado

- **Teclas que não são do Termo chegam ao programa.** Vale para as mesmas letras sem Shift, para AltGr e para métodos de entrada.
- **Encerrar pergunta antes.** Ctrl+Shift+Q nunca fecha uma sessão que ainda roda sem confirmação, nem com a tecla repetindo.
- **Nenhum agent escondido.** Uma área escolhida não filtra notificações, avisos, Ctrl+Shift+J, a busca nem o número ao lado de Agora.
- **Nenhum projeto perdido.** Um `projects.json` da versão anterior abre com todos os projetos, sem área. Falha ao gravar não muda nada na memória.
- **Motor antigo com janela nova.** Os atalhos funcionam, e o seletor não aparece.

## Contratos

### Lista de atalhos

`app/src/renderer/src/state/shortcuts.ts`:

```ts
interface Shortcut {
  id: string
  group: 'sessions' | 'panes' | 'projects' | 'terminal' | 'general'
  label: string                               // em pt-BR
  keys: { other: string[]; mac: string[] }    // uma entrada por combinação, como 'Ctrl+Shift+T'
  action?: Action['type']                     // ausente no que não passa pelo keymap, como Ctrl+clique
}
```

`keysOf(id, platform)` devolve o texto para as dicas, e `ariaKeysOf(id, platform)`, o valor de `aria-keyshortcuts`. `keymap.ts` continua decidindo o que cada tecla faz. Um teste percorre a lista, simula cada combinação e confere que o `keymap` devolve a ação dela, nos dois sistemas. Outro confere que toda ação do `keymap` está na lista.

### Ações novas

| Ação | Tecla no Linux e no Windows | Funciona em Agora |
|---|---|---|
| `shortcuts` | Ctrl+Shift+/ | sim |
| `create-session` (`kind`) | Ctrl+Shift+1, 2, 3 | sim |
| `close-session` | Ctrl+Shift+Q | não |
| `rename-session` | Ctrl+Shift+R | não |
| `cycle-session` (`step`) | Ctrl+Tab, Ctrl+Shift+Tab | não |
| `last-session` | Ctrl+Shift+O | sim |
| `focus-toward` (`direction`) | Ctrl+Shift+setas | não |
| `cycle-project` (`step`) | Ctrl+Shift+PageUp, PageDown | sim |
| `toggle-now` | Ctrl+Shift+A | sim |
| `areas` | Ctrl+Shift+S | sim |
| `settings` | Ctrl+Shift+, | sim |

As teclas do macOS estão no design. Números e vírgula valem pela posição (`code`). A barra vale pelo caractere (`/` ou `?`), porque muda de lugar no teclado ABNT2.

### Protocolo

A versão continua 1, porque só há acréscimos.

| Mensagem | Conteúdo |
|---|---|
| `project.add` | ganha `area?: string`; vale só para um projeto novo |
| `area.set` | `{name, previous?, projects: string[]}`; responde `{projects}` |
| evento `projects.updated` | `{projects}`, a lista completa, em um só evento |

`Project` ganha `area: string | null`. Um motor antigo não envia o campo, e é assim que a janela sabe que não há áreas.

`area.set` faz tudo em uma gravação:

- Os projetos da lista passam para `name`.
- Os que estavam em `previous`, ou em `name`, e não estão na lista ficam sem área.
- `previous` serve para renomear. Lista vazia exclui a área.
- O nome é aparado, tem de 1 a 40 caracteres e fica em uma linha.
- Nome igual ao de outra área, sem diferenciar maiúsculas: `area_exists`, com texto para a pessoa. Mudar só as maiúsculas da própria área é permitido.
- Projeto inexistente: `not_found`, e nada muda.

### Layout da janela

`Layout` ganha dois campos opcionais, para um `layout.json` antigo continuar válido:

```ts
area?: string | null                      // null ou ausente: todas
areaProjects?: Record<string, string>     // último projeto usado em cada área
```

`isLayout` valida os dois, e `pruneLayout` tira o que não existe mais.

## Tarefa 1: conferência das teclas

Confirma que as teclas novas não são usadas pelos agents.

- [x] Ler as teclas padrão do Claude Code na documentação oficial e as do Codex no código-fonte ou na documentação oficial, sem executar nenhum dos dois.
- [x] Conferir se o xterm.js entrega Ctrl+Tab, Ctrl+Shift+PageUp e Ctrl+Shift+setas ao `keymap` antes de tratá-las, no Electron em uso.
- [x] Registrar aqui a fonte e o resultado. Havendo conflito, trocar a tecla no design e avisar a pessoa antes da tarefa 3.

**Resultado, em 27/12/2026:** nenhuma tecla do design muda.

- **Claude Code:** nenhuma combinação nova aparece nas páginas [keybindings](https://code.claude.com/docs/en/keybindings) e [interactive mode](https://code.claude.com/docs/en/interactive-mode).
- **Codex:** lido no [código-fonte](https://github.com/openai/codex/tree/rust-v0.180.0/codex-rs/tui/src), versão 0.180.0, sem executar.
  - Ctrl+Shift+A é um segundo atalho para abrir a aprovação em tela cheia. O principal, Ctrl+A, continua chegando ao Codex, e o xterm.js já não enviava nada com Ctrl+Shift+A. Por isso a tecla fica.
  - Ctrl+Shift+PageUp e PageDown são só a última alternativa para paginar perguntas, usada se as outras teclas estiverem ocupadas.
- **Entrega ao `keymap`:** no Electron 45.8.2 com xterm.js 6.0.0, no Linux, todas chegam antes de o xterm.js tratá-las. O teste usou teclas simuladas. Falta conferir teclado físico ABNT2, Windows e macOS.
- **macOS:** o menu padrão do Electron usa Cmd+Shift+R para recarregar a janela. A tarefa 3 tira esse item do menu.

## Tarefa 2: áreas no motor

**Arquivos:** alterar `crates/termod/src/protocol.rs`, `registry.rs`, `store.rs` e `tests/server.rs`.

- `area` com `serde(default)` ao ler, e sempre presente ao enviar.
- `area.set` usa a trava `saving`, como os projetos: grava primeiro, depois troca na memória, avisa e responde.
- O `projects.json` continua no formato 1. Um motor antigo que o leia ignora a área, e a perde se gravar de novo.

- [x] Testes: arquivo antigo; criar, renomear, trocar projetos e excluir; mover de uma área para outra; nome repetido, vazio e longo demais; projeto inexistente; falha ao gravar; um só evento por mudança; áreas mantidas depois de reiniciar o motor.
- [x] `project.add` com área em projeto novo, e em um que já existe, que mantém a dele.

## Tarefa 3: lista única e atalhos novos

**Arquivos:** criar `state/shortcuts.ts` e teste. Alterar `terminal/keymap.ts`, `App.tsx`, `state/store.ts`, `state/panes.ts`, `components/PaneFrame.tsx`, `Sidebar.tsx`, `Search.tsx`, `state/search.ts` e testes.

- `create-session` abre direto no projeto atual. Sem projeto, mostra o aviso que já existe.
- `cycle-session` segue a ordem da lateral no projeto atual, traz para o painel a sessão que estiver fora dele e dá a volta.
- `last-session`: o store guarda, só na memória, a ordem de uso das sessões focadas. Sessões fechadas são puladas. Vinda de Agora, a tecla volta à última sessão. Sem outra sessão, nada acontece.
- `focus-toward`: função pura em `panes.ts`, sobre as posições de `gridAreas`. Sem painel naquele lado, nada acontece. Do painel alto à esquerda, com três painéis, a direita leva ao de cima.
- `rename-session` abre o campo no título do painel, por um pedido no store, como já é feito com o foco.
- `toggle-now` volta ao projeto e devolve o foco ao terminal.
- `cycle-project` segue a ordem da lateral. A tarefa 5 a limita à área.
- A ação `areas` só entra na tarefa 5, com a tecla e o item da lista.
- A busca mostra a tecla à direita das ações que têm uma, e os botões, na dica. Os textos de tecla escritos à mão saem do código.

- [x] Testes do `keymap` nos dois sistemas, com teclado ABNT2, Caps Lock, AltGr e método de entrada. As combinações sem Shift continuam indo para o programa.
- [x] Testes de cada ação: em Agora, com diálogo ou menu aberto, com a tecla repetindo, sem projeto, com uma só sessão e com a grade ampliada.

## Tarefa 4: dicionário de atalhos

**Arquivos:** criar `components/ShortcutsDialog.tsx` e teste. Alterar `App.tsx`, `Sidebar.tsx`, `Icon.tsx`, `store.ts` e `styles.css`.

- O botão com ícone de teclado fica no rodapé da lateral, à direita de Configurações, com nome acessível "Atalhos do teclado".
- A janela usa o `Modal` e o visual da busca, com o foco no filtro. O filtro ignora acentos e maiúsculas e procura no nome e nas teclas.
- Grupos sem resultado somem. Sem nenhum resultado, a janela diz isso.
- As teclas aparecem em `kbd`. A lista rola pelo teclado.
- "Atalhos do teclado" também entra nas ações da busca.

- [x] Testes: abrir pelo botão, pela tecla e pela busca; filtrar por nome e por tecla; teclas certas em cada sistema; Esc devolve o foco ao terminal, ou ao botão, se foi ele que abriu a janela.
- [x] Conferir capturas de tela em 1440×900 e 800×480, o menor tamanho da janela.

## Tarefa 5: áreas na janela

**Arquivos:** criar `components/AreaSelector.tsx`, `components/AreaDialog.tsx`, `state/areas.ts` e testes. Alterar `shared/protocol.ts`, `shared/api.ts`, `preload/index.ts`, `main/ipc.ts`, `main/layout-store.ts`, `main/daemon-link.ts`, `main/notifications.ts`, `store.ts`, `panes.ts`, `Sidebar.tsx`, `Now.tsx`, `App.tsx`, `shortcuts.ts`, `keymap.ts` e `styles.css`.

- `state/areas.ts`, sem interface: lista de áreas em ordem alfabética com a contagem, projetos visíveis e sessões que esperam fora da área.
- O seletor toma o lugar do nome "Termo" quando há projetos e o motor conhece áreas. Segue o protótipo, e fica fora da região que arrasta a janela.
- `AreaDialog` cria e edita: nome, projetos com caixas de marcar e, ao lado, a área de onde cada um sai. Erros do motor aparecem na janela, sem fechar.
- Criar uma área com o nome de outra é recusado na própria janela, sem diferenciar maiúsculas. Sem `previous`, o motor trata um nome idêntico como edição e trocaria os projetos da área que já existe.
- Excluir pede confirmação, dizendo que os projetos continuam.
- O botão direito em um projeto abre "Mover para área", com as áreas, "Nenhuma" e "Nova área", que já traz o projeto marcado.
- `selectProject` troca o seletor quando o projeto é de fora, para a área dele ou para "Todas as áreas". É o caminho comum da busca, dos avisos, das notificações e do Ctrl+Shift+J.
- Escolher uma área abre o último projeto usado nela ou, se não houver, o primeiro. Se a tela for Agora, continua em Agora.
- Agora filtra pela área. O número da lateral conta todas, e a linha "1 sessão espera você em outra área" tem o botão "Ver todas".
- Um projeto adicionado com uma área escolhida entra nela.
- Se a área escolhida deixar de existir, o seletor volta a "Todas as áreas". Se for renomeada, acompanha o nome.
- Ctrl+Shift+PageUp e PageDown passam a seguir os projetos visíveis.

- [x] Testes: cada regra acima, `layout.json` antigo, motor antigo e mudança de área feita por outra janela.
- [x] Conferir capturas de tela contra o protótipo, com nome de área longo e com a lista maior que a janela.

## Tarefa 6: ponta a ponta e documentação

**Arquivos:** alterar `app/e2e/termo.spec.ts`, `app/e2e/fixtures.ts`, `README.md` e os documentos desta entrega.

- [x] Cenário só com o teclado: abrir um agent, trocar de sessão, de painel e de projeto, renomear, ir ao agent que espera, voltar e encerrar.
- [x] Cenário de áreas: criar, escolher, receber um aviso de outra área, abrir a sessão pelo aviso, reiniciar o motor de teste e encontrar tudo igual.
- [x] As teclas novas não digitam nada no terminal, e Ctrl+Q, Ctrl+R, Ctrl+O, Ctrl+A e Ctrl+S continuam chegando ao programa.
- [x] Rodar toda a verificação: `cargo fmt --check`, clippy, `cargo test`, `typecheck`, `npm test`, `build` e `test:e2e`.
- [x] Revisão final do diff da entrega por um subagent que não a implementou, e correção do que ela encontrar.
- [x] Atualizar o README, com as teclas novas e as áreas, e rodar `lokke check`.
- [x] Gerar o pacote e instalar. Avisar a pessoa de que as áreas só aparecem depois de reiniciar o motor, o que encerra as sessões. Não reiniciar por ela.

**Limites conhecidos:**

- Ao abrir uma sessão nova, o que for digitado antes de ela aparecer é descartado. Não vai para a sessão anterior nem chega à nova.
- No teclado Dvorak, Ctrl+Shift+, não abre Configurações. No grego, Ctrl+Shift+Q não encerra a sessão. ABNT2 e QWERTY não são afetados.
- Ctrl+/ não chega ao programa, porque o xterm.js não envia nada com essa tecla. Já era assim antes desta entrega.
- As teclas foram testadas só com eventos simulados, no Linux.

**Teste final, feito pela pessoa no app instalado:** criar duas áreas, trabalhar um tempo só pelo teclado e dizer quais atalhos atrapalham o Claude Code, o Codex ou outro programa.
