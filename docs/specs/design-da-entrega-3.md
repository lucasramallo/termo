---
id: by5zfd3w
title: "Design da entrega 3"
status: rascunho
---

# Design da entrega 3

## Objetivo

Separar os projetos por área e permitir que abrir, trocar e fechar sessões seja feito pelo teclado. O escopo vem das [entregas do Termo](entregas-do-termo.md), e o visual do seletor de áreas, da página v2 do protótipo.

Ordem de construção:

1. Atalhos novos e dicionário.
2. Áreas.

## Fora do escopo

- Trocar as teclas dos atalhos.
- Um projeto em mais de uma área, áreas dentro de áreas e cores ou ícones de área.
- Buscar texto dentro do terminal, mudar o tamanho da letra e esconder a lateral. São funções novas, e não só atalhos.
- Serviços e Monitor (entrega 4). Worktrees, revisão e tarefas (entrega 5). SSH (entrega 6).

## Como funciona

### Atalhos novos

| Ação | Linux e Windows | macOS |
|---|---|---|
| Abrir o dicionário de atalhos | Ctrl+Shift+/ | Cmd+/ |
| Abrir Terminal, Claude Code ou Codex no projeto atual, sem janela de escolha | Ctrl+Shift+1, 2 ou 3 | Cmd+Option+1, 2 ou 3 |
| Encerrar a sessão em foco | Ctrl+Shift+Q | Cmd+Shift+W |
| Renomear a sessão em foco | Ctrl+Shift+R | Cmd+Shift+R |
| Próxima sessão do projeto, e a anterior | Ctrl+Tab, Ctrl+Shift+Tab | Ctrl+Tab, Ctrl+Shift+Tab |
| Voltar à última sessão usada | Ctrl+Shift+O | Cmd+Shift+O |
| Ir para o painel ao lado | Ctrl+Shift+setas | Cmd+Option+setas |
| Projeto anterior, e o próximo | Ctrl+Shift+PageUp, PageDown | Cmd+Shift+↑, ↓ |
| Abrir Agora, ou voltar ao projeto | Ctrl+Shift+A | Cmd+Shift+A |
| Trocar de área | Ctrl+Shift+S | Cmd+Shift+S |
| Abrir Configurações | Ctrl+Shift+, | Cmd+, |

Os atalhos atuais não mudam. Regras:

- **Encerrar** pergunta antes se a sessão ainda roda, como o X da lateral.
- **Próxima sessão** segue a ordem da lateral, inclui as que estão fora do painel e dá a volta no fim.
- **Última sessão** alterna entre as duas mais recentes, mesmo de projetos diferentes. Combina com o Ctrl+Shift+J: ir até o agent que espera, responder e voltar.
- **Projetos** seguem a ordem da lateral, dentro da área escolhida.
- Com uma janela de diálogo aberta, só valem as teclas dela.

### Como as teclas foram escolhidas

Tudo que o Termo pega deixa de chegar ao programa do terminal. Por isso, os atalhos usam Ctrl+Shift ou Ctrl+Tab. Ficaram de fora:

- Ctrl+Shift+`-`, que desfaz a edição no Claude Code.
- Alt com letras, que o Claude Code e o bash usam.
- Super, Ctrl+Alt e Alt com teclas de função, que são do GNOME.
- Ctrl+Shift+E e Ctrl+Shift+U, usados no Linux para emoji e caracteres especiais.

Um programa que use uma das combinações novas, como um editor com Ctrl+Shift+setas, deixa de recebê-la dentro do Termo.

As teclas foram conferidas na documentação do Claude Code e no código-fonte do Codex, e nenhuma precisou mudar. A única em comum é Ctrl+Shift+A, que no Codex repete o Ctrl+A. O Ctrl+A continua chegando a ele.

### Dicionário de atalhos

Um botão com ícone de teclado fica no rodapé da lateral, ao lado de Configurações, sempre à vista. Ele abre uma janela com todos os atalhos, no visual da busca:

```
Atalhos                                    ×
[ Filtrar atalhos                          ]

Sessões
  Nova sessão                 Ctrl Shift T
  Abrir Claude Code           Ctrl Shift 2
  Voltar à última sessão      Ctrl Shift O
Painéis
  Ir para o painel ao lado    Ctrl Shift ← ↑ ↓ →
...
```

- Grupos: Sessões, Painéis, Projetos e áreas, Terminal, Geral.
- O filtro procura pelo nome da ação e pelas teclas.
- Mostra só as teclas do sistema em uso.
- Inclui o que hoje está só no README, como Shift+Enter, F2 e Ctrl+clique.

A busca passa a mostrar a tecla ao lado de cada ação, e os botões mostram a deles na dica. Tudo sai de uma única lista no código, para o dicionário nunca ficar diferente do que as teclas fazem.

### Áreas

Um projeto pertence a uma área ou a nenhuma. O topo da lateral, onde hoje está "Termo", vira o seletor do protótipo quando há projetos:

- "Todas as áreas" e cada área, com o número de projetos.
- "Nova área".
- Um lápis em cada área, para editar.

**Criar e editar** usam a mesma janela: o nome e a lista de projetos para marcar. Marcar um projeto que já está em outra área o traz para esta, e a lista mostra de onde ele sai. Não há dois nomes iguais, sem diferenciar maiúsculas. Dá para excluir uma área: os projetos continuam no Termo, sem área.

**Mover um só projeto** também funciona com o botão direito nele, em "Mover para área".

**Escolher uma área** mostra só os projetos dela na lateral e em Agora, e abre o último projeto usado nela. Um projeto adicionado com uma área escolhida entra nela. Projeto sem área aparece só em "Todas as áreas".

**Nada fica escondido:**

- Notificações, avisos dentro do Termo e Ctrl+Shift+J valem para todas as áreas.
- O número ao lado de Agora conta todas as áreas. Se houver espera em outra, a tela diz, por exemplo, "1 sessão espera você em outra área", com um botão para ver.
- A busca encontra tudo.
- Abrir uma sessão ou um projeto de fora troca o seletor para a área dele, ou para "Todas as áreas" se não tiver uma.

### Onde ficam os dados

- **O nome da área** fica em cada projeto, no arquivo que o motor já mantém. Uma área existe enquanto tiver projeto, então não há área vazia para cuidar. Projetos salvos antes continuam valendo, sem área.
- **A área escolhida** fica na janela, junto com a disposição dos painéis.
- **Motor antigo em uso:** o seletor não aparece até o motor reiniciar. Os atalhos funcionam sem isso.

### Alternativas descartadas

- **Áreas só na janela, sem mudar o motor:** dispensaria reiniciar o motor, mas a organização se perderia com os dados da janela, e os projetos e as áreas ficariam em lugares diferentes.
- **Áreas como pastas na lateral:** todas ficariam sempre à vista, sem o foco em uma só, e o protótipo já resolveu com o seletor.
- **Tecla de prefixo, como no tmux:** daria mais combinações, mas cada ação pediria dois toques e um modo para aprender.

## Pronto quando

- Dá para abrir um agent, trocar de sessão, painel, projeto e área, renomear e encerrar sem usar o mouse.
- O dicionário abre pelo botão e pela tecla, e um teste confere que cada item da lista faz o que diz.
- Escolher uma área filtra a lateral e Agora, e um agent de outra área que precise de você continua sendo avisado.
- Áreas e projetos continuam iguais depois de reiniciar o motor.
- As teclas que não são do Termo continuam chegando ao terminal.
