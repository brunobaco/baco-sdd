## Revisão enxuta: quando um achado exige correção

Este projeto usa a revisão enxuta. Um `crítico` sempre exige correção. Um `importante` só exige correção quando diz, na marca `[cita: ...]`, o que ele quebra:

- um critério de aceite desta entrega que falha: `[cita: CA-001]`, com o código do critério como aparece na especificação;
- ou um item de "sempre olhar" deste projeto: `[cita: foco: <item>]`, com o texto do item igual ao da lista abaixo.

Itens de "sempre olhar" deste projeto:
{{SEMPRE_OLHAR}}

Um achado sobre teste ou prova (`[impacto: prova]`) exige correção só quando cita o critério ou o item cuja prova está inválida. Um `importante` sem citação válida fica registrado como pendência e não vira correção: use isso para o que é real e pode esperar. Critério marcado como fora desta entrega não conta.

A marca vem depois da gravidade e do impacto, antes do local:

- [importante] [impacto: promessa] [cita: CA-002] caminho/arquivo.ts:12 - a lista não mostra o item recém-criado
- [importante] [impacto: risco] [cita: foco: permissão no servidor] caminho/api.ts:30 - a rota apaga sem conferir o dono

O que você notar e não for achado desta entrega pode ir numa seção `## Fora do escopo`, depois de `## Achados`, uma observação por linha: fica registrado e não abre correção.
