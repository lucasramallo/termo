---
id: pkc8djrc
title: "ADR-002: Agents reais rodando no terminal"
status: aprovado
approved_hash: 3ed0ffe83403263700cb507b39b45a7b2c5e2d16487a23e42aa3a72d599cab52
---

# ADR-002: Agents reais rodando no terminal

## Contexto

O protótipo mostra o agent como uma conversa desenhada pelo app, com campo de resposta e botões de aprovação próprios. O Claude Code e o Codex já têm uma interface de terminal completa.

## Decisão

O painel de um agent roda o Claude Code ou o Codex de verdade, no terminal. O Termo acrescenta em volta o status, os avisos e os atalhos.

## Alternativas consideradas

**Conversa desenhada pelo Termo.** Seria mais fiel ao protótipo, mas exigiria uma integração para cada agent e recriar recursos que eles já têm.

## Consequências

- Todos os recursos de cada agent continuam disponíveis, e novos agents entram com menos trabalho.
- O campo "Responder ao agent" do protótipo sai: a pessoa digita direto no terminal.
- Permitir e negar acontecem no próprio terminal. Botões do Termo só entram onde o agent oferecer suporte.
- O status deve vir dos avisos que cada agent emite, e não da leitura do texto na tela. Falta confirmar o que o Claude Code e o Codex oferecem.
