---
id: cedxhdz8
title: "Design da entrega 2"
status: aprovado
approved_hash: 5b149fc061a06c62e2ecee55d6abefd2f17acdd52a53c5892280229908a946a0
---

# Design da entrega 2

## Objetivo

Mostrar qual agent precisa de você sem abrir terminal por terminal. O escopo vem das [entregas aprovadas](entregas-do-termo.md), os fatos técnicos da [pesquisa](pesquisa-da-entrega-2.md), e o visual da página v2 do protótipo.

Ordem de construção, pela importância no uso:

1. Status na lateral e notificações.
2. Tela Agora.
3. Busca.

## Fora do escopo

- Responder ou aprovar por botões do Termo. A resposta continua no terminal.
- Notificações com a janela fechada. Minimizada, funciona.
- Histórico de status, sons próprios e status de agents além do Claude Code e do Codex.
- Tarefas, worktrees, serviços e SSH, mesmo onde o protótipo os mostra.

## Como funciona

### O que a pessoa vê

| Status | Quando | Sinal |
|---|---|---|
| Precisa de você | O agent pediu permissão ou fez uma pergunta | Círculo âmbar com "!" |
| Trabalhando | Recebeu um pedido e ainda não terminou | Círculo azul girando |
| Pronto para revisar | Terminou a resposta | Check verde |
| Falhou | A resposta terminou por erro, ou o agent aberto pelo Termo saiu com erro | "x" vermelho |
| Parado | Acabou de abrir (só Claude Code), ou você interrompeu | Círculo cinza |

Sem informação do agent, nenhum status aparece. O Termo não tenta adivinhar.

**Bolinha de não lido.** Aparece quando uma sessão passa a precisar de você, termina ou falha sem você estar nela. Some ao focar a sessão com a janela ativa. O status é outra coisa: "precisa de você" continua até a resposta.

**Lateral.** Cada sessão mostra status e bolinha. Um projeto recolhido mostra a bolinha se alguma sessão dele tiver. No topo, a linha Agora traz quantas sessões precisam de você.

**Agora.** Lista os agents de todos os projetos, por estado ou por projeto. A ordem é: precisa de você, falhou, trabalhando, pronto, parado e sem status. Cada linha traz título, projeto, há quanto tempo está assim e o que o agent informou, como o comando que pede permissão. Clicar abre a sessão no painel, com o foco no terminal.

**Notificações.** Saem quando uma sessão precisa de você, termina ou falha, e a janela não está ativa. O texto traz agent, projeto e título da sessão, sem o conteúdo da conversa. Clicar abre a sessão. Uma notificação nova substitui a anterior da mesma sessão.

**Avisos dentro do Termo.** Os mesmos acontecimentos aparecem em um cartão no canto superior direito, se a sessão não for a que está em foco. Clicar abre a sessão. "Precisa de você" fica até ser visto, respondido ou dispensado; os outros somem em 8 segundos, contados só com a janela ativa. São até três por vez, e nenhum aparece na tela Agora, que já mostra tudo.

**Topo da janela.** O Termo não usa a barra de título do sistema. O topo do app serve para arrastar a janela, e os botões do sistema ficam sobre ele, nas cores do Termo.

**Busca.** Encontra projetos, sessões e ações, como abrir uma sessão nova.

### Atalhos

| Ação | Linux e Windows | macOS |
|---|---|---|
| Busca | Ctrl+Shift+K | Cmd+K |
| Próxima sessão que precisa de você | Ctrl+Shift+J | Cmd+J |

O protótipo usa Ctrl+K e Ctrl+J, mas essas teclas já têm função no terminal: apagar até o fim da linha e inserir uma quebra de linha. O Shift segue a regra da entrega 1.

### Caminho de um aviso

![Status dos agents](../boards/status-dos-agents.svg)

1. O motor põe em cada sessão o número dela, uma chave própria, o endereço do motor e o caminho do `termod`. Todos os programas da sessão herdam esses dados.
2. O agent dispara um hook do plugin.
3. O hook chama `termod hook`, que envia o aviso ao motor e sai.
4. O motor confere a chave, calcula o status e avisa a janela.
5. A janela atualiza a lateral e Agora. O processo principal decide se cabe uma notificação.

O motor é o dono do status e da bolinha. Assim, fechar e reabrir a janela não perde nada. Tudo fica só na memória, e do conteúdo do agent ele guarda apenas um resumo curto da ação atual.

### O hook nunca atrapalha o agent

- Fora do Termo, o plugin não encontra os dados da sessão e sai sem fazer nada.
- O comando não imprime nada e sempre termina com sucesso. No Claude Code, sair com código 2 bloquearia a ação do agent.
- Se o motor não responder em 200 ms, o aviso é descartado.
- Os hooks que a pessoa já tem continuam funcionando.

### Do aviso ao status

| Aviso | Status |
|---|---|
| `SessionStart` | Parado |
| `UserPromptSubmit`, `PreToolUse`, `PostToolUse` | Trabalhando |
| `PermissionRequest`, pergunta ao usuário, `Elicitation` | Precisa de você |
| `Stop` | Pronto; ou trabalhando, se ainda houver subagents ou tarefas em segundo plano |
| `StopFailure` (só Claude Code) | Falhou |
| `Interrupt` | Parado |
| `SessionEnd` ou fim do processo do agent | Sem status |

Quatro casos precisam de cuidado:

- **Permissão aceita.** Nenhum agent avisa quando a pessoa aprova. Se o comando demorar, o status ficaria preso. Depois de um pedido de permissão, Enter, Esc, um número ou, no Codex, a letra de uma das opções muda o status para trabalhando, com o texto "Respondido". O próximo aviso do agent confirma ou corrige. Isso usa o que a pessoa digitou, não o texto da tela, e não vale para perguntas, que têm aviso próprio de resposta.
- **Pedidos ao mesmo tempo.** O aviso de um subagent não apaga o pedido pendente de outro.
- **Agent dentro de agent.** Um `claude` ou `codex` chamado por outro agent herda os dados da sessão. O motor acompanha só o primeiro, até ele terminar.
- **Tarefa em segundo plano.** Se o Claude Code responde e deixa algo rodando, como uma bateria de testes, a sessão continua em trabalhando, com a nota "1 tarefa em segundo plano". Quando a tarefa termina, ele responde de novo e a sessão fica pronta. Um servidor deixado rodando também segura o status. O que só escuta não conta, como a espera por comentários em um artefato publicado, que o Claude Code mantém por horas.

### Agent digitado no Terminal

Ao receber o primeiro aviso, o motor marca que há um agent naquela sessão. Ela ganha status, entra em Agora e pode gerar notificações. Quando o agent termina, volta a ser um Terminal comum.

Se o agent for encerrado à força, não há aviso de fim. O motor percebe que o processo acabou e limpa o status.

### Quando o agent aberto pelo Termo termina

O painel vira um Terminal comum, na pasta do projeto e com o texto anterior na tela. A sessão passa a ser do tipo Terminal, e o título também muda se a pessoa não o tiver trocado. O comando que abre o agent chama `termod ended`, que informa o código de saída ao motor, e depois abre o shell.

Se o agent sair com erro, a sessão mostra "Falhou" até o próximo Enter no terminal. Os modos que ele deixou ligados, como os avisos do mouse, são desligados.

No Windows fica um prompt do `cmd`, mas a sessão continua com o tipo do agent e sem o "Falhou".

### Codex em processo próprio

Por padrão, o Codex executa os hooks em um servidor compartilhado por todos os terminais, que não sabe de qual sessão veio o aviso. Por isso, dentro do Termo ele roda com `--no-daemon`, a opção oficial que usa um processo próprio:

- **Aberto pelo Termo:** a opção entra no comando.
- **Digitado no Terminal:** o Termo acrescenta a opção por uma função do bash, que só existe nas suas sessões. Em outros shells, o Codex digitado fica sem status.
- **Codex antigo, sem a opção:** abre normalmente, sem ela.

O custo é que outros clientes do servidor compartilhado, como os apps de desktop e celular, não acompanham essas sessões ao vivo.

**Configurações.** Um botão no fim da lateral abre as configurações, com a opção "Usar um processo próprio para o Codex", ligada por padrão. Desligada, o Codex volta ao servidor compartilhado e fica sem status no Termo. A mudança vale para sessões novas, e o texto da opção explica isso.

**Proteção.** O motor só aceita avisos de um agent que roda no terminal daquela sessão. Um aviso que passe pelo servidor compartilhado é descartado, para nunca aparecer na sessão errada.

### Ativação

Enquanto o status não estiver ativo, Agora mostra um cartão para cada agent instalado:

- **Claude Code:** um clique instala o plugin. Vale para sessões novas.
- **Codex:** um clique instala o plugin. Depois, a pessoa abre o Codex, digita `/hooks` e aprova uma vez.

Antes do clique, o cartão diz que a configuração do agent será alterada. A instalação usa os comandos de plugin do próprio agent. Depois de ativo, dá para remover nas configurações. O cartão só mostra "Ativo" depois de receber o primeiro aviso.

Os arquivos dos plugins ficam na pasta de dados do Termo, para que atualizar o app não quebre o caminho.

### Aviso de foco

Ao reconectar uma sessão, o Termo volta a informar o foco aos programas que pediram isso (modo 1004), sem que a resposta vire texto digitado. Quando a janela fecha, o motor informa que o foco saiu.

O Codex usa esse dado para decidir quando emitir os próprios avisos.

### Falhas

- **Plugin não instalado, hooks desligados ou não aprovados:** a sessão funciona normalmente, sem status.
- **Instalação falhou:** o cartão mostra o erro do agent e permite tentar de novo.
- **Sessão aberta antes da atualização do Termo:** fica sem status até ser reaberta.
- **Notificações bloqueadas no sistema:** lateral e Agora continuam valendo.

### Segurança

- Nenhuma porta de rede. O aviso usa o socket atual, acessível só ao usuário.
- A chave só permite informar o status da própria sessão. Ela evita enganos, mas não protege contra programas do mesmo usuário.
- O conteúdo recebido é tratado como texto, com tamanho limitado, e não vai para o log.

### Limites

- O Codex não avisa quando uma resposta termina por erro. O status pode continuar em trabalhando até o próximo aviso.
- A permissão de rede de um comando isolado no Claude Code só gera aviso depois de uns 6 segundos.
- Agents dentro do tmux ficam sem status, porque usam outro terminal.
- No Codex, o status só começa no primeiro pedido, porque ele não avisa quando abre.
- No Windows, os agents ficam sem status nesta entrega.
- Uma permissão aprovada com o mouse continua pendente até a ferramenta terminar, porque só o teclado conta como resposta.
- Um pedido bloqueado por um hook seu pode deixar o status em trabalhando até o próximo pedido.
- Se um subagent ou uma tarefa em segundo plano for cancelado depois do fim da resposta, o status pode ficar em trabalhando até o próximo pedido.

## Pronto quando

- Um agent pede permissão em outro projeto, e a lateral mostra isso sem trocar de tela.
- Com a janela minimizada, chega uma notificação, e o clique abre a sessão certa.
- `claude` e `codex` digitados em um Terminal têm o mesmo status dos abertos pelo Termo.
- Aprovar um comando demorado não deixa a sessão presa em "precisa de você".
- Fechar e reabrir a janela mantém status e bolinhas.
- Duas sessões do Codex ao mesmo tempo mostram cada uma o próprio status.
- Com o processo próprio desligado, nenhum status do Codex aparece em sessão errada.
- Fora do Termo, os agents se comportam como antes.
- Remover os plugins desfaz a instalação e preserva os hooks da pessoa.
- Os testes automáticos usam agents falsos e pastas temporárias, sem tocar em `~/.claude` nem `~/.codex`.

## Questões em aberto

- Um teste curto com o `claude` e o `codex` reais, feito com autorização, precisa confirmar os hooks do Codex em execução, as perguntas dele e a aprovação em `/hooks`. Esse teste exige login.
- Falta confirmar no GNOME se o clique na notificação traz a janela para a frente. Se não trouxer, a sessão certa ainda será aberta.
- Falta confirmar no macOS e no Windows. Lá, as notificações dependem de assinatura e de instalador, que ainda não existem.
