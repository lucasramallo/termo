---
id: rtqvh7wa
title: "Design da entrega 1"
status: aprovado
approved_hash: 06aad5c4dbe1c23aff4c9701e67b873f80ec21e50d0a4d7555eff7ae0ff2734f
---

# Design da entrega 1

## Objetivo

Um terminal que substitui o atual no dia a dia: projetos na lateral, shell, Claude Code e Codex reais, até 4 painéis e sessões que continuam vivas quando a janela fecha. O escopo vem das [entregas aprovadas](entregas-do-termo.md); o visual vem da página v2 do protótipo, salva em `docs/prototipo/v2.html`.

## Fora do escopo

Ficam para as próximas entregas: status dos agents, Agora, notificações, Ctrl K, worktrees, Tarefas, Painel, Monitor, serviços e SSH. Também ficam fora as áreas de projeto, instaladores assinados e a volta das sessões depois de reiniciar o computador.

## Como funciona

### Partes

| Parte | Onde | Responsabilidade |
|---|---|---|
| Motor `termod` | `crates/termod` | Dono dos terminais, dos projetos e do histórico recente de cada sessão |
| Processo principal | `app/src/main` | Inicia o motor, mantém a conexão e abre a janela |
| Interface | `app/src/renderer` | Lateral, grade de painéis e terminais xterm.js |

O processo principal conversa com o motor por socket Unix ou, no Windows, named pipe. Nenhuma porta de rede é aberta. A interface não tem acesso a Node: só usa a API exposta pelo preload.

### Vida das sessões

- A janela tenta conectar ao motor. Se ele não responder, inicia um processo independente.
- Fechar a janela só desconecta. As sessões continuam no motor.
- O motor guarda os últimos 2 MiB de saída de cada sessão. Ao reabrir, a interface recebe esse histórico e segue ao vivo.
- Sem sessões rodando e sem janelas por 60 segundos, o motor se encerra.
- Encerrar uma sessão é uma ação explícita, com confirmação enquanto o processo estiver rodando.
- Reiniciar o computador encerra as sessões. Os projetos e a disposição dos painéis ficam salvos.

### Sessões

Uma sessão é um shell, Claude Code ou Codex, sempre aberta na pasta do projeto. Agents são iniciados pelo shell de login da pessoa, para encontrar programas instalados via nvm e similares mesmo quando o Termo é aberto pelo menu do sistema.

### Painéis

De 1 a 4 painéis por projeto, na disposição do protótipo. Dá para redimensionar as colunas, trocar painéis de lugar e focar em um só. Tirar do painel não encerra a sessão, que continua na lateral.

### Atalhos

As combinações usam Ctrl+Shift, ou Cmd no macOS, para não tomar teclas dos programas do terminal. Shift+Enter insere uma quebra de linha nos agents.

### Falhas

- **Motor caiu:** a janela avisa e oferece reiniciar. As sessões perdidas saem da lista.
- **Agent não instalado:** o erro do shell aparece no painel, e a sessão fica marcada como encerrada.
- **Pasta do projeto sumiu:** abrir sessão mostra um erro claro, e o projeto continua na lista.
- **WebGL indisponível:** o terminal usa o desenho padrão do xterm.js.

## Pronto quando

- Shell, Claude Code e Codex funcionam nos painéis, com cores, redimensionamento, copiar e colar.
- Fechar e reabrir a janela mantém as sessões e o que estava na tela.
- Uma saída muito grande não trava a janela nem perde o fim do texto.
- Os testes automatizados passam no Fedora, e o CI está configurado para Linux, macOS e Windows.
- O app abre pelo menu do Fedora.

O critério de um dia inteiro de uso só pode ser confirmado por quem usa.

## Questões em aberto

- Os testes em macOS e Windows só rodam depois que o repositório for enviado a um serviço com CI.
- Os formatos de instalador ficam para depois do uso diário no Fedora.
