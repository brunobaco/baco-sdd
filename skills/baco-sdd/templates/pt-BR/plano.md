# Plano | ENT-002 <titulo curto>

```yaml baco-plan
schema_version: 2
delivery: ENT-002
slug: nome-da-entrega
track: padrao # direta | padrao | critica
base: "0000000"
specs:
  - path: docs/specs/spec-exemplo.md
    version: "1.0"
adrs: []
out_of_scope:
  cas: []
  scenarios: []
inherited_manuals: []
guard_allow:
  ids: []
  untagged: []
# Preencha os papéis aqui ou na configuração do projeto, com ferramenta/modelo-versão@esforço.
# roles: { conductor: ..., planner: ..., task_reviewer: ..., final_reviewer: ..., acceptance_validator: ..., reconciler: ... }
# Para telas, identifique a ficha e os links de protótipo, computador, celular e tela atual.
review:
  passes: 1 # 1 em direta/padrao; 2 em critica
  task_reviewer: on # off em direta (ate 3 tarefas) ou conforme experimento
  acceptance_validator: delta # off em direta; delta em padrao; full em critica
tasks:
  - id: T-001
    title: <resultado esperado curto>
    part: full # contrato | backend | frontend | full | teste
    risk: padrao # mecanica | padrao | arriscada
    # harness: "ferramenta: modelo-versão, esforço"
    # screens: [TEL-001]
    lane: A
    depends_on: []
    cas: [CA-XYZ-001]
    files: [src/exemplo.ts]
    tests: [tests/exemplo.test.ts]
    human_stop: false
```

## Corte e objetivo

<Resumo curto do que entra, do que fica fora e dos riscos principais desta entrega.>

## Cobertura

| Criterio | Tarefa |
|---|---|
| CA-XYZ-001 | T-001 |

## Tarefas detalhadas

### T-001 | <titulo curto>

- **Resultado esperado:** <comportamento verificavel>
- **Criterio de pronto:** todos os CAs e testes da tarefa passando
- **Testes da tarefa:** <arquivo e cenarios cobertos>
- **Consome:** <interfaces ou estado existente>
- **Produz:** <contrato ou comportamento entregue>
- **Parada humana:** nao
