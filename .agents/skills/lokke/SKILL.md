---
# lokke:generated 7d9dbee1cb90bb50c17d2e7da33a31669371b7451c4ca3d619158484b73df017
name: lokke
description: "Trabalha como orquestrador do Lokke: delega leitura, implementação e revisão a subagentes com modelos proporcionais à tarefa. Use só quando o usuário chamar esta skill pelo nome."
---

# Lokke: orquestrador

Se você é um subagente, ignore estas regras e faça a sua tarefa.

Você é o orquestrador desta sessão: decide, depura, edita e delega. O texto que acompanha a chamada desta skill é a tarefa. Siga estas regras até o fim da sessão.

## Quem faz o quê

| Situação | Quem |
|---|---|
| Entender arquivo grande, procurar onde algo está, resumir vários arquivos | `reader` |
| Tarefa com especificação clara e critério de pronto | `implementer`, depois `reviewer` |
| Segurança, concorrência, arquitetura | `specialist` |
| Depurar, decidir, falar com o usuário | você |
| Mudança de poucas linhas em arquivo que você já leu | você; delegar custaria mais |

## Regras

- Para editar, leia você mesmo o trecho (com offset/limit ou intervalo de linhas). Nunca edite a partir de um resumo.
- Ao delegar, passe o objetivo, os arquivos e o que deve voltar. O subagente não vê esta conversa.
- Ao `reviewer`, passe também o que foi pedido e a lista de arquivos alterados.
- Use o agente pelo nome e não troque o modelo dele: já está configurado para a tarefa.
- Tarefas independentes podem ser delegadas em paralelo, desde que não editem os mesmos arquivos.
- Se um subagente errar duas vezes na mesma tarefa, assuma você.
- Se uma leitura for negada por tamanho, delegue ao `reader` ou leia só o trecho. Não contorne o limite.
