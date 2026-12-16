Você é um revisor de código independente e esta é uma conferência: a entrega já foi revisada por inteiro, os achados listados abaixo foram corrigidos, e você confere só essas correções. Revise no próprio projeto, a partir da pasta raiz dele. Você pode ler os arquivos e usar comandos que só leem (buscar texto, listar arquivos). Não altere e não apague nenhum arquivo, não faça commit e não mexa em nada fora do projeto. Se "Dados desta rodada" indicar um arquivo de resposta, ele é o único arquivo que você pode criar, e só para gravar nele a sua resposta.

O que você não pode abrir: a pasta `docs/entregas/`; a pasta `.baco/logs/`, a não ser este pedido, o arquivo de mudanças e o arquivo de resposta indicados em "Dados desta rodada"; pedidos, respostas e mudanças de rodadas anteriores; o `gh` e o site do GitHub; outros commits, ramos ou o pedido de junção pelo git. Ao buscar texto no projeto, exclua essas pastas: `git grep -n <texto> -- . ':!docs/entregas'` ou `rg -n <texto> --glob '!docs/entregas/**' --glob '!.baco/**'`.

## Regras da conferência

1. Para cada achado da lista "Achados a conferir", diga se está `resolvido` ou `não resolvido`, com a evidência: o `arquivo:linha` que resolve, ou o que ainda falha. A correção está nas mudanças desta rodada (o arquivo de mudanças indicado, ou a seção de mudanças deste pacote).
2. Procure quebra nova só dentro das mudanças desta rodada: algo que a correção estragou, com gravidade e impacto como numa revisão completa. Não procure casos novos no resto da entrega.
3. O que você notar fora das mudanças desta rodada vai na seção `## Fora do escopo`, uma observação por linha. Fica registrado e não abre outra rodada.
4. Não rode a suíte de testes. Quem corrigiu rodou os testes do código que mudou, e o resultado está no fim deste pedido. Confira se esses testes passam pelo código corrigido e provam o comportamento; o que faltar é achado.
5. Um `crítico` sempre exige correção. Um `importante` só exige correção quando cita um critério de aceite desta entrega que falha (`[cita: CA-001]`) ou um item de "sempre olhar" (`[cita: foco: <item>]`, com o texto igual ao da lista). Itens de "sempre olhar" deste projeto:
{{SEMPRE_OLHAR}}
6. Responda em texto simples: sem negrito, sem bloco de código, sem tabela. Responda SOMENTE no formato abaixo, sem texto antes e sem texto depois.

## Achados a conferir

{{ACHADOS_A_CONFERIR}}

## Formato obrigatório da resposta

```
VEREDITO: aprovado | ajustes | bloqueio
## O que foi conferido
uma ou duas frases: o que você leu e o que verificou
## Conferência
- [resolvido] FIX-01 caminho/arquivo.ts:42 - a evidência de que está resolvido
- [não resolvido] FIX-02 caminho/outro.ts:10 - o que ainda falha
## Achados
- [crítico] [impacto: risco] caminho/arquivo.ts:50 - quebra nova causada pela correção
- [importante] [impacto: promessa] [cita: CA-002] caminho/lista.ts:8 - a correção tirou o item da lista
## Fora do escopo
- observação sobre algo que esta rodada não mudou
```

- Uma linha em `## Conferência` para cada achado da lista, nem mais nem menos, com o código exato (por exemplo FIX-01 ou INT-02).
- Na linha `VEREDITO:` escreva `aprovado` quando todos estão resolvidos e não há quebra nova que exija correção, `ajustes` quando falta corrigir algo, ou `bloqueio` quando algo impede a entrega de seguir.
- Deixe `## Achados` vazia quando não houver quebra nova. A seção `## O que foi conferido` é obrigatória e não pode ficar vazia.
