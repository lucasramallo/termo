---
id: vmeghvd3
title: "ADR-001: Electron na janela e Rust no motor"
status: aprovado
approved_hash: d6c86f8fc4dd11e44b9407c16a51f32ff41a974b649e0851f3c112413e31774f
---

# ADR-001: Electron na janela e Rust no motor

## Contexto

O Termo é um terminal para trabalhar com agents. O [protótipo](https://claude.ai/artifact/E8sbmrcsDPm5p3uKt93Txm) (página v2) tem até 4 terminais lado a lado, mas a maior parte é interface comum: Agora, Painel, Tarefas, Monitor e busca.

O uso principal é no Fedora. O app também será distribuído para outras distribuições Linux, macOS e Windows.

## Decisão

O Termo terá duas partes, em processos separados:

- **Motor, em Rust:** cuida dos terminais e das sessões. Nas entregas seguintes, também de worktrees, serviços, CPU e memória.
- **Janela, em Electron, TypeScript e xterm.js:** mostra as sessões e envia comandos ao motor.

## Alternativas consideradas

| Opção | A favor | Por que não |
|---|---|---|
| Tauri | App mais leve, também com Rust | No Linux usa WebKitGTK, e a [documentação do Tauri](https://v2.tauri.app/develop/debug/linux-graphics/) avisa que terminais com WebGL podem ficar lentos. O Fedora é o uso principal |
| Rust nativo com GPUI | Maior potencial de velocidade; o Warp mostra que o caminho em Rust funciona | Toda a interface seria refeita do zero, e a primeira versão usável demoraria bem mais |

## Consequências

- A janela usa o mesmo Chromium em todos os sistemas.
- O visual do protótipo, feito em HTML, pode ser aproveitado.
- As sessões podem continuar vivas quando a janela fecha.
- O app fica maior e usa mais memória do que uma versão nativa.
- O projeto passa a ter duas linguagens e um protocolo entre os processos para manter.
- A janela pode ser trocada no futuro sem refazer o motor.
