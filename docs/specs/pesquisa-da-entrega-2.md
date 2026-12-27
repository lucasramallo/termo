---
id: n3ebxwc9
title: "Pesquisa da entrega 2"
status: rascunho
---

# Pesquisa da entrega 2

O que o Claude Code, o Codex e o Electron já oferecem para mostrar status e enviar avisos. Base para o design da entrega 2, que será escrito depois. Feita em 27/12/2026, lendo a documentação oficial e o código público do Codex. Versões instaladas: Claude Code 2.1.358, Codex 0.179.0, Electron 45.8.2. Nada foi testado com os agents reais.

## Resumo

- Os dois agents têm **hooks**: comandos que o próprio agent executa quando algo acontece, com os detalhes em JSON. É a fonte de status mais confiável, sem ler o texto da tela.
- No **Claude Code**, o Termo pode ligar os hooks só nas sessões que abre, sem mudar a configuração global.
- No **Codex**, hooks novos só rodam depois que a pessoa os aprova uma vez, e essa aprovação fica gravada em `~/.codex`. Isso depende de autorização.
- O Codex não avisa quando uma resposta termina por erro. O status "falhou" dele será mais limitado.

## Qual evento informa cada status

| Status | Claude Code | Codex |
|---|---|---|
| Trabalhando | `UserPromptSubmit`, `PreToolUse`, `PostToolUse` | Os mesmos |
| Precisa de você | `PermissionRequest`; `PreToolUse` de `AskUserQuestion` e `ExitPlanMode`; `Elicitation` | `PermissionRequest`; `PreToolUse` de `request_user_input` |
| Pronto | `Stop` | `Stop` |
| Falhou | `StopFailure`, com o tipo do erro; processo encerrado com erro | Só processo encerrado com erro |
| Interrompido por você | `Interrupt` | `Interrupt` |

O `Stop` do Claude Code também lista tarefas em segundo plano, o que separa "terminou" de "está esperando uma tarefa".

O uso de `PreToolUse` para as perguntas do Codex foi deduzido do código da versão 0.179.0. A documentação só diz que a maioria das ferramentas locais passa por esse hook.

## Como ligar os hooks

| | Claude Code | Codex |
|---|---|---|
| Só na sessão do Termo | `claude --settings <arquivo>`. Os hooks se somam aos que a pessoa já tem | `codex -c hooks...`. A opção `-c` aparece como obsoleta na ajuda da 0.179.0 |
| Aprovação | Não encontrei exigência para `--settings` | Obrigatória, em `/hooks`. Mudar o hook pede nova aprovação |
| Alternativas | Plugin por sessão, com `--plugin-dir` | `~/.codex/hooks.json`, perfil em `~/.codex` ou plugin: todos alteram a pasta global |

O Codex tem `--dangerously-bypass-hook-trust`, que dispensa a aprovação. Não é recomendado: vale para todos os hooks daquela sessão, não só para os do Termo.

As duas configurações globais já têm um hook `SessionStart`. Ele precisa continuar funcionando.

## Outros avisos que os agents já emitem

- **Hook `Notification` do Claude Code:** chega cerca de 6 segundos depois de um pedido de permissão e 60 segundos depois do fim, e só se a pessoa não digitou. Serve de reforço, não de fonte principal.
- **`notify` do Codex:** só avisa o fim de uma resposta e exige mudar a configuração da pessoa.
- **Avisos do Codex pelo terminal (OSC 9 ou BEL):** cobrem aprovação, pergunta e fim, mas como texto livre. Por padrão, só saem quando o terminal informa que perdeu o foco.
- **`codex app-server`:** informa o estado das conversas, mas serve para criar outra interface. Contraria o [ADR-002](../adrs/002-agents-reais-rodando-no-terminal.md).

## Notificações do sistema

O Electron já traz `Notification`, sem dependência nova.

- **Fedora:** usa `libnotify`. O código atual do Electron repassa ao Wayland a autorização para trazer a janela para a frente no clique. Falta confirmar no GNOME com a versão instalada.
- **macOS:** exige app assinado.
- **Windows:** exige atalho no menu Iniciar com o identificador do app.

As notificações saem da janela. Com ela fechada, as sessões continuam no motor, mas ninguém avisa. O design precisa decidir se isso importa.

## Aviso de foco (modo 1004)

Com esse modo ligado, o terminal conta ao programa quando ganha ou perde o foco. O Codex o liga e, por padrão, só emite os próprios avisos quando está sem foco. Hoje o Termo não restaura o modo ao reconectar, então o Codex pode achar que ainda está em foco.

**Recomendação:** restaurar. O status por hooks não depende disso, mas os avisos do próprio Codex sim. O modo ficou de fora do histórico porque, ao ser ligado, o terminal responde na hora com o foco atual. Essa resposta não pode virar texto digitado durante a repetição do histórico.

## Como o Warp faz

O Warp também usa hooks, entregues por plugins oficiais para o Claude Code e o Codex. A pessoa instala com um clique. O hook manda o aviso pelo próprio terminal, e a aba mostra o estado. A bolinha marca o que não foi lido e some quando a aba é aberta.

## Prova com os agents reais

Feita em 27/12/2026 com Claude Code 2.1.358 e Codex 0.179.0, em pastas temporárias e sem login. A configuração real não mudou.

| Ponto | Claude Code | Codex |
|---|---|---|
| Instalar, listar e remover o plugin de uma pasta local | Confirmado | Confirmado |
| Hooks que já existiam continuam | Confirmado | Confirmado |
| Eventos planejados aceitos | Confirmado | Confirmado |
| O hook recebe os dados da sessão | Confirmado em `SessionStart` e `SessionEnd` | **Não, no modo padrão** (código e documentação) |
| Atualizar o plugin mantém a aprovação | Não se aplica | **Não**: qualquer arquivo ou versão diferente pede nova aprovação |
| Atualizar o `termod` mantém a aprovação | Não se aplica | Sim (código) |

**Servidor compartilhado do Codex.** Por padrão, o Codex executa os hooks em um servidor em segundo plano, usado por todos os terminais. Ele tem o ambiente de quem o iniciou, não o da sessão atual. O aviso pode chegar sem os dados da sessão ou com os de outra. A opção `--no-daemon` desliga isso para uma execução. Não encontrei configuração ou variável própria para o mesmo fim.

**Outros fatos:**
- O `SessionStart` do Codex só sai no primeiro pedido, não ao abrir (código).
- O Claude Code lê o plugin direto da pasta de origem. O Codex usa uma cópia, renovada com `codex plugin add`.
- `codex app-server`, com `hooks/list`, informa se os hooks foram aprovados.
- No bash, uma função recebida pelo ambiente continua valendo depois dos arquivos de inicialização. Serve para acrescentar `--no-daemon` ao `codex` digitado.

**Falta confirmar, porque exige login:** os demais eventos do Claude Code e qualquer hook do Codex em execução.

## Limites conhecidos

- **Permissão aceita:** nenhum dos dois documenta um evento para o momento em que a pessoa aprova. O próximo aviso vem quando a ferramenta termina. Sem cuidado, uma sessão com comando demorado continuaria em "precisa de você".
- **Pedidos sem hook:** no Claude Code, a permissão de rede de um comando isolado só gera `Notification`, com o atraso de 6 segundos. No Codex, há relato não confirmado de que `request_permissions` não passa pelo hook.
- **Hooks desligados:** `disableAllHooks` no Claude Code ou `features.hooks = false` no Codex deixam a sessão sem status. O Termo deve mostrar que não sabe, em vez de adivinhar.
- **Agent aberto dentro de um Terminal:** o Termo não controla como ele foi iniciado. Só recebe status com um plugin instalado, a escolha do [ADR-003](../adrs/003-status-dos-agents-por-plugins-com-hooks.md).

## Questões em aberto

- Um teste curto com o `claude` e o `codex` reais, fora dos testes automáticos, pode confirmar os pontos deduzidos do código?

## Fontes

- [Hooks do Claude Code](https://code.claude.com/docs/en/hooks) e [opções da linha de comando](https://code.claude.com/docs/en/cli-reference)
- [Hooks do Codex](https://learn.chatgpt.com/docs/hooks), [configuração avançada](https://learn.chatgpt.com/docs/config-file/config-advanced) e [código da versão 0.179.0](https://github.com/openai/codex/tree/rust-v0.179.0/codex-rs)
- [Notificações no Electron](https://www.electronjs.org/docs/latest/tutorial/notifications)
- [Plugins do Claude Code](https://code.claude.com/docs/en/plugins/overview) e [plugins do Codex](https://developers.openai.com/plugins/build/plugins)
- Warp: [notificações de agents](https://docs.warp.dev/agents/capabilities/agent-notifications/), [plugin do Claude Code](https://github.com/warpdotdev/claude-code-warp) e [plugin do Codex](https://github.com/warpdotdev/codex-warp)
