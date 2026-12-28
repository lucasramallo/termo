---
id: rgx89ncq
title: "Design da entrega 5"
status: rascunho
---

# Design da entrega 5

## Objetivo

Pedir "sobe o Revenue" a um agent e ter banco, API, workers e IAM rodando no Termo, cada um com estado, logs, porta, CPU e memória. Tudo continua rodando depois que a sessão do agent fecha. O escopo vem das [entregas do Termo](entregas-do-termo.md) e continua os serviços da [entrega 4](design-da-entrega-4.md).

Ordem de construção:

1. Contêineres do Docker.
2. Ambientes.
3. Serviços criados pelo agent.
4. Detecção do que o agent deixou rodando.

## Fora do escopo

- Requisições por segundo, latência, traces e busca em logs antigos. Aqui, métricas são estado, porta, CPU e memória.
- Subir um ambiente ao abrir o Termo e reiniciar sozinho o que falhar.
- Editar arquivos do Compose, criar contêineres sem Compose e apagar contêineres, volumes ou imagens.
- Preparar o projeto: instalar dependências, criar o `.env` e rodar migrações. O agent faz isso como já faz hoje.
- Outras máquinas (entrega 7).
- Detecção e contêineres no Windows.

## Como funciona

### Configuração

Em Configurações, a opção **Serviços automáticos** vem desativada. Só quem quiser ativa:

| | Desativada | Ativada |
|---|---|---|
| Serviços e ambientes criados pela pessoa | Funcionam | Funcionam |
| Contêineres do Docker | Só os que a pessoa colocar em um ambiente | Aparecem sozinhos no projeto |
| Agent cria e controla serviços | Não. O agent trabalha como hoje | Sim, com autorização |
| Detecção de servidores do agent | Não | Sim |

- Ativar não dispensa a autorização dos comandos.
- Desativar não para nada: o que já foi criado continua cadastrado e rodando. Só deixa de aparecer o que era detectado.
- A mudança vale na hora, inclusive nas sessões abertas que já têm o plugin atualizado.

### Contêineres do Docker

O Compose marca em cada contêiner a pasta de onde ele subiu. Com isso, e com os serviços automáticos ativados, o Termo mostra cada um no projeto certo, não importa quem o iniciou: o agent, a pessoa ou um `make up`.

- **O que aparece:** nome do serviço no Compose, estado, saúde, portas publicadas, CPU, memória e logs.
- **Onde:** no Painel do projeto cuja pasta contém a do Compose, e no Monitor. Contêineres de pastas fora do Termo não aparecem.
- **Parados:** só aparecem os que estão em um ambiente ou que pararam com o Termo aberto. Uma máquina pode ter dezenas de contêineres antigos.
- **Ações:** iniciar, parar, reiniciar e ver os logs. Parar nunca apaga o contêiner nem os dados.
- **Sem Docker, ou com ele parado:** nada muda na tela. O aviso só aparece se um ambiente precisar dele.
- **Erro do Docker**, como porta em uso ou falta de rede livre: o Termo mostra a mensagem dele.

O Termo usa o programa `docker` da pessoa, com o contexto que ela já configurou. As medidas são lidas só com o Painel ou o Monitor à vista.

### Ambientes

Um ambiente é um nome e uma lista do que sobe junto. Os itens podem ser de projetos diferentes:

```
Revenue                                   [ Parar tudo ]
  postgres   contêiner   rodando   5432
  redis      contêiner   rodando   6379
  iam        serviço     rodando   8080   depende de postgres
  api        serviço     rodando   8000   depende de postgres, redis
  worker     serviço     rodando          depende de redis
```

- **Iniciar tudo** respeita as dependências. O que não depende de nada sobe ao mesmo tempo.
- **Quando um item está pronto:** um contêiner, quando fica saudável, ou quando está rodando se não tiver verificação de saúde. Um serviço, quando abre a porta informada, ou quando está rodando se não tiver porta.
- **Se um item falhar ou não ficar pronto em 60 segundos:** o que depende dele não sobe, e o Termo mostra qual foi. O que já subiu continua rodando.
- **Parar tudo** segue a ordem inversa. Se um item também estiver em outro ambiente em uso, ele continua rodando e o Termo diz por quê.
- **Porta ocupada:** antes de iniciar, o Termo confere as portas informadas e diz quem está usando cada uma, se conseguir descobrir. Ele não encerra o outro programa.

O ambiente aparece no Monitor e no Painel de cada projeto que participa. A pessoa pode criar, editar e excluir um ambiente sem um agent. Excluir não apaga os serviços.

### Serviços criados pelo agent

Só com os serviços automáticos ativados. O plugin do Termo ganha uma skill que ensina o agent a usar o Termo para o que precisa ficar rodando, em vez de deixar em segundo plano. Ela usa um comando do próprio Termo, que só funciona dentro de uma sessão dele:

| O agent pode | Precisa de autorização |
|---|---|
| Listar serviços, contêineres e ambientes, e ler estado e logs | Não |
| Parar o que está em um projeto autorizado | Não |
| Criar um serviço ou mudar o comando dele | Sim |
| Iniciar ou reiniciar um serviço já autorizado | Não |
| Criar ou mudar um ambiente | Sim |
| Excluir | Não pode. Só a pessoa exclui |

**Por que autorizar:** um serviço roda fora das permissões e do isolamento do agent. Sem isso, o Termo seria um jeito de contornar as regras que a pessoa definiu no Claude Code ou no Codex.

O pedido aparece no Termo com os comandos exatos, a pasta de cada um e o agent que pediu. O agent manda tudo de uma vez, para a pessoa responder uma só vez:

```
Claude Code quer criar o ambiente Revenue

  iam      ~/Projects/essentia/iam               <comando>
  api      ~/Projects/essentia/revenue-compass   make api
  worker   ~/Projects/essentia/revenue-compass   make worker

[ Autorizar e iniciar ]   [ Recusar ]
```

- A sessão fica em "Precisa de você" até a resposta. Recusar devolve o motivo ao agent.
- A autorização vale para aqueles comandos. Mudar um deles pede de novo.
- Ela não cobre o conteúdo dos arquivos: se o agent mudar o `Makefile` ou o Compose, `make api` continua autorizado e passa a fazer outra coisa. O pedido avisa disso.
- Não há "permitir sempre": um projeto pode ter instruções escritas por outra pessoa, e o agent as segue.
- O Termo só aceita pastas de projetos já adicionados. Se o IAM não estiver no Termo, o pedido oferece adicioná-lo.
- Senhas não entram no comando. A skill orienta o agent a deixá-las no `.env` do projeto.

No Claude Code, exige atualizar o plugin e abrir uma sessão nova. No Codex, a skill é um segundo plugin, instalado pela pessoa em Configurações.

### Detecção do que o agent deixou rodando

Só com os serviços automáticos ativados. O agent pode esquecer de usar o Termo. Quando um programa iniciado em uma sessão abre uma porta, ele aparece no Painel e no Monitor, marcado como "iniciado pelo Claude Code", com porta, CPU, memória e parar.

- **Sem logs:** a saída vai para o agent, e a tela diz isso.
- **Transformar em serviço:** abre o cadastro com o comando preenchido. Ao confirmar, o Termo para o original e inicia o serviço, com logs e reinício.
- **Worker sem porta não é detectado.** Não há como diferenciá-lo com segurança de um teste ou de um build.
- **Ferramentas do próprio agent**, como servidores MCP, ficam de fora.
- **Status do agent:** se tudo que ele deixou em segundo plano são servidores detectados, a sessão fica em "Pronto para revisar", e não em "Trabalhando".

### O que os protótipos mostraram

Feitos em 28/12/2026, com o Claude Code 2.1.358 e o Docker 29.10 reais, no Linux:

| Dúvida | Resultado |
|---|---|
| O agent usa a skill sozinho? | Sim. Mandou os dois serviços do teste em um pedido só. Com a opção desativada, trabalhou como hoje |
| Dá para separar o que o agent iniciou das ferramentas dele? | Sim. Os comandos dele rodam em uma sessão própria do sistema, e os servidores MCP, não. Cada programa carrega o número da sessão do Termo, mesmo depois de se soltar do agent |
| Quanto custa medir contêineres? | 2 ms, lendo do Linux. O `docker stats` leva mais de 1 segundo e fica só para onde não houver outro jeito |

**O Codex não foi testado**, porque a conta é da empresa. Por precaução, a skill dele vai em um plugin separado, para não mexer no plugin dos avisos, e orienta a pedir permissão se o isolamento barrar o comando. Isso só será conferido por quem puder usá-lo.

### Alternativas descartadas

- **Só detectar:** não teria logs nem reinício, e deixaria os workers de fora.
- **Só o agent registrar:** o que ele esquecesse ficaria invisível.
- **Servidor MCP no lugar do comando:** faria o mesmo, com mais um processo por sessão e mais uma configuração em cada agent.
- **Ler o arquivo do Compose para descobrir os contêineres:** mostraria o que deveria existir, e não o que está rodando.
- **Guardar o ambiente em um arquivo do repositório:** serviria para a equipe, mas rodar comandos vindos de um repositório pede outro cuidado. Fica para quando houver necessidade.

## Pronto quando

- Com os serviços automáticos desativados, que é o padrão, nada aparece sozinho e nenhum agent cria serviços.
- Um pedido a um agent, com uma autorização, sobe um sistema com banco, API e worker na ordem certa.
- Cada parte mostra estado, logs, CPU e memória, e porta quando tiver.
- Fechar a sessão do agent e a janela não para nada.
- Parar tudo encerra serviços e contêineres, sem apagar dados.
- Nenhum comando novo de um agent roda como serviço sem a pessoa ver e autorizar.
- Um servidor deixado em segundo plano aparece sozinho e vira serviço com um clique.
- O ambiente Revenue sobe e para no uso diário da pessoa.
