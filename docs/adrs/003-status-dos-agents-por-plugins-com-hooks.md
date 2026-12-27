---
id: v5rqsmzw
title: "ADR-003: Status dos agents por plugins com hooks"
status: aprovado
approved_hash: cb920f2cdfbf988c7ee1e776022affcb512b0ba5e795f8e41d7f2c7510364f97
---

# ADR-003: Status dos agents por plugins com hooks

## Contexto

O [ADR-002](002-agents-reais-rodando-no-terminal.md) pede que o status venha dos avisos do agent, e não do texto na tela. A [pesquisa da entrega 2](../specs/pesquisa-da-entrega-2.md) confirmou que o Claude Code e o Codex oferecem hooks para isso.

O status também precisa funcionar quando a pessoa digita `claude` ou `codex` em um Terminal do Termo. Nesse caso, o Termo não controla as opções com que o agent é iniciado.

## Decisão

O Termo traz um plugin para cada agent. A pessoa instala com um clique, e o plugin só avisa o Termo quando o agent roda dentro de uma sessão dele.

O aviso vai do hook ao motor pelo socket que já existe, por meio do comando `termod hook`.

Dentro do Termo, o Codex roda com `--no-daemon`, para que seus hooks saibam a qual sessão pertencem. A pessoa pode desligar isso nas configurações e, nesse caso, o Codex fica sem status.

## Alternativas consideradas

- **Hooks só nas sessões abertas pelo Termo.** Não muda a configuração da pessoa, mas não alcança um agent digitado no Terminal. No Codex, depende da opção `-c`, marcada como obsoleta.
- **Trocar os comandos `claude` e `codex` por versões do Termo no `PATH`.** Alcançaria o Terminal sem instalar nada, mas os arquivos de inicialização do shell e os aliases podem desfazer a troca.
- **Escrever direto nos arquivos de hooks da pessoa.** Alcança tudo, mas mistura os hooks do Termo com os dela e complica a remoção.
- **Enviar o aviso pelo próprio terminal, como o Warp.** O Codex separa os hooks do terminal desde a versão 0.155, e o Warp precisa contornar isso. O socket evita o problema.

- **Descobrir o terminal pelos processos acima do hook, como o plugin do Warp.** Com o servidor compartilhado do Codex, isso leva ao terminal errado. O defeito está [aberto no Warp](https://github.com/warpdotdev/codex-warp/issues/14).

## Consequências

- As sessões do Codex no Termo não usam o servidor compartilhado. Os apps de desktop e celular não as acompanham ao vivo.
- Agents abertos pelo Termo e digitados no Terminal têm o mesmo status.
- A instalação altera `~/.claude` e `~/.codex`. Por isso, só acontece com um clique da pessoa e pode ser desfeita.
- O Codex exige aprovar os hooks uma vez em `/hooks`, e de novo se o plugin mudar. O plugin deve mudar o mínimo possível.
- Um agent novo precisa de um plugin próprio para ter status. Sem ele, continua funcionando no terminal.
