---
id: s6vyhfeh
title: "Entregas do Termo"
status: aprovado
approved_hash: 7b0b86b87e565e11bc152462b7f1c27b918828ccc787dd317cfaa3668a0fafa3
---

# Entregas do Termo

## Objetivo

Levar o Termo do protótipo ao uso diário em 4 entregas. Cada uma terá design e plano próprios, escritos antes da implementação.

| Entrega | Resultado | Situação |
|---|---|---|
| 1. Terminal do dia a dia | Trabalhar em todos os projetos dentro do Termo | Implementada, em teste no uso diário: [design](design-da-entrega-1.md) e [plano](../plans/plano-da-entrega-1.md) |
| 2. Atenção | Saber qual agent precisa de você | Não iniciada |
| 3. Trabalho em paralelo | Tocar várias tarefas sem misturar mudanças | Não iniciada |
| 4. Operação | Acompanhar serviços e máquinas | Não iniciada |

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

### Entrega 3: trabalho em paralelo

- Worktree separado para cada agent.
- Revisão de mudanças.
- Tarefas do projeto, com envio para um agent.

### Entrega 4: operação

- Serviços do projeto, com porta, CPU, memória e logs.
- Tela Monitor.
- Sessões e máquinas via SSH.

## Pronto quando

- **Entrega 1:** um dia inteiro de trabalho no Fedora cabe no Termo, sem abrir outro terminal, e fechar a janela não encerra nenhuma sessão.
- **Entrega 2:** dá para saber qual agent espera resposta sem abrir cada painel.
- **Entrega 3:** dois agents trabalham no mesmo projeto sem mexer nos arquivos um do outro, e as mudanças podem ser revisadas no Termo.
- **Entrega 4:** dá para iniciar, parar e investigar um serviço, local ou via SSH, sem sair do Termo.

Estes critérios são uma proposta e serão detalhados no design de cada entrega.

## Questões em aberto

- O que mais atrapalha hoje no trabalho com agents? A resposta pode trazer o status dos agents para a entrega 1.
- Quais avisos o Claude Code e o Codex emitem, e o que dá para mostrar com eles?
- Onde a entrega 3 guarda as tarefas?
- Em quais formatos distribuir o app em cada sistema?
