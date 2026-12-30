# Termo

Terminal de desktop para trabalhar com agents de código: projetos na lateral, até quatro painéis com terminal, Claude Code ou Codex, e sessões que continuam vivas quando a janela fecha. A janela é feita com Electron, React e xterm.js; o motor, `termod`, é escrito em Rust.

![Demonstração do Termo: um projeto é adicionado, um agent pede para subir banco, API e web, a pessoa autoriza, acompanha no Monitor e responde a quem espera](docs/assets/demo.webp)

## Destaques

- **Projetos e painéis:** até quatro sessões na tela, com [áreas](#áreas) para separar trabalho e pessoal.
- **[Status dos agents](#status-dos-agents):** veja quem precisa de você, quem trabalha e quem terminou.
- **[Sessões que continuam vivas](#sessões):** fechar a janela não encerra nada.
- **[Serviços](#serviços), [ambientes](#ambientes) e [limites](#limites-dos-agents):** porta, CPU, memória, logs e o uso do seu plano. Se você quiser, os agents [criam os serviços](#serviços-automáticos) com a sua autorização.

![Termo com quatro painéis de um projeto: dois do Claude Code, um do Codex e um terminal, cada agent com o seu status](docs/assets/termo.png)

A tela **Agora** reúne o que espera por você em todos os projetos:

![Tela Agora, com uma sessão que precisa de resposta, uma trabalhando e uma pronta para revisar](docs/assets/agora.png)

<sub>As imagens usam projetos de demonstração e programas falsos no lugar do Claude Code e do Codex.</sub>

## Requisitos

- Node 24 (a versão está em `.nvmrc`) e npm
- Rust estável, instalado pelo [rustup](https://rustup.rs), e um compilador C (`sudo dnf install gcc` no Fedora)
- Para usar as sessões de agent, os comandos `claude` e `codex` no PATH do seu shell

## Instalar no Fedora

```sh
git clone https://github.com/lucasramallo/termo.git
cd termo
nvm install                      # ou outra forma de ter o Node 24
cd app
npm ci
npm run dist                     # gera o pacote em app/dist/linux-unpacked
cd ..
./scripts/install-local.sh
```

A instalação é só para o seu usuário, sem `sudo`. O Termo aparece no menu de aplicativos e também abre com `~/.local/bin/termo`.

| Caminho | Conteúdo |
| --- | --- |
| `~/.local/share/termo/app` | O programa |
| `~/.local/bin/termo` | Comando para abrir pelo terminal |
| `~/.local/share/applications/local.termo.Termo.desktop` | Entrada do menu |

## Atualizar

Atualize o código e repita `npm ci`, `npm run dist` e `./scripts/install-local.sh`, com o Termo aberto ou não. O rodapé da lateral passa a mostrar "Nova versão instalada", em até um minuto. Clique em **Reiniciar para atualizar**: a janela abre de novo e o motor é trocado.

- **No Linux, as sessões continuam vivas**, com os programas rodando. A versão nova é testada antes da troca. Se ela falhar no teste, nada muda e o Termo diz o motivo.
- **No macOS, no Windows e vindo de uma versão sem este botão**, a troca encerra as sessões. O Termo pergunta antes se houver alguma em andamento.
- Vindo de uma versão sem o botão, feche e abra o Termo uma vez depois de instalar. Ele aparece em seguida, para trocar o motor.

A versão antiga fica no disco até a próxima instalação em que ela já não esteja em uso.

## Desinstalar

```sh
./scripts/uninstall-local.sh
```

Feche o Termo antes: com a janela aberta, o script avisa e não remove nada. Ele remove só o que o instalador criou. Projetos, layout e log ficam no disco.

## Atalhos

O botão de teclado, no rodapé da lateral, abre esta lista no Termo, com um filtro por nome ou tecla.

| Ação | Linux e Windows | macOS |
| --- | --- | --- |
| Nova sessão | Ctrl+Shift+T | Cmd+T |
| Abrir Terminal, Claude Code ou Codex no projeto atual | Ctrl+Shift+1, 2 ou 3 | Cmd+Option+1, 2 ou 3 |
| Ir para a próxima sessão que precisa de você | Ctrl+Shift+J | Cmd+J |
| Voltar à última sessão | Ctrl+Shift+O | Cmd+Shift+O |
| Próxima sessão do projeto | Ctrl+Tab | Ctrl+Tab |
| Sessão anterior do projeto | Ctrl+Shift+Tab | Ctrl+Shift+Tab |
| Renomear a sessão em foco | Ctrl+Shift+R | Cmd+Shift+R |
| Renomear a sessão selecionada na lateral | F2 | F2 |
| Encerrar a sessão em foco | Ctrl+Shift+Q | Cmd+Shift+W |
| Ir para o painel ao lado | Ctrl+Shift+setas | Cmd+Option+setas |
| Ir para o painel 1 a 4 | Alt+1 a Alt+4 | Cmd+1 a Cmd+4 |
| Focar em um painel ou voltar à grade | Ctrl+Shift+M | Cmd+M |
| Tirar da tela (a sessão continua) | Ctrl+Shift+W | Cmd+W |
| Projeto anterior | Ctrl+Shift+PageUp | Cmd+Shift+↑ |
| Próximo projeto | Ctrl+Shift+PageDown | Cmd+Shift+↓ |
| Trocar de área | Ctrl+Shift+S | Cmd+Shift+S |
| Abrir Agora ou voltar ao projeto | Ctrl+Shift+A | Cmd+Shift+A |
| Abrir o Monitor ou voltar ao projeto | Ctrl+Shift+G | Cmd+Shift+G |
| Alternar entre Terminais e Painel | Ctrl+Shift+L | Cmd+Shift+L |
| Copiar a seleção | Ctrl+Shift+C | Cmd+C |
| Colar | Ctrl+Shift+V | Cmd+V |
| Quebra de linha no Claude Code e no Codex | Shift+Enter | Shift+Enter |
| Abrir um link do terminal | Ctrl+clique | Cmd+clique |
| Buscar sessão, projeto ou ação | Ctrl+Shift+K | Cmd+K |
| Abrir Configurações | Ctrl+Shift+, | Cmd+, |
| Abrir os atalhos do teclado | Ctrl+Shift+/ | Cmd+/ |

Encerrar pergunta antes se a sessão ainda roda. No Linux e no Windows, as combinações com Ctrl+Shift desta lista ficam com o Termo e não chegam ao programa do terminal; as mesmas letras só com Ctrl, como Ctrl+R, chegam.

## Histórico

O **Histórico**, na lateral, lista as conversas do Claude Code nos seus projetos, também as abertas fora do Termo. Clique em uma para continuar de onde parou, em uma sessão nova. Se ela já está aberta no Termo, o clique leva até ela.

- A lista vem dos arquivos do próprio Claude Code, lidos só ao abrir a tela. Conversas que ele apagar somem daqui.
- Vale para conversas iniciadas na pasta do projeto, até as 100 mais recentes de cada um. As do Codex ainda não aparecem.
- Saber que uma conversa está aberta depende dos avisos do Claude Code, ativados em **Agora**, a não ser nas que foram abertas pelo Histórico.

## Áreas

Uma área separa projetos, como os do trabalho e os pessoais. Com pelo menos um projeto, o topo da lateral mostra a área escolhida. Clique nele para trocar de área, criar uma em "Nova área" ou editar uma pelo lápis. Para mover um só projeto, clique nele com o botão direito.

- Com uma área escolhida, a lateral, a tela **Agora** e os serviços do **Monitor** mostram só os projetos dela, e um projeto novo entra nela. Projetos sem área aparecem em "Todas as áreas".
- Os avisos, o número ao lado de Agora, a busca e o atalho para a próxima sessão que precisa de você valem para todas as áreas. Abrir algo de outra área troca a área escolhida.
- Cada projeto fica em uma só área. Excluir uma área não remove os projetos dela.

## Serviços

Um serviço é um comando que fica rodando no projeto, como `npm run dev`. Crie um em **Nova sessão**, no tipo Serviço, ou na aba **Painel** do projeto, que mostra porta, CPU, memória e logs.

- O serviço continua cadastrado quando está parado. O Termo não inicia nem reinicia serviços sozinho.
- **Parar** pede que ele termine e força depois de 10 segundos, com tudo que o comando iniciou, até um navegador aberto por ele. O mesmo vale para o que sobrar quando ele termina sozinho. Por isso, não use `&` no fim do comando.
- Escapa só um programa que se desliga do terminal e do comando logo ao iniciar, como um daemon ou `setsid programa &`. Esse precisa ser encerrado à mão.
- A porta é descoberta pelo que o serviço abriu. Clique nela para abrir `localhost` no navegador.
- Em CPU, 100% é um núcleo inteiro. A memória é aproximada.
- Um comando que só abre um contêiner, como `docker compose up`, mostra os logs, mas não a porta, a CPU e a memória do contêiner. Para isso, use um [ambiente](#ambientes) ou os [serviços automáticos](#serviços-automáticos).
- O comando fica salvo como texto em `services.json`. Não coloque senhas nele.

A tela **Monitor** junta o uso da máquina, os limites dos agents e os serviços, contêineres e ambientes de todos os projetos.

## Ambientes

Um ambiente junta o que sobe junto: serviços, de um ou mais projetos, e contêineres do Docker Compose. Crie um em **Novo ambiente**, no Painel, e diga do que cada item depende.

- **Iniciar tudo** segue essa ordem. Um serviço com porta esperada está pronto quando ela abre; um contêiner, quando o Docker o dá como saudável ou, sem essa checagem, quando está rodando. Um contêiner que o Compose só espera terminar, como o de uma migração, precisa terminar com código 0.
- **Parar tudo** para só o que é do ambiente, na ordem inversa. O que outro ambiente em uso precisa continua rodando.
- O Termo cria, inicia e para contêineres, mas nunca remove contêineres, volumes, redes ou imagens. Excluir um ambiente não para nem apaga o que há nele. Para tirar só um item, use **Remover do ambiente**, no menu dele.
- Um contêiner tem porta, CPU, memória e logs, como um serviço. "Encerrado à força, código 137" pode ser uma parada que demorou ou falta de memória: o Termo não sabe qual.

## Serviços automáticos

Vêm desligados. Para ligar, abra **Configurações** e, em Serviços, ative **Serviços automáticos**. Desligar não para o que está rodando. Ligados:

- **Contêineres:** os que o Docker Compose criou em uma pasta de um projeto aparecem no Painel dele. Um que já estava parado antes de o Termo abrir só aparece se fizer parte de um ambiente.
- **Servidores detectados:** um programa com porta aberta que um agent deixou rodando fora do terminal aparece em "Deixados rodando por agents", sem logs. Dá para parar ou transformar em serviço, o que o inicia de novo com o comando que você conferir.
- **Serviços criados por agents:** peça, por exemplo, "sobe o projeto", e o agent pede ao Termo os serviços e contêineres de que precisa. Eles continuam rodando depois que a sessão do agent termina.

### O que você autoriza

Cada pedido mostra os comandos, as pastas, os arquivos do Compose e o que mais inicia junto. Nada roda antes de você autorizar, e não há "permitir sempre". O que já foi autorizado e não mudou inicia sem perguntar de novo, também a pedido de outra sessão.

- A autorização vale para os comandos, não para o conteúdo dos arquivos. `make dev` ou um arquivo do Compose rodam o que o arquivo disser na hora de iniciar, mesmo que ele mude depois.
- Ela organiza o que os agents fazem, mas não é uma barreira de segurança: um programa mal-intencionado que rode com o seu usuário pode iniciar o que quiser sem passar pelo Termo.
- Um agent não consegue excluir serviços, contêineres ou ambientes pelo Termo.

### Claude Code e Codex

- **Claude Code:** usa o mesmo plugin dos [avisos](#status-dos-agents). Se ele aparecer como desatualizado em Configurações, atualize e abra uma sessão nova.
- **Codex:** usa um segundo plugin, opcional e separado dos avisos: **Serviços pelo Codex**, em Configurações. Precisa do processo próprio do Codex e vale para sessões novas. Só foi testado com um Codex simulado, nunca com o verdadeiro.

### Onde funciona

A detecção de servidores só é completa no Linux. No macOS, ela só encontra o que ainda descende do terminal. No Windows, nada disso está disponível.

## Limites dos agents

O Monitor mostra quanto você já usou de cada limite do plano e quando ele renova. O item na lateral fica âmbar a partir de 80% e vermelho a partir de 95%.

- **Claude Code:** precisa da versão 2.1.287 ou mais nova, de um plano por assinatura e do plugin do Termo. Se ele aparecer como desatualizado em Configurações, atualize e abra uma sessão nova. O valor chega depois de cada resposta.
- **Codex:** precisa dos avisos ativados e do login do ChatGPT. O Termo pergunta ao próprio Codex, que consulta o servidor dele, no máximo uma vez por minuto.

O Termo não lê suas credenciais. Com chave de API não há limites para mostrar.

## Status dos agents

O Termo mostra quando o Claude Code ou o Codex precisa de você, trabalha, termina ou falha. O status vem do próprio agent, por um plugin que você ativa na tela **Agora** ou em **Configurações**. Funciona também com `claude` ou `codex` digitado em um Terminal do Termo.

- **Claude Code:** clique em "Ativar" e abra uma sessão nova.
- **Codex:** clique em "Ativar", abra o Codex, digite `/hooks` e aprove os avisos do Termo. O status aparece a partir do primeiro pedido.

Ativar altera `~/.claude` ou `~/.codex`, pelos comandos de plugin do próprio agent. "Remover", em Configurações, desfaz a instalação e mantém seus outros plugins e hooks. Remova os avisos antes de desinstalar o Termo.

Dentro do Termo, o Codex roda com `--no-daemon`: sem isso, ele usa um servidor compartilhado com os outros terminais, e o status poderia ir para a sessão errada. Dá para desligar em Configurações, mas o Codex fica sem status.

O status não aparece dentro do `tmux`, no Windows, nem com `codex` digitado em um shell que não seja o bash.

## Onde ficam os dados

| | Linux | macOS |
| --- | --- | --- |
| Projetos e suas áreas (`projects.json`), serviços (`services.json`), ambientes (`environments.json`), configurações (`settings.json`) e log do motor (`termod.log`) | `~/.local/share/termo` | `~/Library/Application Support/termo` |
| Disposição dos painéis e área escolhida (`layout.json`) e plugins dos agents (`agent-plugins`, com uma pasta para cada um: `claude`, `codex` e `codex-services`) | `~/.config/Termo` | `~/Library/Application Support/Termo` |

No Linux, `XDG_DATA_HOME` e `XDG_CONFIG_HOME` mudam esses lugares. A janela não grava log em arquivo: para ver as mensagens dela, abra pelo terminal com `~/.local/bin/termo`.

## Sessões

- Fechar a janela não encerra nada: o motor continua com as sessões, e ao abrir de novo elas voltam com os últimos 2 MiB de saída de cada uma.
- Ao sair do Claude Code ou do Codex, o painel vira um terminal comum na pasta do projeto. Para fechar a sessão, use o X, o atalho de encerrar ou `exit`.
- Sem sessões rodando e sem janela por 60 segundos, o motor se encerra sozinho. A última saída das sessões encerradas some com ele.
- Sair da conta do sistema (logout) ou reiniciar o computador encerra as sessões. Os projetos, os serviços, os ambientes, as áreas e a disposição ficam salvos.

## Encerrar o motor à mão

```sh
pkill -x termod
```

Isso encerra todas as sessões. Só é preciso se o botão de atualizar não resolver: rode o comando e abra o Termo de novo.

## Desenvolvimento

```sh
cargo build                      # o motor que o app usa em desenvolvimento
cd app
npm ci
npm run dev                      # abre a janela
```

Antes de um commit, na raiz:

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

E em `app/`:

```sh
npm run typecheck
npm test
npm run test:e2e                 # compila e testa o app com o motor, sem abrir janela na tela
```

Os testes de ponta a ponta usam pastas temporárias e programas falsos no lugar de `claude`, `codex` e `docker`. Para testar o pacote gerado por `npm run dist` (só no Linux), em `app/`:

```sh
TERMO_PACKAGED="$PWD/dist/linux-unpacked/termo" npx playwright test packaged
```

| Caminho | Conteúdo |
| --- | --- |
| `crates/termod` | Motor em Rust |
| `app/src/main` | Processo principal do Electron |
| `app/src/preload` | Ponte entre o processo principal e a interface |
| `app/src/renderer` | Interface em React |
| `app/e2e` | Testes de ponta a ponta |
| `scripts` | Instalação local |
| `docs/` | Specs, planos, decisões (ADRs) e protótipo |

## Limitações conhecidas

- Só foi testado no Fedora. macOS e Windows não foram testados, e não há instalador para eles.
- Os serviços pelo Codex só foram testados com um Codex simulado.
- Leitores de tela não leem a saída dos terminais.
- Em distribuições que restringem namespaces de usuário (Ubuntu 23.10 ou mais novo, por exemplo), o Electron pode não abrir a partir desta instalação.
- O instalador recusa uma pasta pessoal com `%` no caminho.
- Ao atualizar no Linux, resta um risco pequeno: se o motor novo passar no teste e quebrar logo depois de assumir, as sessões se perdem.
