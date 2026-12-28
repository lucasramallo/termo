---
id: mkm0400p
title: "Plano da entrega 4"
status: rascunho
---

# Plano da entrega 4

**Objetivo:** atualizar o Termo com um clique e acompanhar serviços e limites dos agents.

**Base:** [design da entrega 4](../specs/design-da-entrega-4.md). Em caso de dúvida, vale o design.

**Arquitetura:** no Linux, o motor se substitui com `execve`, sem mudar de processo. Um serviço é um cadastro em `services.json` e, quando roda, uma sessão do tipo `service`. O motor mede só quando uma janela pede. Os limites do Claude Code chegam pelo plugin ao motor, e os do Codex são lidos pelo processo principal da janela.

## Ponto de partida

- Branch `entrega-4`, criada a partir da `entrega-3`. Só commits locais, sem push e sem merge.
- A implementação começou em 28/12/2026, a pedido da pessoa, com o design e este plano ainda em rascunho no Lokke.

## Execução

| Tarefa | Depende de | Pode rodar junto com |
|---|---|---|
| 1. Troca do motor | | 2 |
| 2. Leitura dos limites na janela e no plugin | | 1 |
| 3. Serviços, medidas e limites no motor | 1 | 4 |
| 4. Atualização na janela | 1 | 3 |
| 5. Painel e serviços na janela | 3 e 4 | |
| 6. Monitor e limites na janela | 2 e 5 | |
| 7. Ponta a ponta, revisão e documentação | todas | |

- Cada tarefa vai para um subagent de modelo Opus ou menor, sem skills do superpowers. O orquestrador revisa o diff e roda os testes antes de aceitar.
- Tarefas em paralelo não editam os mesmos arquivos: 1 e 3 ficam em `crates/termod`; 2 e 4, em `app/`.
- Teste primeiro, depois a implementação. Um commit local por tarefa.

## Regras

- Valem as regras do `CLAUDE.md`.
- Nada executa o `claude` ou o `codex` reais, nem toca nos dados reais do Termo ou no motor em uso. O teste com os agents reais depende de autorização da pessoa.
- Única dependência nova: `libc` direto no motor, que já vem com as outras. O `Command::exec` da biblioteca padrão altera sinais quando falha.

## O que revisar com mais cuidado

- **Nenhuma sessão perdida em uma troca que falha.** Todo passo antes do `execve` pode ser desfeito.
- **Nenhum terminal vazando** para os programas abertos depois da troca.
- **Parar um serviço encerra tudo que ele iniciou, e nada além disso.**
- **Nenhum dado inventado.** Medida ou limite ausente aparece como ausente.
- **Nenhuma sessão encerrada sem aviso** ao atualizar.

## Contratos

A versão do protocolo continua 1, porque só há acréscimos.

### Troca do motor

| Mensagem | Conteúdo |
|---|---|
| resposta de `hello` | ganha `build: string` e `canReplace: boolean` |
| `engine.replace` | `{binary}`, caminho absoluto. Em caso de sucesso, a conexão fecha sem resposta. Falha: `update_failed`, e nada muda |

- `build` identifica o conteúdo do programa. `termod build` imprime o do próprio arquivo, e a janela compara com o do motor. Motor antigo não envia o campo.
- `termod handoff-check` testa o estado recebido sem tocar em nenhum terminal.
- `canReplace` é verdadeiro só no Linux.

### Serviços

```ts
interface Service { id: string; projectId: string; name: string; command: string }
```

- `Session.kind` ganha `'service'`, e `Session`, `serviceId: string | null`, `stopping: boolean` e `stopped: boolean`. `state` ganha `services`.
- Um serviço encerrado com `stopped` está parado; sem ele, falhou.
- Início e reinício respondem quando a sessão nova existe, o que pode passar de 10 s. Parar enquanto isso cancela o início, com o erro `service_stopped`.
- Se o serviço termina sozinho, o que ele deixou rodando também é encerrado.
- Nome de 1 a 40 caracteres e comando de 1 a 1000, em uma linha cada.

| Mensagem | Conteúdo |
|---|---|
| `service.add` | `{projectId, name, command}`; responde o serviço |
| `service.update` | `{id, name, command}`; vale no próximo início |
| `service.remove` | `{id}`; `service_running` se estiver rodando |
| `service.start` | `{id, cols, rows}`; responde a sessão nova, que substitui a encerrada. Rodando: responde a atual |
| `service.stop` | `{id}`; SIGTERM, até 10 s, depois SIGKILL |
| evento `services.updated` | `{services}`, a lista completa |

Reiniciar é parar, esperar terminar e iniciar, em `service.restart {id, cols, rows}`. Remover um projeto remove os serviços dele.

### Medidas

`monitor.watch {on}` liga e desliga para aquela janela. Evento `monitor.sample`, a cada 2 s:

```ts
{ machine: { cpu: number, memoryUsed: number, memoryTotal: number },
  sessions: { id: number, cpu: number, memory: number, ports: number[] }[] }  // só serviços
```

Memória em bytes. Sem janela pedindo, o motor não mede nada. No Windows, `monitor.watch` responde `unsupported`.

### Limites

```ts
interface LimitWindow { minutes: number | null; kind: string; percentUsed: number; resetsAt: number | null }
interface AgentLimits { agent: 'claude' | 'codex'; windows: LimitWindow[]; readAt: number }
```

Horários em milissegundos desde 1970.

- `termod limits claude` lê a lista da entrada padrão e envia `limits.report {session, key, windows}`. Nunca falha para o agent.
- O motor junta as sessões: vale o `resetsAt` mais novo e, sendo o mesmo, a maior porcentagem. Guarda em memória, leva na troca e publica `limits.updated` e o campo `limits` de `state`.
- Os do Codex ficam no processo principal da janela, lidos por `account/rateLimits/read`.
- A versão do plugin passa a ser por agent. A do Codex não muda, para não pedir nova aprovação.

## Tarefa 1: troca do motor

- [x] `build`, `canReplace`, `termod build` e `termod handoff-check`.
- [x] Trava única em torno dos passos que não podem ser divididos, estado em memória, `execve` e retomada, conforme o protótipo.
- [x] Volta ao programa antigo quando o novo não consegue retomar.
- [x] Testes: shell vivo com o mesmo pid; saída inteira sob carga; entrada na fila; códigos de saída antes, durante e depois; status do agent mantido; nenhum descritor a mais nos filhos; programa ausente, inválido e que falha no teste; sessão sendo encerrada durante a troca.

## Tarefa 2: leitura dos limites na janela e no plugin

- [x] Versão do plugin por agent, e módulo que envia só os limites do Claude Code.
- [x] Leitura dos limites do Codex, com prazo e intervalo mínimo de 1 minuto.
- [x] Testes com `codex` falso: resposta, sem login, chave de API, versão antiga, prazo esgotado, janelas ausentes.

## Tarefa 3: serviços, medidas e limites no motor

- [x] Cadastro em `services.json`, com gravação antes de mudar a memória.
- [x] Iniciar, parar e reiniciar, com encerramento de tudo que o serviço iniciou.
- [x] Medidas e portas no Linux e no macOS.
- [x] `termod limits` e junção dos limites.
- [x] A troca do motor leva serviços, encerramentos em andamento e limites.
- [x] Testes de cada item, com comando que ignora o SIGTERM e comando com filhos.

## Tarefa 4: atualização na janela

- [x] Perceber a versão instalada com o Termo aberto e o motor anterior.
- [x] Aviso, confirmação quando sessões serão encerradas, reabertura da janela e troca do motor.
- [x] Estado "atualizando", que mantém os painéis e guarda o que for digitado.
- [x] Motor anterior a esta entrega: encerrar pelo pid que ele informou e iniciar o novo.

## Tarefa 5: Painel e serviços na janela

- [x] Tipo Serviço em Nova sessão, abas do projeto, lista, edição, exclusão e logs.
- [x] Serviço na lateral, na busca e nos painéis.
- [x] Atalho do Painel, conferido contra as teclas dos agents.

**Teclas, conferidas em 28/12/2026:** Ctrl+Shift+L e Ctrl+Shift+G não aparecem na documentação do Claude Code nem no código do Codex 0.180.0.

## Tarefa 6: Monitor e limites na janela

- [x] Tela Monitor com máquina, limites e serviços, respeitando a área.
- [x] Sinal de limite alto na lateral.
- [x] Atalho do Monitor, conferido contra as teclas dos agents.

## Tarefa 7: ponta a ponta, revisão e documentação

- [x] Cenários: atualizar com um shell vivo; criar, falhar, parar e reiniciar um serviço; ver porta e limites com agents falsos.
- [ ] Revisão independente do diff inteiro (feita) e correção do que ela encontrar.
- [ ] README, situação da entrega e `lokke check`.
- [ ] Gerar o pacote e instalar. Avisar a pessoa de que esta primeira atualização ainda encerra as sessões. Não reiniciar por ela.

## Onde parou, em 28/12/2026

Pausado a pedido da pessoa. As tarefas 1 a 6 estão em commits. A revisão independente foi feita, e as correções da janela também estão em commit.

**Falta corrigir no motor**, com um teste para cada item. Há trabalho parcial, ainda não revisado nem testado, sem commit em `crates/termod`:

- [ ] **Troca que perde as sessões.** Depois do `execve`, a retomada abre o log, relê os arquivos de dados e duplica os terminais. Se isso falha, a volta ao motor antigo falha igual. Levar projetos, serviços e configurações no estado, tornar o log opcional, conferir os descritores livres antes da troca e seguir com as outras sessões se um terminal não puder ser retomado. Foi reproduzido com `services.json`, `projects.json` ou `termod.log` sem permissão, e com 31 sessões e `ulimit -n 256`.
- [ ] **Projetos que somem** após a troca, se `projects.json` estiver corrompido no disco. Mesma correção.
- [ ] **Serviço com filho em outra sessão de terminal** (`setsid`, `detached: true`), que sobrevive ao parar e não é medido. Incluir os descendentes, sem risco de reuso de pid.
- [ ] **Limites:** um tipo repetido ou uma renovação a mais de 400 dias descarta o aviso inteiro. Descartar só esse item.

Depois: todos os testes com motor e janela juntos, README e situação da entrega, pacote, `packaged.spec.ts` e instalação.
