# Etapa | `<etapa, por exemplo spec-pedidos>`

<!--
Estado de uma etapa fora de uma entrega: configuração, início do projeto, uma spec (criar, evoluir ou auditar), a arquitetura (sugerir, validar ou auditar), o rascunho de um plano antes de a entrega ter progresso.md, ou a escrita de uma issue. Mora em `.baco/logs/retomada/<etapa>.md`, que o git ignora: é o rascunho de trabalho do condutor, e não vai para o repositório. O que vale para o projeto continua nos documentos da fase (spec, QA, catálogo, ADR, plano).

- Quem escreve: só o condutor. Atualize a cada passo que termina, a cada revisão que volta, a cada achado tratado e antes de qualquer troca de conversa. Uma conversa nova continua daqui, sem precisar ler a anterior.
- Situação: `rodando`, `parado para conversa nova`, `parado na aprovação` (chegou à parada da fase e mandou a mensagem única), `parado por pergunta` (só caso crítico, quando nada mais da etapa pode andar sem a pessoa), `parado a pedido` ou `fim` (etapa aprovada e juntada; o arquivo pode ser apagado).
- Quem começa ou retoma escreve primeiro `rodando` (ou mantém `não` na conversa com a pessoa) e o seu link em Conversa condutora. Uma conversa nova só assume sem perguntar se a situação é `parado para conversa nova`, ou `rodando` sem atualização há mais de 6 horas; com `rodando` mais recente, pergunta à pessoa se outra conversa ainda está trabalhando.
- Execução autônoma: `sim` do fim da conversa com a pessoa até a parada da fase; `não` enquanto a conversa com a pessoa ainda está aberta (entrevista, perguntas). Com `sim` e `rodando`, o gancho do BACO impede a conversa condutora de perguntar ou encerrar no meio.
- Início da etapa: a hora (de `date`) em que a etapa começou, para medir o custo dela no fim (`baco cost measure --since`), mesmo depois de trocas de conversa.
- Decisões do agente levam "decidido pelo agente, conferir no fim", com a alternativa descartada e o que muda com ela.
-->

## Retomada

- **Atualizado em:** `<AAAA-MM-DD HH:MM>`
- **Etapa:** `<fase e modo, em palavras simples; por exemplo: fase 2 (Especificação), evoluir a spec de pedidos>`
- **Alvo:** `<arquivos da etapa: docs/specs/spec-pedidos.md, docs/qa/cenarios-qa-spec-pedidos.md>`
- **Ramo:** `<docs/<nome>>`
- **Início da etapa:** `<AAAA-MM-DD HH:MM>`
- **Situação:** `<rodando, parado para conversa nova, parado na aprovação, parado por pergunta, parado a pedido ou fim>`
- **Execução autônoma:** `<sim ou não>`
- **Conversa condutora:** `<link ou identificador da conversa que conduz a etapa; quem assume põe o seu primeiro e guarda o anterior como "(antes: ...)">`
- **Passo atual:** `<por exemplo: 3 de 5, tratamento dos achados do leitor frio>`
- **Próximo passo:** `<o que a próxima conversa faz primeiro>`
- **Trocas de conversa:** `<AAAA-MM-DD HH:MM, conversa anterior <identificador>, conversa nova "<título>"; uma linha por troca, ou "nenhuma">`

### Feito

- `<passo concluído, com o que mudou: "spec escrita na versão 2.1, QA e catálogo atualizados", "validate-spec saída 0">`

### Relatórios das revisões

| Papel | Relatório | Achados | Tratamento |
|---|---|---|---|
| `<leitor frio>` | `<.baco/logs/revisoes/cold-reader-spec-pedidos-01.md>` | `<N lacunas, M perguntas>` | `<feito, em andamento ou a fazer>` |

### Tratamento dos achados

Uma linha por achado. Tratamento: corrigir, contestar (com a evidência), escalar (a pessoa decide) ou recusar como detalhe. Estado: `aplicado`, `a aplicar` ou `para a pessoa`.

| Relatório | Achado | Tratamento | Motivo | Estado |
|---|---|---|---|---|
| `<cold-reader-01>` | `<L-03, o que o achado diz em poucas palavras>` | `<corrigir>` | `<por quê>` | `<aplicado>` |

### Decisões do agente

- `<o que foi decidido> (decidido pelo agente, conferir no fim; alternativa: <a outra opção e o que muda com ela>)`

### Perguntas para a pessoa

Só dúvida de produto que sobrou, ou caso crítico, cada uma com a recomendação. Vão todas na mensagem única da parada da fase.

- `<a pergunta, em uma frase, com a tela ou a situação> Recomendo: <opção e motivo>. Parte que espera: <o que fica parado até a resposta, ou "nada">`

### Instruções da pessoa

- `<AAAA-MM-DD HH:MM: o que a pessoa pediu ou decidiu durante a etapa>`
