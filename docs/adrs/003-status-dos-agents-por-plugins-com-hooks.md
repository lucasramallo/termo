---
id: v5rqsmzw
title: "ADR-003: Status dos agents por plugins com hooks"
status: aprovado
approved_hash: f30ebfb40014eac62561da70890cb112b53e5febbaa15d83c3488e291bd7c251
---

# ADR-003: Status dos agents por plugins com hooks

## Contexto

O [ADR-002](002-agents-reais-rodando-no-terminal.md) pede que o status venha dos avisos do agent, e não do texto na tela. A [pesquisa da entrega 2](../specs/pesquisa-da-entrega-2.md) confirmou que o Claude Code e o Codex oferecem hooks para isso.

O status também precisa funcionar quando a pessoa digita `claude` ou `codex` em um Terminal do Termo. Nesse caso, o Termo não controla as opções com que o agent é iniciado.

## Decisão

O Termo traz um plugin para cada agent. A pessoa instala com um clique, e o plugin só avisa o Termo quando o agent roda dentro de uma sessão dele.

O aviso vai do hook ao motor pelo socket que já existe, por meio do comando `termod hook`.

## Alternativas consideradas

- **Hooks só nas sessões abertas pelo Termo.** Não muda a configuração da pessoa, mas não alcança um agent digitado no Terminal. No Codex, depende da opção `-c`, marcada como obsoleta.
- **Trocar os comandos `claude` e `codex` por versões do Termo no `PATH`.** Alcançaria o Terminal sem instalar nada, mas os arquivos de inicialização do shell e os aliases podem desfazer a troca.
- **Escrever direto nos arquivos de hooks da pessoa.** Alcança tudo, mas mistura os hooks do Termo com os dela e complica a remoção.
- **Enviar o aviso pelo próprio terminal, como o Warp.** O Codex separa os hooks do terminal desde a versão 0.155, e o Warp precisa contornar isso. O socket evita o problema.

## Consequências

- Agents abertos pelo Termo e digitados no Terminal têm o mesmo status.
- A instalação altera `~/.claude` e `~/.codex`. Por isso, só acontece com um clique da pessoa e pode ser desfeita.
- O Codex exige aprovar os hooks uma vez em `/hooks`, e de novo se o plugin mudar. O plugin deve mudar o mínimo possível.
- Um agent novo precisa de um plugin próprio para ter status. Sem ele, continua funcionando no terminal.
