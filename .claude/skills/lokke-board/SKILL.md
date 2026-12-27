---
name: lokke-board
description: Desenha e atualiza boards de arquitetura do Lokke (docs/boards/*.json) pela CLI. Use ao criar, mudar ou documentar um diagrama de arquitetura, fluxo entre serviços ou dependências num projeto com .lokke/, e ao embutir um board numa doc.
---

# Boards do Lokke

O JSON é a fonte; o SVG ao lado é gerado. Altere pela CLI, que valida e regenera o SVG. Nunca edite o SVG.

## Passos

1. **Levante os fatos.** Leia o código e as configs e liste componentes e chamadas. Cada item precisa vir de um arquivo que você leu. O que for plano, e não existir ainda, entra com conexão tracejada.
2. **Veja o que já existe.** `lokke board show <board> --json`. Atualize um board existente antes de criar outro para o mesmo fluxo.
3. **Desenhe.** `lokke board --help` traz a sintaxe exata.
   - `lokke board new <pasta> "<título>"`
   - `lokke board add <board> <tipo> "<nome>" --tech "<tecnologia>" --x 260 --y 90`
   - `lokke board connect <board> <de> <para> --label "<verbo>" [--dashed]`
4. **Embuta na doc:** `![Título](../boards/nome.svg)`, com caminho relativo à doc.
5. **Confira.** Rode `lokke check` e veja o SVG renderizado. Corrija o que se sobrepõe.

## Tipos

Rede: `client` `cdn` `lb` `gateway` `dns` · Computação: `service` `worker` `fn` `cron` `container` · Dados: `sql` `cache` `queue` `bucket` `search` · Integrações: `ext` `webhook` `llm` · Observabilidade: `logs` `metrics`

## Layout

- O fluxo principal corre da esquerda para a direita, na mesma linha. Quem inicia fica à esquerda.
- Dados e tarefas de apoio ficam na linha de baixo, sob quem os usa.
- Passo de 260 px entre colunas e 190 px entre linhas. Use múltiplos de 10.
- Uma linha não deve passar por trás de um componente. Mova o componente se isso acontecer.
- Até uns 12 componentes por board. Acima disso, um board por fluxo.

## Texto

- Nome: como aparece no código (`checkout-api`). Tecnologia: curta (`Postgres 16`).
- Legenda da conexão: um verbo ou o dado que passa (`enfileira`, `pedido + outbox`). Omita se for óbvio.
- Notas: o que o desenho não mostra, como garantia, limite ou motivo.
- Tracejado significa assíncrono de apoio ou planejado. Diga qual na legenda.
