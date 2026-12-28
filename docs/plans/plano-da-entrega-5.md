---
id: k8kcqq8v
title: "Plano da entrega 5"
status: rascunho
---

# Plano da entrega 5

**Objetivo:** pedir a um agent que suba um sistema inteiro e acompanhar cada parte no Termo.

**Base:** [design da entrega 5](../specs/design-da-entrega-5.md). Em caso de dúvida, vale o design.

**Arquitetura:** o motor fala com o Docker pelo programa `docker` da pessoa e lê o uso dos contêineres direto do Linux. Um ambiente é um cadastro que inicia serviços e contêineres na ordem. O agent fala com o motor por `termod service`, com a chave da sessão, e o que ele quer criar espera a resposta da pessoa na janela.

## Ponto de partida

- Branch `entrega-5`, criada a partir da `main`. Só commits locais; o push é da pessoa.
- Design e protótipos aprovados pela pessoa em 28/12/2026, na conversa. Os documentos seguem em rascunho no Lokke.

## Execução

| Tarefa | Depende de | Pode rodar junto com |
|---|---|---|
| 1. Contêineres e configuração no motor | | 2 |
| 2. Skill e plugins | | 1 |
| 3. Ambientes no motor | 1 | 4 |
| 4. Contêineres e configuração na janela | 1 e 2 | 3 |
| 5. Pedidos do agent e detecção no motor | 3 | 6 |
| 6. Ambientes na janela | 3 e 4 | 5 |
| 7. Autorização e detectados na janela | 5 e 6 | |
| 8. Ponta a ponta, revisão, documentação e pacote | todas | |

- Cada tarefa vai para um subagent de modelo Opus ou menor, sem skills do superpowers. O orquestrador revisa o diff e roda os testes antes de aceitar.
- Tarefas em paralelo não editam os mesmos arquivos: 1, 3 e 5 ficam em `crates/termod`; 2, 4, 6 e 7, em `app/`.
- Teste primeiro, depois a implementação. Um commit local por tarefa.

## Regras

- Valem as regras do `CLAUDE.md`.
- **Nunca executar o `codex` real**: a conta é da empresa. O `claude` real só foi autorizado para os protótipos. Os testes usam agents falsos.
- Testes usam um `docker` falso. Um teste opcional com o Docker real cria só um projeto de Compose próprio, com `network_mode: bridge` e imagem já baixada, e o remove no fim. Nunca parar, remover ou limpar contêineres, redes ou volumes que o teste não criou.
- Nenhuma dependência nova.

## O que revisar com mais cuidado

- **Nenhum comando de um agent roda como serviço sem a pessoa autorizar aquele comando.**
- **O que a pessoa vê no pedido é o que roda**, sem caracteres escondidos nem texto cortado.
- **Parar não apaga dados.** Nunca `down`, `rm` ou `prune`, nem recriar um contêiner.
- **Só para o que é do ambiente ou foi detectado**, com a identidade do processo conferida.
- **Com a opção desativada, nada muda** em relação à entrega 4, nem o custo.
- **A troca do motor leva tudo:** ambientes, inícios em andamento, pedidos pendentes e detectados.

## Contratos

A versão do protocolo continua 1, porque só há acréscimos. A janela aceita um motor sem os campos novos.

### Configuração

`Settings` ganha `autoServices: boolean`, falso por padrão.

### Contêineres

```ts
interface Container {
  id: string                // projeto do Compose, serviço e número; o mesmo depois de recriado
  projectId: string | null  // o projeto do Termo mais específico que contém a pasta
  composeProject: string; service: string; folder: string; files: string[]
  state: 'running' | 'paused' | 'restarting' | 'exited'
  health: 'starting' | 'healthy' | 'unhealthy' | null
  exitCode: number | null
  ports: number[]           // publicadas na máquina
}
```

| Mensagem | Conteúdo |
|---|---|
| campo `containers` de `state`, evento `containers.updated {containers}` | O que deve aparecer, conforme a configuração |
| `container.list` | `{}`; todos os do Compose, para montar um ambiente |
| `container.start`, `container.stop`, `container.restart` | `{id}`; erro do Docker em `docker_failed`, com a mensagem |
| `container.logs` | `{id, cols, rows}`; responde uma sessão do tipo `logs`, só de leitura, que não aparece na lateral e termina quando ninguém a vê |

- `monitor.sample` ganha `containers: {id, cpu, memory}[]`.
- `container.logs`: a janela se liga à sessão em até 10 s, e ela fecha quando a última janela sai. Não vai em `state.sessions` nem gera `session.created`. Os logs terminam quando o contêiner para.
- Sem Docker, a lista fica vazia e volta com ele.
- O motor acompanha `docker events` só com uma janela conectada, e só se a configuração estiver ativada ou houver contêiner em um ambiente. Se o Docker cair, tenta de novo com espera crescente.

### Serviços

`Service` ganha `folder: string`, relativa ao projeto e vazia para a raiz, e `port: number | null`, a porta esperada. `service.add` e `service.update` aceitam os dois.

### Ambientes

```ts
interface Environment { id: string; name: string; items: EnvironmentItem[] }
type EnvironmentItem = { key: string; needs: string[] } & (
  | { type: 'service'; serviceId: string }
  | { type: 'container'; folder: string; files: string[]; service: string }
)
type ItemState = 'stopped' | 'waiting' | 'starting' | 'ready' | 'failed' | 'blocked'
```

| Mensagem | Conteúdo |
|---|---|
| `environment.set` | `{id?, name, items}`; recusa chave repetida, dependência ausente e ciclo |
| `environment.remove` | `{id}`; os serviços ficam |
| `environment.start`, `environment.stop` | `{id}`; responde ao aceitar |
| campo `environments` de `state`, evento `environments.updated` | A lista completa |
| evento `environment.progress`, campo `environmentProgress` de `state` | `{id, phase: 'idle' \| 'starting' \| 'stopping', items: {key, state, detail, code?}[]}` |

- Um contêiner sobe com `docker compose up -d --no-deps --no-recreate` e para com `docker compose stop`.
- Antes de iniciar, confere as portas esperadas. Ocupada: o item falha com `port_in_use` e o nome do programa, se der para saber.
- Pronto, falha em 60 s e ordem de parada: como no design. Parar durante o início cancela o que falta.
- Salvo em `environments.json`.
- Um ambiente está em uso desde que alguém o inicia até pedir para parar, enquanto algo dele roda.
- Um contêiner parado que já existe sobe com `docker start`, e não com o Compose.

### Pedidos do agent

`termod service <list|logs|apply|wait|start|stop|restart>` usa `TERMO_SESSION` e a chave, como `termod hook`, e responde em JSON.

- `apply` lê `{environment?, services: [{name, folder, command, port?, needs?}], containers?: [{name, folder, files?, needs?}]}` da entrada padrão.
- Serviço já cadastrado com o mesmo comando, pasta e porta não pede autorização. Um serviço cadastrado é sempre um comando que a pessoa criou ou autorizou.
- `apply` espera até 100 s. Sem resposta, devolve `{pending: id}`, e o agent usa `wait`.
- `start`, `stop` e `restart` valem para os projetos da sessão e para os ambientes de que eles participam.
- Com a configuração desativada, tudo responde "Automatic services are off."

| Mensagem | Conteúdo |
|---|---|
| campo `requests` de `state`, evento `requests.updated` | `{id, sessionId, agent, environment, items: {name, folder, command, port, change: 'new' \| 'changed' \| 'same', previous?}[], newProjects: string[]}[]` |
| `request.answer` | `{id, accept: boolean, revision}`, com a `revision` do pedido que a pessoa viu; aceitar adiciona os projetos, cadastra e inicia |

O pedido também tem `environmentChange` (`new`, `changed`, `same` ou nulo), e cada item, `type`, `files`, `needs` e `restarts` (aceitar reinicia algo que está rodando). `command` é nulo em contêineres. `request.answer` pode responder `request_changed` (algo mudou; nada rodou, e o pedido precisa ser mostrado de novo), `not_found` ou `internal` (nada foi salvo).

A autorização vale para um agent que usa `termod service`. Ela não é uma barreira contra um programa hostil do mesmo usuário, que pode se conectar ao socket como uma janela, e não cobre o conteúdo dos arquivos que o comando executa.

O pedido também traz `others`, o que mais inicia por já estar no ambiente, e `revision`, que muda com qualquer coisa mostrada.

Um pedido some se a sessão do agent terminar ou a configuração for desativada. Um por sessão: o novo substitui o anterior. Enquanto houver um, o agent fica em `needs`.

### Detecção

```ts
interface Detected { id: string; sessionId: number | null; projectId: string; name: string; command: string; folder: string; ports: number[] }
```

- Um programa é detectado se tem `TERMO_SESSION` no ambiente, está fora da sessão de sistema do terminal, não é de um serviço e abre uma porta. Só no Linux; no macOS, só com os descendentes.
- `detected.stop {id}` e `detected.adopt {id, name, command, folder, port}`, que para o original, cadastra e inicia. Campo `detected` de `state` e evento `detected.updated`.
- `Detected` também tem `title`, só para mostrar, `agent` e `stopping`. `command` é nulo quando não se sabe o comando exato, como em um programa iniciado pelo npm. `detected.adopt` pode falhar com `stop_failed` (nada foi cadastrado) ou `port_in_use` (o original parou, e nada foi cadastrado).
- `Stop` com tarefas em segundo plano: se todas têm um servidor detectado, o status é `done`. Reavaliado quando uma porta abre ou fecha.

## Tarefa 1: contêineres e configuração no motor

- [x] `autoServices` em Configurações do motor.
- [x] Leitura do Docker, projeto de cada contêiner, eventos, iniciar, parar, reiniciar e logs.
- [x] CPU e memória pelo cgroup, e por `docker stats` onde não houver.
- [x] A troca do motor leva os contêineres conhecidos.
- [x] Testes: Docker ausente, parado, lento e com erro; contêiner recriado; pasta com link simbólico; configuração desativada não executa `docker`.

## Tarefa 2: skill e plugins

- [x] Skill no plugin do Claude Code, com versão nova.
- [x] Segundo plugin do Codex, só com a skill. O dos avisos continua igual byte a byte.
- [x] Instalar, atualizar e remover o segundo plugin.
- [x] Testes com agents falsos.

## Tarefa 3: ambientes no motor

- [x] Cadastro, validação e gravação.
- [x] Início por dependência, prontidão, porta ocupada, falha, cancelamento e parada em ordem inversa.
- [x] Item em dois ambientes. Serviço removido sai dos ambientes.
- [x] A troca do motor no meio de um início.

## Tarefa 4: contêineres e configuração na janela

- [x] "Serviços automáticos" em Configurações, com o que ela faz.
- [x] Contêineres no Painel e no Monitor, com logs e ações.

## Tarefa 5: pedidos do agent e detecção no motor

- [x] `termod service` e o pedido pendente.
- [x] Detecção, parada e conversão em serviço.
- [x] Status do agent com servidores detectados.
- [x] Testes: chave errada, comando com quebra de linha ou caractere invisível, pasta fora dos projetos, configuração desativada no meio, sessão encerrada no meio.

## Tarefa 6: ambientes na janela

- [x] Criar, editar, excluir, iniciar e parar, no Painel e no Monitor.
- [x] Andamento de cada item e motivo de falha.
- [x] Pasta e porta no cadastro de serviço.

## Tarefa 7: autorização e detectados na janela

- [x] Pedido com os comandos inteiros, o que mudou e as pastas novas. Aviso para quem está em outra tela.
- [x] Detectados no Painel e no Monitor, com parar e transformar em serviço.

## Tarefa 8: ponta a ponta, revisão, documentação e pacote

- [x] Cenário completo com agent e Docker falsos: pedido, autorização, ordem, logs, sessão fechada e parar tudo.
- [x] Um teste com o Docker real, opcional.
- [x] Revisão independente do diff inteiro e correção do que ela encontrar.
- [x] README, situação da entrega e `lokke check`.
- [x] Gerar o pacote e instalar, sem reiniciar pela pessoa.
