---
id: gxgvhtz0
title: "Design da entrega 4"
status: rascunho
---

# Design da entrega 4

## Objetivo

Acompanhar e controlar os serviços locais e os limites dos agents sem sair do Termo, e colocar uma versão nova em uso com um clique. O escopo vem das [entregas do Termo](entregas-do-termo.md), e o visual, da página v2 do protótipo.

Ordem de construção:

1. Atualização com um clique.
2. Serviços e aba Painel.
3. Tela Monitor e limites dos agents.

## Fora do escopo

- Procurar e baixar versões novas. Depende de onde elas serão publicadas.
- Worktrees, revisão e tarefas (entrega 6). SSH e outras máquinas (entrega 7).
- Iniciar serviços sozinho e reiniciar os que falham. A ordem entre eles fica para a entrega 5.
- Notificação do sistema para serviço que falhou ou limite alto.
- Contexto usado por agent e filtro "Só problemas" dos logs, que estão no protótipo.
- CPU, memória e porta no Windows. Iniciar, parar e ver os logs funciona.

## Como funciona

### Atualização com um clique

O Termo tem a janela e o motor. O motor mantém as sessões vivas quando a janela fecha, e por isso continuava antigo depois de uma instalação.

O aviso aparece no rodapé da lateral quando:

- uma versão foi instalada com o Termo aberto; ou
- a janela já é nova, e o motor ainda é o anterior.

```
Nova versão instalada
[ Reiniciar para atualizar ]
```

O botão troca a janela, se for preciso, e o motor. O que acontece com as sessões:

| Situação | Sessões |
|---|---|
| Linux, motor com suporte à troca | Continuam vivas |
| Motor anterior a esta entrega | São encerradas |
| macOS, até a troca ser testada nele | São encerradas |
| Windows | São encerradas |

Quando a troca encerra sessões que ainda rodam, o Termo pergunta antes e diz quantas são. Nada é atualizado sem o clique.

**Como as sessões sobrevivem:** o motor guarda o estado em memória e passa a executar o programa novo no mesmo processo. Os terminais continuam abertos e os programas não percebem. Um protótipo confirmou isso no Linux: o shell ficou vivo, nenhuma saída se perdeu ou repetiu, e os códigos de saída chegaram certos.

**Se a versão nova não servir:** ela é testada com o estado real antes da troca. Se falhar, o motor antigo continua com tudo como estava e o Termo avisa. Resta um risco pequeno: se o programa novo passar no teste e quebrar no instante da troca, as sessões se perdem.

Durante a troca, os painéis ficam na tela e o que for digitado é entregue depois.

### Serviços

Um serviço é um nome e um comando salvos em um projeto, como "api" e `npm run dev`. Ele continua cadastrado quando está parado e depois de reiniciar o motor.

- **Criar:** em Nova sessão, tipo Serviço, ou na aba Painel. O serviço inicia ao ser criado.
- **Iniciar, parar e reiniciar:** no Painel e no Monitor.
- **Editar e excluir:** no Painel. Excluir um que está rodando pergunta antes.
- **Parar** pede ao serviço que termine e espera até 10 segundos antes de forçar. Vale para o comando e tudo que ele iniciou, menos um programa que se desliga do terminal e do comando logo ao iniciar, como um daemon.
- **Estados:** rodando, parando, parado e falhou. Falhou é quando ele termina sozinho com erro.

O comando roda na pasta do projeto, pelo shell da pessoa, como as sessões. Os logs são a saída do terminal do serviço, que também aparece na lateral e pode ir para um painel. Depois de parar, os últimos logs ficam disponíveis até ele iniciar de novo.

### Aba Painel

O topo de cada projeto ganha as abas Terminais e Painel, como no protótipo. O Painel mostra:

- os serviços do projeto, com estado, comando, porta, gráfico de CPU, memória e ações;
- os logs do serviço escolhido.

A porta é descoberta pelo que o serviço abriu, sem configuração. Clicar nela abre `http://localhost:porta` no navegador.

### Tela Monitor

Fica na lateral, abaixo de Agora:

- **Esta máquina:** CPU e memória.
- **Limites dos agents.**
- **Serviços** de todos os projetos, ou só os da área escolhida.

As medidas são lidas a cada 2 segundos, e só com o Painel ou o Monitor à vista. Nos serviços, 100% de CPU é um núcleo inteiro, e a memória é aproximada. Um serviço dentro do Docker não mostra o uso nem a porta do contêiner, porque ele não pertence ao comando iniciado pelo Termo.

### Limites dos agents

Para cada agent, uma barra por janela de limite, com a porcentagem usada e quando renova:

```
Claude Code
  5 horas    ████░░░░░░  38%   renova às 18:00
  Semana     ███████░░░  71%   renova sex, 09:00
Codex
  Semana     ██░░░░░░░░  22%   renova seg, 14:00
```

- Aparecem só as janelas que o plano tem.
- Sem dado, o Termo diz o motivo, como "Aparece depois da primeira resposta do Claude Code". Nunca mostra 0% no lugar de um dado que falta.
- Passada a hora de renovar, o valor antigo sai.
- Um valor com mais de 10 minutos mostra a idade.
- A partir de 80%, o item Monitor da lateral ganha um sinal âmbar, e a partir de 95%, vermelho.

De onde vêm os números:

- **Claude Code:** o plugin do Termo recebe do próprio Claude Code os limites depois de cada resposta. A status line da pessoa não muda. É preciso atualizar o plugin e abrir uma sessão nova. Exige Claude Code 2.1.287 ou mais novo.
- **Codex:** o Termo pergunta ao programa do Codex, que consulta o servidor dele com o login da pessoa. Isso acontece ao abrir o Termo, quando um Codex termina e, com o Monitor à vista, ao abrir a tela e a cada 5 minutos. Nunca mais de uma vez por minuto. Só com os avisos do Codex ativados no Termo.

O Termo não lê credenciais nem fala com os servidores da Anthropic ou da OpenAI.

### Atalhos

| Ação | Linux e Windows | macOS |
|---|---|---|
| Abrir o Monitor, ou voltar ao projeto | Ctrl+Shift+G | Cmd+Shift+G |
| Alternar entre Terminais e Painel | Ctrl+Shift+L | Cmd+Shift+L |

### Alternativas descartadas

- **Passar os terminais para um motor novo, em outro processo:** protege melhor de um programa novo que quebre, mas perde o código de saída das sessões e o controle seguro para encerrá-las.
- **Atualizar o motor sozinho ao abrir a janela:** dispensaria o clique, mas a pessoa não escolheria a hora, e em alguns casos as sessões se encerram.
- **Status line para os limites do Claude Code:** substituiria a que a pessoa já usa.
- **Arquivos de conversa do Codex:** funcionariam sem rede, mas o formato não é estável e o dado só muda quando o Codex responde.

## Pronto quando

- Instalar uma versão e clicar no botão coloca janela e motor novos em uso, sem terminal, e no Linux os programas abertos continuam rodando.
- Uma versão nova com defeito, detectada no teste, não encerra nenhuma sessão.
- Dá para criar, iniciar, parar e investigar um serviço sem sair do Termo, e parar não deixa processos para trás.
- Porta, CPU e memória aparecem para um servidor local.
- Os limites conferem com os que o Claude Code e o Codex mostram.
