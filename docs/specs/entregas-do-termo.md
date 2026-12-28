---
id: s6vyhfeh
title: "Entregas do Termo"
status: aprovado
approved_hash: 7b0b86b87e565e11bc152462b7f1c27b918828ccc787dd317cfaa3668a0fafa3
---

# Entregas do Termo

## Objetivo

Levar o Termo do protótipo ao uso diário em 7 entregas. Cada uma terá design e plano próprios, escritos antes da implementação.

| Entrega | Resultado | Situação |
|---|---|---|
| 1. Terminal do dia a dia | Trabalhar em todos os projetos dentro do Termo | Implementada, em teste no uso diário: [design](design-da-entrega-1.md) e [plano](../plans/plano-da-entrega-1.md) |
| 2. Atenção | Saber qual agent precisa de você | Implementada, em teste no uso diário: [design](design-da-entrega-2.md) e [plano](../plans/plano-da-entrega-2.md) |
| 3. Organização e atalhos | Separar os projetos por área e fazer o dia a dia pelo teclado | Implementada, em teste no uso diário: [design](design-da-entrega-3.md) e [plano](../plans/plano-da-entrega-3.md) |
| 4. Operação local | Acompanhar serviços e limites dos agents, e atualizar o Termo só reiniciando | Implementada, em teste no uso diário: [design](design-da-entrega-4.md) e [plano](../plans/plano-da-entrega-4.md) |
| 5. Ambiente local | Pedir a um agent que suba um sistema inteiro e acompanhar cada parte no Termo | Implementada, em teste no uso diário: [design](design-da-entrega-5.md) e [plano](../plans/plano-da-entrega-5.md) |
| 6. Trabalho em paralelo | Tocar várias tarefas sem misturar mudanças | Não iniciada |
| 7. Máquinas remotas | Trabalhar em outras máquinas sem sair do Termo | Não iniciada |

## Fora do escopo

- Substituir a interface do Claude Code ou do Codex. Veja o [ADR-002](../adrs/002-agents-reais-rodando-no-terminal.md).
- Uma janela nativa em Rust. Veja o [ADR-001](../adrs/001-electron-na-janela-e-rust-no-motor.md).

## Como funciona

### Entrega 1: terminal do dia a dia

- Projetos e sessões na lateral.
- Shell, Claude Code e Codex reais.
- Até 4 painéis lado a lado.
- Sessões que continuam vivas quando a janela fecha.
- Fedora como alvo principal, com compilação e testes em macOS e Windows desde o começo.

### Entrega 2: atenção

- Status dos agents: precisa de você, trabalhando, pronto e falhou.
- Tela Agora.
- Notificações.
- Busca com Ctrl K.

### Entrega 3: organização e atalhos

- Áreas para agrupar projetos.
- Dicionário de atalhos, aberto por um botão sempre à vista.
- Mais atalhos para sessões, painéis e projetos.

### Entrega 4: operação local

- Atualização sem comandos: o Termo avisa quando o motor em execução é de outra versão e troca tudo pelo botão "Reiniciar para atualizar".
- Sessões que continuam vivas durante essa troca, no Linux e no macOS. Depende de um protótipo. Onde não der, o Termo avisa antes que as sessões serão encerradas.
- Serviços do projeto, com porta, CPU, memória e logs.
- Tela Monitor.
- Limites de uso do Claude Code e do Codex: quanto já foi usado e quando renova.

### Entrega 5: ambiente local

- Serviços criados e controlados pelo agent, com a autorização da pessoa.
- Contêineres do Docker no Painel e no Monitor, com porta, uso e logs.
- Ambientes: serviços de um ou mais projetos que sobem juntos, na ordem certa.
- Detecção dos servidores que um agent deixou rodando, que podem virar serviços.
- Uma configuração, desativada por padrão, para o que é automático.

### Entrega 6: trabalho em paralelo

- Worktree separado para cada agent.
- Revisão de mudanças.
- Tarefas do projeto, com envio para um agent.

### Entrega 7: máquinas remotas

- Sessões e serviços em outras máquinas, via SSH.

## Pronto quando

- **Entrega 1:** um dia inteiro de trabalho no Fedora cabe no Termo, sem abrir outro terminal, e fechar a janela não encerra nenhuma sessão.
- **Entrega 2:** dá para saber qual agent espera resposta sem abrir cada painel.
- **Entrega 3:** dá para ver só os projetos de uma área, e abrir, trocar e fechar sessões sem usar o mouse.
- **Entrega 4:** dá para iniciar, parar e investigar um serviço local e ver quanto resta do limite de cada agent sem sair do Termo. Uma versão nova instalada entra em uso com um clique, sem usar o terminal.
- **Entrega 5:** um pedido a um agent sobe um sistema com banco, API e workers, e dá para ver, investigar e parar cada parte no Termo, mesmo depois de fechar a sessão do agent.
- **Entrega 6:** dois agents trabalham no mesmo projeto sem mexer nos arquivos um do outro, e as mudanças podem ser revisadas no Termo.
- **Entrega 7:** dá para abrir uma sessão e investigar um serviço em outra máquina sem sair do Termo.

Estes critérios são uma proposta e serão detalhados no design de cada entrega.

## Questões em aberto

- O que mais atrapalha hoje no trabalho com agents? A resposta pode trazer o status dos agents para a entrega 1.
- Quais avisos o Claude Code e o Codex emitem, e o que dá para mostrar com eles?
- Onde a entrega 6 guarda as tarefas?
- Em quais formatos distribuir o app em cada sistema, e onde publicar as versões? Disso depende o Termo procurar e baixar atualizações sozinho.
