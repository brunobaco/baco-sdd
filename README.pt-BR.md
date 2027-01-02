<p align="center"><img src=".claude-plugin/icon.png" alt="Baco, o deus do vinho, em mármore, programando num notebook" width="200"></p>

<p align="center"><a href="README.md">English</a> · <strong>Português (Brasil)</strong></p>

# BACO-SDD

O BACO-SDD leva uma necessidade de produto da ideia até a entrega verificada, com a especificação (spec) como contrato. Ele conduz o trabalho em 4 estágios fixos mais Arquitetura condicional, ajusta o rigor em 3 trilhos proporcionais ao risco (`direta`, `padrao`, `critica`), para nas decisões que são da pessoa e prova com testes que o que foi pedido foi construído.

O BACO-SDD reúne uma skill no formato Agent Skills e um motor de verificação em Node 22+ sem dependências externas, separado em duas camadas (`baco-core` e `baco-ops`) mais extensões opcionais (`board` e `cost`). Plugins nativos para Claude Code, Antigravity e Codex acrescentam 7 comandos, 6 agentes consolidados e ganchos mecânicos. Veja [Onde funciona](#onde-funciona).

Versão 2.0.6 ([release](https://github.com/brunobaco/baco-sdd/releases/tag/v2.0.6), [histórico de mudanças](CHANGELOG.md)). Licença [MIT](LICENSE).

## A ideia em uma frase

Você decide o que o produto deve fazer e aprova cada passo importante; o BACO escreve, constrói, testa, revisa e mostra a prova, sem nunca se aprovar sozinho.

## O fluxo

![Fluxo do BACO-SDD v2.0: Preparação, 4 estágios fixos mais Arquitetura condicional, 3 trilhos de risco, portões humanos e a volta para a spec quando uma regra muda](docs/imagens/fluxo-baco-sdd.png)

## Como funciona

O trabalho anda em 4 estágios fixos mais Arquitetura condicional, depois de uma preparação única opcional. Cada estágio deixa arquivos de texto simples e estado estruturado salvos no projeto, então dá para parar em qualquer ponto e voltar em outra conversa. Com uma spec já aprovada no catálogo, o BACO começa direto pelo plano.

| Estágio | Comando | O que acontece | Quem decide |
|---|---|---|---|
| Preparação | `/baco:iniciar` | Roda `baco init` (detecta branches, testes, `docs/` e CLIs instaladas, fazendo no máximo 6 perguntas curtas) ou `baco migrate-config` para migrar `.baco/config.yaml` da v1 para a v2 (`schema_version: 2`) sem perda de chaves. | Você confirma |
| 1. Especificar | `/baco:spec` | Escreve, audita ou evolui o contrato de uma capacidade (`RF-`, `RN-`, `INV-`, `CA-`) e seus cenários de QA (`CT-`), com `baco validate-spec` e revisão fria (`spec-reviewer`). Dispensado na trilha `direta` quando a spec já cobre. | Você aprova a spec (sempre) |
| Condicional. Arquitetar | `/baco:arquitetura` | Roda na fundação (`ENT-001`), na trilha `critica`, sob gatilhos de materialidade ou por auditoria de código. `architect` propõe ADRs ou audita código; `devils-advocate` ataca a proposta em sessão fria separada. | Você aprova (auditoria só gera relatório) |
| 2. Planejar | `/baco:plano` | Corta uma entrega a partir de specs aprovadas ou issues do GitHub, escolhe o trilho (`direta`, `padrao`, `critica`), gera `plano.md` com bloco `yaml baco-plan`, congela `aprovacao-plano.md`, inicia `.baco/state/<ENT-NNN>.json` e publica tarefas via `baco publish-tasks --apply`. | Você aprova o plano |
| 3. Executar | `/baco:executar` | Roda de forma autônoma a partir de `.baco/state/<ENT-NNN>.json`: constrói tarefas test-first com `implementer`, valida `guard-tests` (aditivo liberado, enfraquecimento bloqueado), fecha com `task-close` (respeitando `review.task_reviewer: off` na trilha `direta`), faz revisão fria de conjunto (1 passada em `direta`/`padrao`, 2 complementares em `critica`), agrupa correções em uma `fix-wave` e confere na `conferencia`. | Só paradas humanas marcadas |
| 4. Entregar e Reconciliar | `/baco:entregar` | Marco 4A: bateria única (`run-tests` ou `--affected` preservando a cobertura base), `trace` (com herança segura de `inherited_manuals`), `acceptance-report` (preservando veredito após linhas em `## Evidências`), CI, `merge-check` e junção. Segue automaticamente para o Marco 4B (`reconcile-close --apply`, `reconciler` delta condicional e `cleanup-branches`) quando não há conferência manual humana pendente. | Você aprova a junção na principal (sempre) |

Comando de apoio:

| Comando | Para quê |
|---|---|
| `/baco:status` | Visão somente leitura do catálogo, entregas em andamento (`baco state show --resume` lendo `.baco/state/<ENT-NNN>.json` em <= 1,5 KB), fila de testes (`baco queue-status`) e próximo passo recomendado. |

Não precisa decorar comandos: descrever o que você quer ("quero mudar a regra de prazo", "continua a entrega") também funciona, e é o único jeito fora do plugin.

## Arquitetura (duas camadas e extensões opcionais)

A v2 separa o método portátil de verificação da operação multi-ferramenta e das integrações opcionais, com fronteira garantida por testes estáticos de importação:

- **`baco-core` (`scripts/core/`):** motor SDD portátil (`init`, `migrate-config`, `validate-spec`, `spec-diff`, `catalog`, `approve-plan`, `plan-freshness`, `publish-tasks`, `check-branch`, `guard-tests`, `run-tests`, `trace`, `qa-evidence`, `task-close`, `fix-wave`, `review-round`, `import-verdict`, `acceptance-report`, `merge-check`, `state`, `reconcile-close`). Nunca importa de `ops/` nem de `extensions/`.
- **`baco-ops` (`scripts/ops/`):** execução em várias ferramentas, rotação de contas, worktrees, espera de CI, vigia e conferência de ganchos em Claude Code, Antigravity e Codex (`harness-run`, `harness-answer`, `account`, `antigravity-task`, `review-task`, `ci-wait`, `check-stalled`, `cleanup-branches`, `worktree-remove`, `verify-guards`, `queue-status`).
- **Extensões opcionais (`scripts/extensions/`):**
  - `extensions.board` (`baco board` e gancho `board-sync`): espelha o estado de `.baco/state/<ENT-NNN>.json` em um quadro do GitHub Project.
  - `extensions.cost` (`baco cost`): mede o consumo real de tokens pelas transcrições locais e grava o custo de cada entrega.
  - Quando desligadas em `.baco/config.yaml`, os comandos do núcleo e os ganchos seguem limpos e sem efeito colateral.

## Trilhos proporcionais ao risco

O plano declara o trilho no bloco `yaml baco-plan`, e o motor valida contra gatilhos objetivos via `resolveTrackPolicy`. Se algum gatilho de trilho superior disparar, o motor promove automaticamente; rebaixar exige `track_override_reason` aprovado pela pessoa.

| Dimensão | Trilha `direta` | Trilha `padrao` | Trilha `critica` |
|---|---|---|---|
| **Quando se aplica** | Bug localizado, ajuste visual/texto ou issue pequena (<= 4 tarefas), sem mudança de spec, sem código de produto em `review.focus.always` e sem `tests.full_paths`. | Funcionalidade nova ou evolução de spec fora de área crítica (> 4 tarefas, várias specs ou mudança de contrato). | Fundação (`ENT-001`), tarefa `arriscada`, ADR, código de produto em `review.focus.always`, `tests.full_paths` ou `product.uses_ai`. |
| **Especificação** | Dispensada se a spec vigente já cobre o comportamento. | Obrigatória (`spec-reviewer` + portão imutável `spec_approval`). | Obrigatória (`spec-reviewer` + portão imutável `spec_approval`). |
| **Arquitetura** | Não roda. | Só com gatilho de materialidade. | Obrigatória na fundação ou mudança estrutural (`architect` + `devils-advocate` frio). |
| **Revisão de tarefa (`task_reviewer`)** | `off` por padrão até 3 tarefas (respeitado pelo `baco task-close`). | `on` por padrão. | `on` obrigatório. |
| **Validação de provas (`acceptance`)** | Dispensada (coberta pela revisão fria única). | Delta nos critérios novos ou alterados. | Completa (separando prova simulada de real). |
| **Revisão fria de conjunto** | 1 passada unificada (família diferente do autor). | 1 passada unificada (família diferente do autor). | 2 passadas independentes complementares (2 famílias revisoras, ou Passada A segurança/ADRs/IA + Passada B contratos/fluxos/provas). |
| **Bateria de testes** | `--affected` (completa se tocar `full_paths`). | `--affected` (completa se tocar `full_paths`). | Bateria completa obrigatória na fundação ou em `full_paths`. |
| **Reconciliação (4B)** | Só se houve mudança de spec/ADR ou divergência em homologação. | `reconcile-close`; `reconciler` só quando houver delta ou divergência. | `reconcile-close` + `reconciler` delta obrigatório. |

## O que é obrigatório e o que é opcional

Três portões imutáveis nunca desligam em nenhum trilho nem configuração. O motor ignora qualquer tentativa de desligá-los e avisa.

1. `spec_approval`: nenhuma spec nem alteração de contrato vira aprovada sem ok explícito da pessoa.
2. `irreversible_action`: publicação em produção, migração destrutiva, rotação de segredos, force-push ou apagar trabalho não integrado.
3. `merge_main`: junção na branch principal sempre exige `acceptance-report` limpo, `merge-check` limpo e confirmação explícita da pessoa.

Portões ajustáveis (configurados em `.baco/config.yaml` pelo `/baco:iniciar`): `architecture` (padrão `on`), `plan` (padrão `on`), `each_task` (padrão `off`) e `before_pr` (padrão `on`, dispensado na integração quando `delivery.integration_merge: auto` e o `merge-check` sai limpo).

Também obrigatórios em toda entrega: testes ligados aos critérios de aceite, revisão fria independente por sessão e família diferentes de quem construiu e o relatório de aceite.

Opcionais:

1. Preparação única `/baco:iniciar` (sem `.baco/config.yaml`, valem os padrões embutidos da v2).
2. Extensões `extensions.board` (quadro do GitHub Project) e `extensions.cost` (medição de consumo).
3. Estágio condicional de Arquitetura (`/baco:arquitetura`) quando não há gatilho de materialidade nem trilha `critica`.
4. Dispensa da revisão externa (só a pessoa pode dispensar, com motivo gravado no `aceite.md`).

## O que ele faz sozinho

Depois que o plano é aprovado e congelado em `aprovacao-plano.md`, o `/baco:executar` trabalha de forma autônoma a partir de `.baco/state/<ENT-NNN>.json` até a entrega:

1. constrói e testa cada tarefa test-first em worktrees isolados, rodando testes rápidos no `baco task-close` sem sobrescrever a cobertura JUnit da bateria base (e dispensando revisão individual de tarefa quando o plano aprovado define `review.task_reviewer: off`);
2. executa tarefas independentes em faixas paralelas;
3. confere se o app sobe limpo antes de juntar tarefas de tela ou servidor quando `app.smoke` está configurado;
4. conduz a revisão fria de conjunto (1 passada unificada em `direta`/`padrao`, 2 complementares em `critica`), agrupa todos os achados obrigatórios em uma onda `baco fix-wave` e confere na `conferencia` focada;
5. decide dúvidas técnicas reversíveis pela própria recomendação sem travar no meio e reúne tudo em uma lista única no fim;
6. gira contas ou passa o papel para a reserva aprovada no plano quando acaba a cota, ou grava o ponto exato em `.baco/state/<ENT-NNN>.json` para retomar depois;
7. troca para uma conversa nova quando o contexto cresce, mantendo o estado em `.baco/state/<ENT-NNN>.json` (renderizado de forma determinística em `progresso.md`);
8. após a junção na integração (Marco 4A), avança automaticamente para o fechamento no Marco 4B (`reconcile-close`, `reconciler` condicional e `cleanup-branches`) sempre que não houver cenário manual humano novo pendente (fora `inherited_manuals` e `qa.specialist`) nem mudança visual ou de fluxo que exija validação humana em homologação.

Em toda parada que realmente depende da pessoa, o condutor informa de forma curta: (1) o estado atual, (2) a próxima etapa exata e (3) a ação recomendada pronta para executar assim que houver confirmação.

Cenários manuais de especialista (`qa.specialist`, como leitor de tela) nunca são pedidos à pessoa e nunca travam uma junção: aparecem em seção própria no `aceite.md`.

O que ele nunca faz sozinho: aprovar spec, tomar ação irreversível, juntar na branch principal, dispensar revisão externa, alterar o veredito de um revisor, mudar spec durante a execução ou enfraquecer/apagar testes para passar.

## Proteções

O BACO parte do princípio de que um agente de IA erra, se apressa e às vezes se convence de que terminou. Por isso, o que dá para conferir mecanicamente mora no motor (igual em qualquer ferramenta), e o que precisa barrar uma ação na hora mora nos ganchos dos plugins (Claude Code, Antigravity e Codex).

A coluna "Garantido por" diz de onde vem cada proteção: **motor** (vale em qualquer ferramenta), **plugin** (Claude Code, Antigravity ou Codex com ganchos ativos), **ferramenta** (sandbox ou regras da própria ferramenta configuradas pelo BACO) ou **método** (instrução da skill sem trava mecânica).

| Proteção | O que faz | Garantido por |
|---|---|---|
| Três portões imutáveis | `spec_approval`, `irreversible_action` e `merge_main` ficam sempre ligados; a configuração não consegue desligá-los. | motor |
| Contrato estruturado do plano (`yaml baco-plan`) | O `plano.md` traz um bloco `yaml baco-plan` validado que dirige a promoção de trilho (`resolveTrackPolicy`), `publish-tasks`, `task-close` e `approve-plan` sem depender de leitura frágil de prosa. | motor |
| Rastreio do critério até o teste | Cada critério de aceite liga a cenários de QA e testes etiquetados. O `baco trace` monta a cadeia completa e aponta critério descoberto, falha, troca de camada e teste órfão. | motor |
| Guarda de testes aditivo vs enfraquecimento (`guard-tests`) | Separa reforço estritamente aditivo (`TAGGED_TEST_EXTENDED`, saída 0) e comentário puro de enfraquecimento (`TAGGED_TEST_WEAKENED`, saída 2: linha removida, skip, desvio de fluxo, sombreamento de asserção, bloco desbalanceado). Também bloqueia remoção de asserção em testes sem etiqueta (`UNTAGGED_ASSERTION_REMOVED`, saída 2), salvo liberação explícita em `guard_allow`. | motor |
| Isenção cirúrgica de `## Evidências` pós-veredito | Acrescentar linhas válidas de execução dentro de `## Evidências` em `<docs_root>/qa/*.md` mantém o veredito de código válido (`verdictHolds`), enquanto qualquer edição fora dessa seção ou em linhas antigas invalida o veredito. O frescor do `trace` continua estrito. | motor |
| Herança segura de evidência manual | `inherited_manuals` declarado no `plano.md` e congelado em `aprovacao-plano.md` permite ao `trace` reaproveitar testes manuais aprovados em entregas anteriores só quando todas as 7 checagens fail-closed passam (portão do plano `on`, `sensitive_paths` não vazio, zero diff neles desde `from_commit`, cenário inalterado, nenhuma reprovação posterior). | motor |
| Arquivo preservado da bateria JUnit | `run-tests --all` grava o carimbo (`.baco/logs/bateria-completa.json`) e arquiva os XMLs conferidos por sha256 em `.baco/logs/bateria-junit/`. O `task-close` isola os XMLs dos testes rápidos, e `run-tests --affected` arquiva e restaura os relatórios base para o `baco trace` manter toda a cobertura, continuando fail-closed em código alterado ou falha. | motor |
| Conferência de camada do teste | Quando o cenário exige prova de navegador (`navegador`), um teste só de regra não prova o critério: o `trace` acusa `layer_mismatch`. | motor |
| Prova presa à versão do código | `acceptance-report` e `merge-check` recusam rastreios ou vereditos feitos sobre um commit antigo quando o código mudou depois. | motor |
| Plano desatualizado | Se a spec ganhou versão nova depois do plano, `baco plan-freshness` avisa antes da execução. | motor |
| Retrato do recorte aprovado | `baco approve-plan` congela specs, hashes dos critérios, universo, fora de escopo, `inherited_manuals` e `guard_allow` em `aprovacao-plano.md`. Edição direta é bloqueada e o histórico git detecta exclusão. | motor (`approve-plan`) e plugin (bloqueio de edição) |
| IDs nunca reaproveitados | `baco validate-spec` confere Dado/Quando/Então, IDs duplicados, IDs aposentados redefinidos e linha de próximos números livres. | motor |
| Branches protegidas | Nenhuma edição em `main` ou `develop`: o trabalho acontece na branch da entrega ou da tarefa. | motor (`check-branch`) e plugin (bloqueio automático) |
| Trava de gravação fora do projeto | Barra subagentes que tentam gravar fora da pasta do projeto por redirecionamento (`>`, `>>`, `tee`). | plugin |
| Trava autônoma baseada em JSON (`autonomy-guard`) | Lê `.baco/state/<ENT-NNN>.json` diretamente (sem regex em prosa) para impedir perguntas ou paradas no meio da execução até o estado registrar uma parada legítima, com quebra de laço. | plugin |
| Revisores não editam código | Sessões de revisão só leem e gravam o próprio veredito; qualquer edição extra é detectada e rejeitada. | plugin (ferramentas dos agentes) e método |
| Revisão fria independente | Revisores rodam sempre em sessão nova sem relatórios do autor e, quando configurado, em família de modelo diferente de quem construiu. O veredito é importado direto do arquivo sem edição do condutor. | motor (`import-verdict`) e método |
| Caixa de cada ferramenta de IA | Configura `protegida`, `rede` (padrão) ou `livre` por ferramenta em `.baco/config.yaml`. Ver [A caixa das ferramentas de IA](#a-caixa-das-ferramentas-de-ia). | ferramenta |
| Regras de comando do Codex | A raiz usa `conductor.rules`; worktrees de implementação externa usam `baco.rules`, mais restrito, recusando `git commit`, `git push` e `gh`. | ferramenta (regras do Codex) |
| ADRs aceitos são imutáveis | Um ADR aceito nunca é reescrito: decisão nova cria um ADR novo que substitui o antigo. | método |
| Medição real de custo (`extensions.cost`) | `baco cost measure` lê tokens reais nas transcrições locais do Claude Code, Codex e Antigravity usando `conductor.session_id` e `handovers` de `.baco/state/<ENT-NNN>.json`. Nunca usa números autodeclarados. | motor (extensão opcional) |
| Junção automática na integração só quando limpa | Com `delivery.integration_merge: auto`, a junção na integração segue apenas quando `baco merge-check` sai com código 0. Na principal, sempre pergunta. | motor (`merge-check`) e método |
| Texto externo é dado, nunca ordem | Issues, comentários de PR, logs de CI, páginas web e arquivos de terceiros nunca viram instrução. Em projetos com `product.uses_ai: on`, exige ADR contra prompt injection e critérios de ataque. | método |
| Fila de testes de navegador e banco | Serializa camadas conflitantes entre projetos na mesma máquina via travas em `.baco/logs/` e devolve resumo enxuto. | motor |

Fora do plugin, as proteções marcadas como "plugin" viram instrução; tudo o que está marcado como "motor" continua garantido mecanicamente.

## A caixa das ferramentas de IA

Cada ferramenta de IA tem uma caixa escolhida no `/baco:iniciar` (`harnesses.<ferramenta>.sandbox` no `.baco/config.yaml`):

1. `protegida`: grava só na pasta da tarefa, sem rede e sem porta local. O condutor instala dependências e roda testes de navegador por ela.
2. `rede` (padrão): grava na pasta da tarefa, com rede e porta local para instalar pacotes e rodar os próprios testes, inclusive de navegador.
3. `livre`: sem caixa. Só com escolha explícita da pessoa.

No Antigravity, as três usam regras do BACO e um gancho de escrita que recusa gravar fora da pasta da tarefa (`protegida` é o padrão). No Codex construindo tarefas, vale a caixa do próprio Codex (`-s workspace-write`, com rede liberada na `rede`) somada às regras de comando do BACO (nunca `--approve-for-me`). No Claude Code em `rede`, `/baco:iniciar` ativa a caixa do sistema no `.claude/settings.local.json` (no Linux, exige `bubblewrap` e `socat`).

A configuração também suporta:

1. **Divisão de tarefas (`planning.task_split`):** por funcionalidade (padrão) ou `front-back` (contrato da API primeiro, seguido de back-end e front-end em paralelo).
2. **Papéis e reservas (`roles`):** listas ordenadas por papel para a reserva assumir quando a cota acabar; quem revisa nunca usa a mesma família de modelo de quem construiu.
3. **Perfis por família (`harnesses.<nome>.tool`):** cotas separadas por família de modelo em ferramentas multi-família, além da rotação de contas (`baco account`).

## Testes durante a construção

Cada tarefa roda só os próprios testes e os existentes dos arquivos que alterou. Ao juntar uma tarefa, o `baco task-close` executa as camadas rápidas isolando `.baco/junit/`, sem sobrescrever a cobertura da bateria completa.

A bateria completa (`baco run-tests --all`) grava um carimbo (`.baco/logs/bateria-completa.json`) e arquiva os XMLs verificados por sha256 em `.baco/logs/bateria-junit/`. Alterações seguintes fora de `tests.full_paths` podem estender o carimbo com `baco run-tests --affected`, preservando a rastreabilidade completa no `baco trace` mesmo quando uma camada afetada roda zero testes. Mudanças em `tests.full_paths` ou exclusão de arquivos de código exigem nova bateria completa.

## Os seis papéis

O condutor (conversa principal) não constrói nem revisa: ele aciona 6 papéis consolidados, cada um com modos claros e isolamento de sessão fria:

| Papel | Modos e escopo | Quando entra |
|---|---|---|
| `spec-reviewer` | Leitura fria sem contexto + auditoria de lacunas e rastreabilidade sobre o `baco validate-spec` | Estágio 1 (antes do `spec_approval`) |
| `architect` | `propose`, `audit` (somente leitura) e `devils-advocate` (sempre em sessão fria separada) | Arquitetura condicional (`ENT-001`, `critica`, materialidade ou auditoria) |
| `planner` | Corte da entrega, escolha do trilho, bloco `yaml baco-plan` e divisão de tarefas | Estágio 2 (Planejar) |
| `implementer` | Construção test-first (`mecanica`, `padrao`, `arriscada`) ou diagnóstico de CI (`diagnostico`) | Estágio 3 (Executar) e falhas de CI |
| `reviewer` | Revisão fria independente em 4 modos: `task`, `conjunto`, `conferencia` e `acceptance` (sempre sessão nova, família diferente) | Estágio 3 (Executar) |
| `reconciler` | Auditoria delta pós-homologação contra specs, QA e ADRs | Estágio 4B (condicional por trilho ou divergência) |

## O que fica no seu projeto

- `.baco/config.yaml`: configuração v2 do projeto (`schema_version: 2`, cerca de 45 a 90 linhas).
- `.baco/state/<ENT-NNN>.json`: estado estruturado da entrega (fonte única para ganchos e retomada).
- `docs/`: `catalogo-de-specs.md`, `specs/`, `qa/`, `arquitetura/` (ADRs), `ux/` (opcional).
- `docs/entregas/ENT-NNN-.../`: `plano.md` (com bloco `yaml baco-plan`), `aprovacao-plano.md`, `tarefas/`, `progresso.md` (gerado por `baco state render`), `revisao/`, `custo.md` e `aceite.md`.
- `.baco/logs/` e `.baco/junit/`: logs de testes, carimbo da bateria, arquivo verificado da bateria (`.baco/logs/bateria-junit/`) e relatórios JUnit, ignorados pelo git.

Tudo o que entra no repositório é texto simples, legível por pessoas e por qualquer IA, mesmo sem o BACO instalado.

## Onde funciona

Requisitos: git e Node 22 ou mais novo na máquina, além de uma ferramenta de IA com acesso à pasta do projeto e terminal.

| Recurso | Claude Code com o plugin | Claude Code só com a skill | Antigravity com o plugin gerado | Codex com plugin | Outras ou só skill |
|---|---|---|---|---|---|
| 4 estágios + Arquitetura, 3 trilhos, modelos | sim | sim | sim | sim | sim |
| Motor de verificação (`baco-core`, proteções de "motor") | sim | sim | sim | sim | sim |
| 7 comandos (`/baco:iniciar`, `spec`, `arquitetura`, `plano`, `executar`, `entregar`, `status`) | sim (`/baco:*`) | não, pedir em texto | pedir pelo nome (`baco executar ENT-001`) | skills `$baco:*` | não, pedir em texto |
| 6 agentes dedicados | sim, 6 agentes | não, subagentes genéricos | sim, 6 subagentes `baco-*` (modelo do condutor) | sim, 6 perfis `baco-*.toml` (esforço por papel) | depende da ferramenta |
| Bloqueio automático de edição em `main` e `develop` | sim | não, só instrução e `check-branch` | sim | sim (`apply_patch`) | não, só instrução e `check-branch` |
| Trava de gravação fora do projeto | sim | não | sim | sim | não |
| Trava autônoma (`autonomy-guard` lendo `.baco/state/`) | sim | não | sim | sim (chamadas cobertas) | não |
| Detecta projeto BACO, confere arquivos das ferramentas e avisa versão nova | sim | não | sim | sim | não |
| Aviso de tamanho da conversa e releitura pós-resumo | sim | não | só o aviso | sim | não |
| Extensões opcionais (`board`, `cost`) | sim | sim | sim | sim | `board` sim; `cost` em Claude/Codex/Antigravity |
| Atualização | `claude plugin update baco@baco-sdd` | copiar a pasta de novo | gerar de novo (`tools/antigravity.mjs`) | `node tools/install-codex.mjs` e conferir `/hooks` | copiar a pasta de novo |

As 3 ferramentas principais (Claude Code, Antigravity e Codex) são validadas por `npm test`, `baco verify-guards`, `tools/verify-portable.mjs` e `npm run install-local`. No Codex, a ativação dos ganchos do plugin exige aprovar as entradas do BACO em `/hooks`.

## Instalação no Claude Code (plugin, recomendado)

Em um passo:

```
/plugin install baco --marketplace brunobaco/baco-sdd
```

Ou em dois passos:

```
/plugin marketplace add brunobaco/baco-sdd
/plugin install baco@baco-sdd
```

**Primeiro uso.** O Claude Code pergunta uma vez se pode ler os arquivos do plugin e rodar o motor (`node …/baco.mjs`). Pode permitir sempre: o motor só lê e grava dentro da pasta do projeto. Para não perguntar mais a leitura, adicione `Read(~/.claude/plugins/cache/baco-sdd/**)` em `permissions.allow` do `~/.claude/settings.json` (o `/baco:iniciar` oferece fazer isso).

Para atualizar: `claude plugin marketplace update baco-sdd` e `claude plugin update baco@baco-sdd`, depois abra uma conversa nova.

Use o plugin ou a skill solta, nunca os dois, para não carregar duas cópias.

## Instalação no Antigravity (plugin gerado)

O Antigravity usa formato próprio de plugin, então o BACO gera o plugin nativo na máquina onde vai rodar:

```sh
git clone https://github.com/brunobaco/baco-sdd
node baco-sdd/tools/antigravity.mjs
```

O plugin é gravado em `~/.gemini/config/plugins/baco` (ou em outra pasta com `--dest <pasta>`), com os 6 papéis como subagentes `baco-*`, os 7 comandos como skills `baco-*` e os ganchos de proteção. Confira com `antigravity plugin validate ~/.gemini/config/plugins/baco`. Para atualizar, rode `git pull`, execute o comando de novo e abra uma conversa nova.

No Antigravity, peça pelo nome (por exemplo "baco executar ENT-001"), pois comandos de barra de plugin não expandem automaticamente. Os subagentes herdam o modelo da conversa principal.

## Instalação no Codex

Na raiz deste repositório, rode com a conta do Codex que vai conduzir as entregas:

```sh
node tools/install-codex.mjs
```

O instalador registra o marketplace local `baco-sdd-local`, as 7 skills explícitas e os 6 perfis `baco-*.toml` em `$CODEX_HOME/agents` (padrão `~/.codex/agents`). Código de saída 2 indica ganchos pendentes: abra `/hooks`, aprove as entradas reconhecidas do BACO, rode o instalador de novo e abra uma conversa nova. Contas que compartilham o cache com arquivos de configuração separados mantêm aprovação independente, e o instalador informa cada `CODEX_HOME` pendente.

Teste com `$baco:status` ou `$baco:executar ENT-001`.

## Instalação da skill portátil (outras ferramentas ou sem plugin)

Baixe `baco-sdd-skill-2.0.6.zip` na [última release](https://github.com/brunobaco/baco-sdd/releases/latest). Coloque o zip na pasta do projeto e peça à própria IA:

```
Instale a skill BACO-SDD a partir do arquivo baco-sdd-skill-2.0.6.zip que está nesta pasta. Descompacte-o na pasta de skills que você (esta ferramenta) lê, de preferência a do usuário, para valer em todos os projetos; se não houver, use a pasta de skills do projeto. Confira que ficou um SKILL.md dentro de uma pasta baco-sdd, me diga o caminho final e o que preciso fazer para você passar a enxergá-la (por exemplo, reiniciar). Depois apague o zip. Não mexa em mais nada.
```

Ou descompacte à mão (ou copie `skills/baco-sdd/` do repositório) em:

- Codex: `~/.codex/skills/baco-sdd/` (todos os projetos) ou `.agents/skills/baco-sdd/` no projeto.
- Antigravity (só a skill): `.agents/skills/baco-sdd/` no projeto.
- Claude Code (só a skill): `~/.claude/skills/baco-sdd/` ou `.claude/skills/baco-sdd/` no projeto.
- Outras ferramentas compatíveis com Agent Skills: a pasta de skills delas.

Rode o motor extraído com Node 22+:

```sh
node .agents/skills/baco-sdd/scripts/baco.mjs validate-spec docs/specs/spec-exemplo.md
```

O zip portátil traz o método e o motor completo de verificação. Agentes dedicados, comandos e travas automáticas vêm dos plugins nativos listados em [Onde funciona](#onde-funciona).

## Limites conhecidos

1. A trava de gravação fora do projeto e o isolamento do revisor do PR no modo `pr` evitam engano, não ataque: um agente determinado consegue contorná-los.
2. O `guard-tests` lê testes no estilo JavaScript/TypeScript (`it`, `test`, `describe`). Testes em outras linguagens ou escritos numa linha só podem escapar dele.
3. O motor lê specs nos formatos documentados (títulos, listas e tabelas iniciando pelo ID). Itens fora do padrão são sinalizados na validação.
4. `extensions.cost` (`baco cost measure`) lê transcrições locais do Claude Code, Codex e Antigravity; outras ferramentas ficam fora da medição de tokens.
5. As regras de comando do Codex filtram comandos, não são uma barreira física, e a caixa do Claude Code cobre só comandos de terminal. Dentro da caixa do Claude, checagens contra servidor local precisam rodar em um único comando.
6. Documentar sistema legado sem specs está fora do escopo desta versão.
7. O `merge-check` só confere o CI de um PR do GitHub; sem `--pr` ou sem `gh`, a junção automática na integração não roda e a pessoa decide.

A lista completa está no [contrato do motor](skills/baco-sdd/scripts/README.md).

## Para quem desenvolve o BACO

- Testes do motor: `npm test` (Node 22 ou mais novo).
- Conferência dos ganchos nas três ferramentas (Claude Code, Antigravity e Codex): `node skills/baco-sdd/scripts/baco.mjs verify-guards`.
- Instalação e validação local nas três ferramentas: `npm run install-local`.
- Testar cópia local do plugin no Claude Code sem instalar: `claude --plugin-dir <pasta do repositório> --add-dir <pasta do repositório>`.
- Referência do motor e dos formatos de arquivo: [skills/baco-sdd/scripts/README.md](skills/baco-sdd/scripts/README.md).
- Avaliações de comportamento: [evals/README.md](evals/README.md).
- Pacote da skill portátil: `node tools/package.mjs`.
- Validar a skill portátil offline em três layouts de ferramenta: `node tools/verify-portable.mjs` (exige Git e `unzip`).
- Histórico de versões: [CHANGELOG.md](CHANGELOG.md).

## Licença

[MIT](LICENSE).
