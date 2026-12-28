import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { join, dirname, relative, basename } from 'node:path';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { COMMANDS, commandFile } from '../skills/baco-sdd/scripts/baco.mjs';
import { readCatalog, IMPLEMENTED_COL, VALIDATED_COL } from '../skills/baco-sdd/scripts/core/lib/catalog.mjs';
import { readSpec, validateSpec } from '../skills/baco-sdd/scripts/core/lib/spec.mjs';
import { readQa, appendEvidence } from '../skills/baco-sdd/scripts/core/lib/qa.mjs';
import { readPlanHeader } from '../skills/baco-sdd/scripts/core/lib/delivery.mjs';
import { parseYamlSubset, resolveConfig, DEFAULTS } from '../skills/baco-sdd/scripts/core/lib/config.mjs';
import { fold } from '../skills/baco-sdd/scripts/core/lib/markdown.mjs';
import { diffSpecs } from '../skills/baco-sdd/scripts/core/commands/spec-diff.mjs';
import { SKILL_ROOT, SOURCE_NAME_RE, listFiles, frontmatter, mdLinks, bacoMentions, read } from './helpers/content.mjs';

const SKILLS_DIR = dirname(SKILL_ROOT);
const rel = (p) => relative(SKILL_ROOT, p);
const inScripts = (p) => rel(p).split('/')[0] === 'scripts';
const mdFiles = () => listFiles(SKILL_ROOT, '.md');
const lineCount = (s) => s.replace(/\n$/, '').split('\n').length;
const BINARY = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf)$/i;

test('helpers: source-name regex', () => {
  for (const s of ['BACO-Spec', 'baco-spec', 'Baco Spec', 'baco_spec']) assert.ok(SOURCE_NAME_RE.test(s), s);
  assert.ok(!SOURCE_NAME_RE.test('baco spec-diff'));
});

test('helpers: frontmatter', () => {
  const md = '---\nname: x\ndescription: >-\n  first part\n  second part\nquoted: "a: b"\nmetadata:\n  version: "0.1.0"\n---\n# Body\n';
  const { data, body } = frontmatter(md);
  assert.equal(data.name, 'x');
  assert.equal(data.description, 'first part second part');
  assert.equal(data.quoted, 'a: b');
  assert.equal(data['metadata.version'], '0.1.0');
  assert.equal(body, '# Body\n');
});

test('helpers: mdLinks and bacoMentions', () => {
  const md = '[a](references/x.md) [b](https://e.com) [c](#anc) `baco trace --x` and baco spec-diff';
  assert.deepEqual(mdLinks(md), ['references/x.md']);
  assert.deepEqual(bacoMentions(md), ['trace', 'spec-diff']);
});

test('no source-method name under skills/', () => {
  const files = listFiles(SKILLS_DIR).filter((p) => !BINARY.test(p) && rel(p).split('/')[0] !== 'scripts');
  for (const f of files) assert.ok(!SOURCE_NAME_RE.test(read(f)), `source name found in ${relative(SKILLS_DIR, f)}`);
});

test('every baco command mentioned exists', () => {
  for (const f of mdFiles().filter((p) => rel(p) !== 'scripts/README.md')) {
    for (const cmd of bacoMentions(read(f))) assert.ok(COMMANDS.includes(cmd), `${rel(f)}: unknown command "baco ${cmd}"`);
  }
});

test('relative links resolve', () => {
  for (const f of mdFiles().filter((p) => !inScripts(p))) {
    for (const t of mdLinks(read(f))) {
      const target = t.split('#')[0];
      assert.ok(existsSync(join(dirname(f), target)), `${rel(f)}: broken link ${t}`);
    }
  }
});

test('size caps', () => {
  const skill = join(SKILL_ROOT, 'SKILL.md');
  if (existsSync(skill)) {
    const bytes = Buffer.byteLength(read(skill));
    assert.ok(bytes < 24_000, `SKILL.md including frontmatter is ${bytes} bytes, expected < 24000`);
    const { data, body } = frontmatter(read(skill));
    assert.ok(lineCount(body) <= 200, `SKILL.md body ${lineCount(body)} lines > 200`);
    assert.ok((data.description ?? '').length <= 1024, 'description > 1024 chars');
  }
  for (const f of listFiles(join(SKILL_ROOT, 'references'), '.md')) {
    const n = lineCount(read(f));
    const isRole = rel(f).startsWith('references/roles/');
    const cap = isRole ? 120 : 300;
    assert.ok(n <= cap, `${rel(f)}: ${n} lines > ${cap}`);
  }
});

test('role file headers', () => {
  for (const f of listFiles(join(SKILL_ROOT, 'references', 'roles'), '.md')) {
    const lines = read(f).split('\n');
    const head = lines.slice(0, 8);
    assert.ok(lines[0].startsWith('# Role: '), `${rel(f)}: first line must start with "# Role: "`);
    for (const re of [/^- Phase: /, /^- Level: (leve|medio|forte|per-task)$/, /^- Effort: (baixo|medio|alto|per-task)$/, /^- Tools: /]) {
      assert.ok(head.some((l) => re.test(l)), `${rel(f)}: missing header ${re} in first 8 lines`);
    }
  }
});

test('16 roles present', () => {
  const expected = ['acceptance-validator', 'architect', 'ci-triage', 'cold-reader', 'devils-advocate', 'final-reviewer', 'implementer', 'locator', 'planner', 'pr-reviewer', 'publisher', 'reconciler', 'simplifier', 'spec-auditor', 'task-reviewer', 'writer'];
  const found = listFiles(join(SKILL_ROOT, 'references', 'roles'), '.md').map((f) => basename(f, '.md')).sort();
  assert.deepEqual(found, expected);
});

const TEMPLATES = join(SKILL_ROOT, 'templates', 'pt-BR');

test('catalog template parses', () => {
  const { headers } = readCatalog(read(join(TEMPLATES, 'catalogo-de-specs.md')));
  assert.ok(headers.length > 0, 'catalog table not found in template');
  assert.ok(headers.includes(IMPLEMENTED_COL), `missing column ${IMPLEMENTED_COL}`);
  assert.ok(headers.includes(VALIDATED_COL), `missing column ${VALIDATED_COL}`);
});

test('templates have no English stop-words', () => {
  const FOLDED = [/\bthe\b/, /\bshould\b/, /\bmust\b/];
  const RAW = [/\bTODO\b/, /\bTBD\b/];
  for (const f of listFiles(TEMPLATES, '.md').filter((p) => basename(p) !== 'prompt-revisor.md')) {
    const raw = read(f);
    const text = fold(raw);
    for (const re of FOLDED) assert.ok(!re.test(text), `${rel(f)}: English stop-word ${re}`);
    for (const re of RAW) assert.ok(!re.test(raw), `${rel(f)}: English stop-word ${re}`);
  }
});

test('project documentation templates exist', () => {
  for (const f of ['docs-README.md', 'visao-do-produto.md', 'planejamento-do-produto.md', 'catalogo-de-specs.md', 'governanca-README.md', 'anotacoes-futuras.md']) {
    assert.ok(existsSync(join(TEMPLATES, f)), `missing template ${f}`);
  }
});

test('catalog template carries the three state lists and an example row', () => {
  const md = read(join(TEMPLATES, 'catalogo-de-specs.md'));
  for (const v of ['Rascunho', 'Em descoberta', 'Em revisão', 'Aprovada', 'Substituída', 'não verificada', 'não iniciada', 'em implementação', 'implementada', 'pendente', 'parcialmente validada', 'validada', 'não conforme']) {
    assert.ok(md.includes(`- \`${v}\``), `state "${v}" missing`);
  }
  assert.equal(readCatalog(md).rows.length, 1);
});

test('spec templates validate', () => {
  for (const f of ['spec.md', 'spec-minima.md']) {
    const path = join(TEMPLATES, f);
    assert.ok(existsSync(path), `missing template ${f}`);
    const errors = validateSpec(path).filter((x) => x.level === 'error');
    assert.deepEqual(errors, [], `${f}: ${JSON.stringify(errors)}`);
    const spec = readSpec(path);
    assert.equal(spec.code, 'XYZ', `${f}: code`);
    assert.equal(spec.version, '0.1', `${f}: version`);
    assert.equal(spec.history.at(-1).version, '0.1', `${f}: history version`);
    const ids = spec.definitions.map((d) => d.id);
    for (const id of ['RF-XYZ-001', 'CA-XYZ-001']) assert.ok(ids.includes(id), `${f}: ${id} not defined`);
  }
});

test('spec templates carry the guidance rules in HTML comments', () => {
  for (const f of ['spec.md', 'spec-minima.md']) {
    const md = read(join(TEMPLATES, f));
    const comments = [...md.matchAll(/<!--([\s\S]*?)-->/g)].map((m) => fold(m[1])).join(' ');
    for (const phrase of ['omita secoes sem conteudo', 'nunca invente versao, data, aprovador, fontes', 'preserve a convencao de ids do projeto']) {
      assert.ok(comments.includes(phrase), `${f}: guidance "${phrase}" missing from comments`);
    }
  }
});

test('spec and QA templates carry the next free numbers line', () => {
  for (const f of ['spec.md', 'spec-minima.md', 'cenarios-qa.md']) {
    const md = read(join(TEMPLATES, f));
    assert.ok(/^\| Próximos números livres \|/m.test(md), `${f}: "Próximos números livres" metadata row missing`);
  }
});

test('full spec template has a Título column in the acceptance table', () => {
  const md = read(join(TEMPLATES, 'spec.md'));
  assert.ok(md.includes('| ID | Título | Dado | Quando | Então |'), 'spec.md: Título column missing');
  const ca = readSpec(join(TEMPLATES, 'spec.md')).definitions.find((d) => d.id === 'CA-XYZ-001');
  assert.ok(ca, 'spec.md: CA-XYZ-001 not read with the Título column');
});

test('QA template carries the Situação do QA line', () => {
  const md = read(join(TEMPLATES, 'cenarios-qa.md'));
  assert.ok(/^\| Situação do QA \|/m.test(md), 'cenarios-qa.md: "Situação do QA" metadata row missing');
});

test('qa template parses', () => {
  const src = join(TEMPLATES, 'cenarios-qa.md');
  assert.ok(existsSync(src), 'missing template cenarios-qa.md');
  const qa = readQa(src);
  assert.equal(qa.scenarios.length, 2);
  const [one, two] = qa.scenarios;
  assert.equal(one.id, 'CT-XYZ-001');
  assert.equal(one.automation, 'automatizado');
  assert.equal(one.testRef, 'tests/<caminho>.test.ts');
  assert.equal(two.id, 'CT-XYZ-002');
  assert.equal(two.automation, 'manual');
  for (const s of qa.scenarios) assert.ok(s.contracts.includes('CA-XYZ-001'), `${s.id}: contracts ${JSON.stringify(s.contracts)}`);
  assert.equal(qa.evidence.length, 0);

  const md = appendEvidence(read(src), { ct: 'CT-XYZ-002', result: 'aprovado', date: '2026-10-28', where: 'staging', delivery: 'ENT-001' });
  const dir = mkdtempSync(join(tmpdir(), 'baco-qa-'));
  try {
    const copy = join(dir, 'qa.md');
    writeFileSync(copy, md);
    const again = readQa(copy);
    assert.equal(again.evidence.length, 1);
    assert.equal(again.evidence[0].ct, 'CT-XYZ-002');
    assert.equal(again.scenarios.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan template header parses', () => {
  const src = join(TEMPLATES, 'plano.md');
  assert.ok(existsSync(src), 'missing template plano.md');
  const header = readPlanHeader(read(src));
  assert.equal(header.specs.length, 1);
  assert.equal(header.specs[0].path, 'docs/specs/spec-<nome>.md');
  assert.equal(header.specs[0].version, '<versão>');
  assert.equal(header.baseRef, '<sha do commit>');
});

test('delivery templates carry their fields', () => {
  for (const f of ['arquitetura.md', 'adr.md', 'tarefa.md', 'progresso.md']) assert.ok(existsSync(join(TEMPLATES, f)), `missing template ${f}`);
  const plan = read(join(TEMPLATES, 'plano.md'));
  for (const h of ['Restrições globais', 'Foco de revisão', 'Entregas e tarefas', 'Faixas paralelas', 'Varredura de conflitos', 'Cobertura', 'Reconciliação']) {
    assert.ok(plan.includes(`## ${h}`), `plano.md: section "${h}" missing`);
  }
  const task = read(join(TEMPLATES, 'tarefa.md'));
  assert.ok(task.startsWith('# <TASK-ID> | <título>'));
  for (const f of ['Entrega', 'CAs', 'Resultado esperado', 'Critério de pronto', 'Interfaces', 'Classe', 'Nível/esforço', 'Testes da tarefa', 'baco/ENT-NNN-<TASK-ID>', 'Dependências']) {
    assert.ok(task.includes(f), `tarefa.md: "${f}" missing`);
  }
  assert.ok(read(join(TEMPLATES, 'progresso.md')).includes('## Decisões registradas'));
});

test('config template is valid', () => {
  const src = join(TEMPLATES, 'config.yaml');
  assert.ok(existsSync(src), 'missing template config.yaml');
  const resolved = resolveConfig(parseYamlSubset(read(src)));
  assert.deepEqual(resolved.warnings, []);
  assert.deepEqual(resolved.gates, DEFAULTS.gates);
  assert.deepEqual(resolved.manual_pending, DEFAULTS.manual_pending);
  assert.equal(resolved.tests.unit, 'npx vitest run --reporter=junit --outputFile=.baco/junit/unit.xml');
  assert.equal(resolved.tests.e2e_web, 'PLAYWRIGHT_JUNIT_OUTPUT_FILE=.baco/junit/e2e-web.xml npx playwright test --reporter=junit');
  assert.deepEqual(resolved.tracker, ['files']);
  assert.deepEqual(resolved.tests.patterns, DEFAULTS.tests.patterns);
  assert.equal(resolved.tests_quick.e2e_web, 'PLAYWRIGHT_JUNIT_OUTPUT_FILE=.baco/junit/e2e-web.xml npx playwright test --project=chromium --reporter=junit');
  assert.equal(resolved.tests.queue, undefined);
  assert.equal(resolved.app, null);
});

test('ci template mentions junit', () => {
  const src = join(TEMPLATES, 'ci-github-actions.yml');
  assert.ok(existsSync(src), 'missing template ci-github-actions.yml');
  const yml = read(src);
  assert.ok(yml.includes('.baco/junit'));
  assert.ok(yml.includes('upload-artifact'));
});

test('gates reference lists mandatory gates', () => {
  const src = join(SKILL_ROOT, 'references', 'gates.md');
  assert.ok(existsSync(src), 'missing references/gates.md');
  const md = read(src);
  for (const g of ['spec_approval', 'irreversible_action', 'merge_main']) assert.ok(md.includes(g), `gates.md: ${g} missing`);
  assert.ok(md.includes('never counts as approval'), 'gates.md: "never counts as approval" missing');
});

test('spec-model preserves convention rule', () => {
  const src = join(SKILL_ROOT, 'references', 'spec-model.md');
  assert.ok(existsSync(src), 'missing references/spec-model.md');
  const md = read(src);
  for (const p of ['existing ID convention', 'Never renumber']) assert.ok(md.includes(p), `spec-model.md: "${p}" missing`);
});

test('spec-change uses spec-diff', () => {
  const src = join(SKILL_ROOT, 'references', 'spec-change.md');
  assert.ok(existsSync(src), 'missing references/spec-change.md');
  const md = read(src);
  for (const p of ['baco spec-diff', 'baco plan-freshness']) assert.ok(md.includes(p), `spec-change.md: "${p}" missing`);
});

test('architecture reference covers proof and mobile', () => {
  const src = join(SKILL_ROOT, 'references', 'architecture.md');
  assert.ok(existsSync(src), 'missing references/architecture.md');
  const md = read(src);
  for (const p of ['ENT-001', 'devils-advocate', 'JUnit', 'Maestro']) assert.ok(md.includes(p), `architecture.md: "${p}" missing`);
});

test('planning covers delivery and engine', () => {
  const src = join(SKILL_ROOT, 'references', 'planning.md');
  assert.ok(existsSync(src), 'missing references/planning.md');
  const md = read(src);
  for (const p of ['1 delivery = 1 plan = 1 PR', 'plano.md', 'baco spec-diff', 'baco plan-freshness', 'git rev-parse']) assert.ok(md.includes(p), `planning.md: "${p}" missing`);
});

test('publication covers adapters', () => {
  const src = join(SKILL_ROOT, 'references', 'task-publication.md');
  assert.ok(existsSync(src), 'missing references/task-publication.md');
  const md = read(src);
  for (const p of ['gh issue create', 'source of truth']) assert.ok(md.includes(p), `task-publication.md: "${p}" missing`);
});

test('phase 6-9 references use the engine', () => {
  const mentions = new Set();
  for (const f of ['implementation.md', 'review.md', 'delivery.md', 'reconciliation.md']) {
    const src = join(SKILL_ROOT, 'references', f);
    assert.ok(existsSync(src), `missing references/${f}`);
    for (const cmd of bacoMentions(read(src))) mentions.add(cmd);
  }
  for (const c of ['check-branch', 'guard-tests', 'cost', 'trace', 'build-handoff', 'import-verdict', 'acceptance-report', 'qa-evidence', 'cleanup-branches', 'catalog']) {
    assert.ok(mentions.has(c), `phase 6-9 references: "baco ${c}" missing`);
  }
});

test('implementation uses branch convention', () => {
  const src = join(SKILL_ROOT, 'references', 'implementation.md');
  assert.ok(existsSync(src), 'missing references/implementation.md');
  assert.ok(read(src).includes('baco/ENT-NNN-<TASK-ID>'), 'implementation.md: task branch convention missing');
});

const REFERENCES = ['common-process', 'gates', 'configure', 'project-bootstrap', 'spec-model', 'spec-change', 'review-protocol', 'architecture', 'planning', 'task-publication', 'implementation', 'review', 'delivery', 'reconciliation'];
const skillMd = () => {
  const src = join(SKILL_ROOT, 'SKILL.md');
  assert.ok(existsSync(src), 'missing SKILL.md');
  return frontmatter(read(src));
};

test('SKILL.md frontmatter', () => {
  const { data } = skillMd();
  const plugin = JSON.parse(read(join(SKILL_ROOT, '..', '..', '.claude-plugin', 'plugin.json')));
  assert.equal(data.name, 'baco-sdd');
  assert.equal(data['metadata.version'], plugin.version, 'metadata.version differs from plugin.json');
  for (const p of ['criar spec', 'planejar implementação', 'relatório de aceite', '.baco/', 'CA mudou', 'atualizar teste do CA', 'continuar entrega', 'executar ENT-', 'aprovar spec', 'gate']) assert.ok((data.description ?? '').includes(p), `description: "${p}" missing`);
});

test('SKILL.md routes every phase', () => {
  const links = new Set(mdLinks(skillMd().body).map((t) => t.split('#')[0]));
  for (const r of REFERENCES) assert.ok(links.has(`references/${r}.md`), `SKILL.md: no link to references/${r}.md`);
});

test('SKILL.md has startup fallback', () => {
  const { body } = skillMd();
  for (const p of ['.baco/config.yaml', 'defaults', 'offer phase 0 once, without blocking', 'without blocking the requested phase']) assert.ok(body.includes(p), `SKILL.md: "${p}" missing`);
});

test('every baco flag mentioned exists in the command usage', async () => {
  const { pathToFileURL } = await import('node:url');
  const usages = {};
  for (const cmd of COMMANDS) usages[cmd] = (await import(pathToFileURL(commandFile(cmd)).href)).usage;
  for (const f of mdFiles().filter((p) => !inScripts(p))) {
    for (const [, cmd, rest] of read(f).matchAll(/\bbaco ([a-z][a-z-]+)([^`\n]*)/g)) {
      if (!usages[cmd]) continue;
      for (const [flag] of rest.matchAll(/--[a-z][a-z-]*/g)) assert.ok(usages[cmd].includes(`${flag} `) || usages[cmd].includes(`${flag}]`) || usages[cmd].includes(`${flag})`) || usages[cmd].includes(`${flag}=`), `${rel(f)}: "baco ${cmd}" has no flag ${flag}`);
    }
  }
});

test('no orphan references', () => {
  const sources = [join(SKILL_ROOT, 'SKILL.md'), ...listFiles(join(SKILL_ROOT, 'references'), '.md')].filter((p) => existsSync(p));
  const targets = (s) => mdLinks(read(s)).map((t) => join(dirname(s), t.split('#')[0]));
  for (const f of listFiles(join(SKILL_ROOT, 'references'), '.md')) {
    assert.ok(sources.some((s) => s !== f && targets(s).includes(f)), `orphan reference: ${rel(f)}`);
  }
});

// Plan 2.1: ideas from the video.
const ref = (name) => read(join(SKILL_ROOT, 'references', name));
// Phase 0: the rules in configure.md, the questions in the two files it points to.
const CONFIGURE_FILES = ['configure.md', 'configure-questions.md', 'configure-questions-tools.md', 'configure-questions-delivery.md'];
const configureAll = () => CONFIGURE_FILES.map(ref).join('\n');
const ENTRY_LABELS = ['O quê', 'Para quem', 'Por quê', 'Fica de fora', 'Como saber se deu certo'];
const ID_RE = /\b(?:RF|RN|RNF|INV|CA|CT|P)-(?:[A-Z]{2,6}-)?\d{3}\b/;
const entryBlock = (md) => {
  const start = md.indexOf('## Porta de entrada');
  if (start < 0) return null;
  const end = md.indexOf('\n## ', start + 1);
  return md.slice(start, end < 0 ? undefined : end);
};

test('spec templates open with the entry block', () => {
  for (const f of ['spec.md', 'spec-minima.md']) {
    const md = read(join(TEMPLATES, f));
    const block = entryBlock(md);
    assert.ok(block, `${f}: "## Porta de entrada" missing`);
    assert.ok(md.indexOf('## Porta de entrada') < md.indexOf('## 1.') || !md.includes('## 1.'), `${f}: block must come before section 1`);
    let at = -1;
    for (const label of ENTRY_LABELS) {
      const i = block.indexOf(`- **${label}:**`);
      assert.ok(i > at, `${f}: bullet "${label}" missing or out of order`);
      at = i;
    }
    const bullets = block.split('\n').filter((l) => /^- \*\*/.test(l));
    assert.equal(bullets.length, 5, `${f}: block must have exactly 5 bullets`);
    const visible = block.replace(/<!--[\s\S]*?-->/g, '');
    assert.ok(!ID_RE.test(visible), `${f}: block must not contain requirement IDs`);
    assert.ok(fold(block).includes('a definir'), `${f}: metric placeholder must offer "a definir"`);
    assert.ok(fold(block).includes('este bloco nao cria requisito'), `${f}: rule comment missing`);
  }
});

test('spec-model defines the entry block and the longevity test', () => {
  const md = ref('spec-model.md');
  for (const p of ['## Entry block', 'never creates a requirement', '`a definir`', 'Longevity test']) assert.ok(md.includes(p), `spec-model.md: "${p}" missing`);
  assert.ok(ref('common-process.md').includes('entry block'), 'common-process.md: neighbour rule missing');
});

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

test('adding the entry block to an existing spec changes no contract ID', () => {
  const base = read(join(FIXTURES, 'spec-exemplo.md'));
  const block = [
    '## Porta de entrada', '',
    '- **O quê:** criar e administrar empresas.',
    '- **Para quem:** pessoa autenticada que abre uma empresa.',
    '- **Por quê:** cada cliente precisa de dados isolados.',
    '- **Fica de fora:** cobrança e convites.',
    '- **Como saber se deu certo:** a definir.', '',
  ].join('\n');
  const head = base
    .replace('## 1. Controle documental', `${block}\n## 1. Controle documental`)
    .replace('| Versão | `1.2` |', '| Versão | `1.3` |')
    .replace('| 1.2 | Ana Souza | 2026-10-20 | Aprovação |', '| 1.2 | Ana Souza | 2026-10-20 | Aprovação |\n| 1.3 | Teste | 2026-10-28 | Porta de entrada adicionada, sem mudança de contrato. |');
  assert.ok(head.includes('| 1.3 | Teste'), 'history row not added');
  const d = diffSpecs(base, head);
  assert.deepEqual([d.added, d.modified, d.removed], [[], [], []]);
  const dir = mkdtempSync(join(tmpdir(), 'baco-block-'));
  try {
    const tmp = join(dir, 'spec.md');
    writeFileSync(tmp, head);
    assert.deepEqual(validateSpec(tmp).filter((x) => x.level === 'error'), []);
    assert.equal(readSpec(tmp).version, '1.3');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spec-change covers the entry block on existing specs', () => {
  const md = ref('spec-change.md');
  for (const p of ['## 5. Add the entry block to an existing spec', 'Porta de entrada adicionada, sem mudança de contrato.', 'additive only', 'only when the user asks', 'batch', 'baco spec-diff', 'baco plan-freshness', 'spec_approval', '`a definir`']) {
    assert.ok(md.includes(p), `spec-change.md: "${p}" missing`);
  }
  assert.ok(fold(read(join(SKILL_ROOT, 'SKILL.md'))).includes('porta de entrada'), 'SKILL.md: mode hint missing');
});

test('plan template carries the delivery level and still parses', () => {
  const md = read(join(TEMPLATES, 'plano.md'));
  assert.ok(md.includes('**Nível:** <leve, normal ou completo>'), 'plano.md: level line missing');
  assert.ok(md.indexOf('**Nível:**') > md.indexOf('**Entrega:**'), 'plano.md: level goes after Entrega');
  const header = readPlanHeader(md);
  assert.equal(header.specs.length, 1);
  assert.equal(header.baseRef, '<sha do commit>');
});

test('planning defines the three delivery levels', () => {
  const md = ref('planning.md');
  for (const p of ['## 1A. Delivery level', '`leve`', '`normal`', '`completo`', 'any one signal', 'all of', 'take the higher level', 'never-off gates']) {
    assert.ok(md.includes(p), `planning.md: "${p}" missing`);
  }
  assert.ok(ref('roles/planner.md').includes('Nível'), 'planner.md: level missing');
  assert.ok(read(join(SKILL_ROOT, 'SKILL.md')).includes('Delivery level'), 'SKILL.md: core rule missing');
});

test('risky deliveries carry rollback and alarm, echoed in the acceptance', () => {
  const plan = read(join(TEMPLATES, 'plano.md'));
  for (const p of ['## Se der errado', '- **Como voltar atrás:**', '- **Como vamos saber que quebrou:**']) assert.ok(plan.includes(p), `plano.md: "${p}" missing`);
  assert.ok(plan.indexOf('## Se der errado') < plan.indexOf('## Reconciliação'), 'plano.md: section goes before Reconciliação');
  const planning = ref('planning.md');
  for (const p of ['Se der errado', '`completo`', '`arriscada`']) assert.ok(planning.includes(p), `planning.md: "${p}" missing`);
  for (const f of ['delivery.md', 'roles/writer.md']) assert.ok(ref(f).includes('Se der errado'), `${f}: echo missing`);
});

test('architecture weighs the factors before proposing', () => {
  const md = ref('architecture.md');
  for (const p of ['`Peso`', '`alto`', '`médio`', '`baixo`', 'confirm the weights', 'pode seguir']) assert.ok(md.includes(p), `architecture.md: "${p}" missing`);
  assert.ok(md.indexOf('confirm the weights') < md.indexOf('## Mode Suggest'), 'weights must be confirmed in step 1, before Suggest');
});

test('ADR template records the decisive criterion and consequences', () => {
  const md = read(join(TEMPLATES, 'adr.md'));
  const order = ['## Por quê', '## Critério que decidiu', '## Custo de reverter', '## Custo mensal estimado'];
  assert.ok(!md.includes('## Consequências'), 'adr.md: Consequências was removed (overlaps Custo de reverter)');
  assert.ok(md.includes('o que fica mais difícil depois'), 'adr.md: Custo de reverter must cover what gets harder');
  let at = -1;
  for (const h of order) { const i = md.indexOf(h); assert.ok(i > at, `adr.md: "${h}" missing or out of order`); at = i; }
});

test('devils-advocate checks straw-man options and keep-as-is', () => {
  const md = ref('roles/devils-advocate.md');
  for (const p of ['straw-man', 'keep as is']) assert.ok(md.includes(p), `devils-advocate.md: "${p}" missing`);
});

test('technical-only changes have their own path', () => {
  const md = ref('architecture.md');
  const i = md.indexOf('## Technical change without behavior change');
  assert.ok(i > 0, 'architecture.md: section missing');
  const sec = md.slice(i, md.indexOf('\n## ', i + 1));
  for (const p of ['keep as is', 'no spec changes', 'baco trace', 'baco acceptance-report', 'nothing implemented', 'no delivery', '`normal`', '`completo`']) {
    assert.ok(sec.includes(p), `technical change: "${p}" missing`);
  }
  assert.ok(ref('reconciliation.md').includes('technical-only'), 'reconciliation.md: rule missing');
  assert.ok(fold(read(join(SKILL_ROOT, 'SKILL.md'))).includes('mudanca so tecnica'), 'SKILL.md: mode hint missing');
});

test('transcripts are sources, never loaded whole', () => {
  assert.ok(ref('project-bootstrap.md').includes('fontes/'), 'project-bootstrap.md: fontes/ missing');
  assert.ok(read(join(TEMPLATES, 'docs-README.md')).includes('`fontes/`'), 'docs-README.md: fontes/ missing');
  const md = ref('common-process.md');
  for (const p of ['transcript', 'never a contract', 'never load a whole transcript', 'cite']) assert.ok(md.includes(p), `common-process.md: "${p}" missing`);
});

test('final review: technical-only path keys on real catalog data and manual evidence', () => {
  const md = ref('architecture.md');
  const i = md.indexOf('## Technical change without behavior change');
  const sec = md.slice(i, md.indexOf('\n## ', i + 1));
  assert.ok(!sec.includes('não implementada'), 'uses a catalog state that does not exist');
  for (const p of ['`Versão implementada`', '`implementada`', 'baco qa-evidence', 'block']) assert.ok(sec.includes(p), `technical change: "${p}" missing`);
});

test('final review: entry block keeps the QA version in step', () => {
  const md = ref('spec-change.md');
  const sec = md.slice(md.indexOf('## 5. Add the entry block'));
  for (const p of ['`Versão da spec`', '`Situação do QA`']) assert.ok(sec.includes(p), `spec-change.md §5: "${p}" missing`);
});

test('plan 2.1 pending: entry block rules complete', () => {
  const change = ref('spec-change.md');
  for (const p of ['cited by a plan not yet delivered', 'same version', 'sem porta de entrada, por escolha', 'never offer it again']) assert.ok(change.includes(p), `spec-change.md: "${p}" missing`);
  assert.ok(/review the entry block/i.test(change.slice(0, change.indexOf('## 2.'))), 'spec-change.md §1: entry-block review step missing');
  assert.ok(ref('roles/spec-auditor.md').includes('Porta de entrada'), 'spec-auditor.md: block check missing');
  assert.ok(ref('spec-model.md').includes('never looks like a requirement'), 'spec-model.md: no-IDs reason');
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  assert.ok(skill.includes('offer section 5 of spec-change.md'), 'SKILL.md: hint must offer, not route');
  const plan = read(join(TEMPLATES, 'plano.md'));
  for (const p of ['uma spec só', 'nenhuma tarefa arriscada', 'migração que apaga dados']) assert.ok(plan.includes(p), `plano.md comment: "${p}" missing`);
  const arch = ref('architecture.md');
  for (const p of ['replaces factor questions the documents already answer', 'In Validate too']) assert.ok(arch.includes(p), `architecture.md: "${p}" missing`);
});

test('core names the Claude Code agents conditionally', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  for (const p of ['In Claude Code with the `baco` plugin', '`baco:<role>`', '`baco:implementer-<class>`', 'pass both the model and the effort in every call', '(references/ambientes.md)']) assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
  assert.ok(!skill.includes('the effort stays the agent'), 'SKILL.md: Claude Code takes the effort per call');
  const impl = ref('implementation.md');
  for (const p of ['baco:implementer-', 'models.<class>']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
});

test('simplification: no extra ceremony from the video ideas', () => {
  const planning = ref('planning.md');
  assert.ok(!planning.includes('Concorda?'), 'planning.md: level must not be a separate question');
  assert.ok(planning.includes('no separate question'), 'planning.md: level approved with the plan');
  for (const f of ['architecture.md', 'roles/architect.md']) assert.ok(!ref(f).includes('Consequências'), `${f}: Consequências removed`);
  const sec = ref('spec-change.md').slice(ref('spec-change.md').indexOf('## 5.'));
  assert.ok(!sec.includes('Vira uma nova versão da spec, que você aprova.'), 'spec-change §5: touch case must not create a version');
});

test('core reports only engine commands actually run', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  for (const p of ['Report only engine commands you actually ran', 'não rodado']) assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
});

test('communication pattern ties the engine report to commands actually executed', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  const pattern = skill.slice(skill.indexOf('### Communication pattern'), skill.indexOf('## Startup checks'));
  for (const p of ['**Motor:**', 'one row per `baco` command you executed', '**Não rodado:**', 'never from the phase checklist', 'never group']) {
    assert.ok(pattern.includes(p), `Communication pattern: "${p}" missing`);
  }
});

test('ambientes.md: level table matches every role header, translations and warnings present', () => {
  const amb = ref('ambientes.md');
  const level = { opus: 'forte', sonnet: 'medio', haiku: 'leve' };
  const effort = { high: 'alto', medium: 'medio', low: 'baixo' };
  const rows = Object.fromEntries([...amb.matchAll(/^\| ([a-z-]+) \| ([^|]+) \| ([^|]+) \|$/gm)].map(([, r, l, e]) => [r, [l.trim(), e.trim()]]));
  for (const f of listFiles(join(SKILL_ROOT, 'references', 'roles'), '.md')) {
    const name = basename(f, '.md');
    const head = read(f).split('\n').slice(0, 8);
    const lvl = head.map((l) => /^- Level: (\S+)$/.exec(l)).find(Boolean)?.[1];
    const eff = head.map((l) => /^- Effort: (\S+)$/.exec(l)).find(Boolean)?.[1];
    if (lvl === 'per-task') continue;
    assert.deepEqual(rows[name], [lvl, eff], `ambientes.md: row for ${name}`);
  }
  for (const p of ['`opus`', '`sonnet`', '`haiku`', 'Pass both the model and the effort in every call', '`model_reasoning_effort`', 'agents.default_subagent_model', '~/.codex/config.toml', '.codex/agents/*.toml', 'baco cost add', 'never goes into versioned files', 'not independent', 'fresh session']) {
    assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  }
});

test('SKILL.md: startup ignore check, plain-words communication, autonomy, waiver and edit-tool rules', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  for (const p of ['`.worktrees/`', '`.baco/local.env`', '`.gitignore`', '.git/info/exclude', 'Never ask a non-developer to run a technical command', 'a guard doing its job', 'Times are never estimated', '`baco progress` prints `Agora:`', '`TZ=<zona> date -Iminutes` batched with other work', 'Autonomous from phase 6', '`baco waive-review`', 'internal independent review is never waived', 'never by shell redirection', 'project scripts that carry their own guard']) {
    assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
  }
  assert.ok(/\| 2 \|[^\n]*simplifier/.test(skill) && /\| 7 \|[^\n]*simplifier/.test(skill), 'SKILL.md: simplifier in phases 2 and 7');
});

test('phases 6 and 7: autonomous run, resume, tests per task, review modes and waiver', () => {
  const impl = ref('implementation.md');
  for (const p of ['## 1A. Before the run', 'waits for the human check before it is merged', 'decidido pelo agente, conferir no fim', '`## Pendências`', 'baco run-tests --layer <layer> --quick --', '--ca <the task\'s CAs>', 'baco run-tests --smoke', 'baco run-tests --all --quick', '## 10. Long runs', 'parado por cota', '## 11. End-of-run summary', 'never by shell redirection']) {
    assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  }
  assert.ok(!impl.includes('is never started automatically'), 'implementation.md: a human stop must not block the whole run');
  const gates = ref('gates.md');
  assert.ok(gates.includes('waits for the human check before it is merged') && gates.includes('without a recorded waiver'), 'gates.md: non-blocking stop and waiver');
  const review = ref('review.md');
  for (const p of ['baco run-tests --all', 'simplifier', '--mode <pacote|repositorio>', 'baco waive-review ENT-NNN --by', 'never waived', 'without a recorded waiver']) assert.ok(review.includes(p), `review.md: "${p}" missing`);
  assert.ok(!review.includes('does include them'), 'review.md: the packet no longer carries the reports');
  const prog = read(join(TEMPLATES, 'progresso.md'));
  for (const p of ['## Retomada', '**Situação:**', '**Próximo passo:**', '## Esperando a pessoa']) assert.ok(prog.includes(p), `progresso.md: "${p}" missing`);
  assert.ok(prog.indexOf('## Retomada') < prog.indexOf('## Pendências'), 'progresso.md: Retomada comes first');
  assert.ok(ref('roles/task-reviewer.md').includes('baco run-tests'), 'task-reviewer runs the task tests');
});

test('resume without a BACO routine: no file of the plugin or the skill mentions the resume routine', () => {
  const root = join(SKILL_ROOT, '..', '..');
  const files = [...listFiles(SKILL_ROOT, '.md'), ...listFiles(join(root, 'commands'), '.md'), ...listFiles(join(root, 'agents'), '.md'), join(root, 'README.md')];
  for (const f of files) {
    const s = read(f);
    for (const bad of ['rotinas/baco-retomar', 'Tentativas da rotina', 'Rotina criada em', 'Rotina da Ratoeira', '[avisar]']) assert.ok(!s.includes(bad), `${f}: "${bad}" must be gone`);
  }
  const impl = ref('implementation.md');
  for (const p of ['parado por cota', 'Dono da execução', 'more than 6 hours', 'One conductor at a time', '"continuar" after the window renews', 'another account or another agent']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
});

test('Retomada carries the addresses of the tasks in progress, and git wins', () => {
  const prog = read(join(TEMPLATES, 'progresso.md'));
  assert.ok(prog.includes('### Tarefas em andamento'), 'progresso.md: table heading');
  assert.ok(prog.includes('| Tarefa | Ramo | Pasta de trabalho | Relatório | Último commit | Etapa | Revisões |'), 'progresso.md: table columns');
  // 1.6.0: the review rules that keep fix rounds short live in the method, not in each request.
  const proto = ref('review-protocol.md');
  for (const p of ['## Promise and class of a code finding', '`Promessa: fora`', 'aberta (fora da promessa)']) assert.ok(proto.includes(p), `review-protocol.md: "${p}" missing`);
  const impl = ref('implementation.md');
  for (const p of ['**The limit counts reviews.**', '`revisão N de M`', '**Recurring class.**', 'only what the fix changed']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  const tr = ref('roles/task-reviewer.md');
  for (const p of ['From the second review on, the review is of the fix only', 'Promessa: <ID ou fora>. Classe: <classe>.', '`Achados anteriores`']) assert.ok(tr.includes(p), `task-reviewer.md: "${p}" missing`);
  assert.ok(prog.indexOf('### Tarefas em andamento') < prog.indexOf('## Registro das tarefas'), 'progresso.md: table inside Retomada');
  for (const p of ['`Tarefas em andamento`', 'git wins and you correct the table', 'add the task\'s row to `Tarefas em andamento`']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
});

test('lean reading: by section, diff stat first, one file per command; what proves is read in full; test logs ignored', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  for (const p of ['Read lean, never lose content', '`git diff --stat`', 'Never read several files in one command', 'whatever proves something is read in full', 'the text of a criterion, the test that proves it, and the output of a test that failed', '`.baco/logs/`']) assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
  assert.ok(ref('configure.md').includes('Add `.baco/junit/`, `.baco/logs/` and `.baco/local.env` to `.gitignore`'), 'configure.md: logs folder ignored');
  assert.ok(ref('implementation.md').includes('If `.baco/junit/` or `.baco/logs/` is not in `.gitignore`'), 'implementation.md: logs folder ignored');
  assert.ok(ref('roles/implementer.md').includes('read its output in that log in full'), 'implementer reads a failing output in full');
});

test('briefs pass paths and IDs instead of copied text; the diff still goes as a diff', () => {
  assert.ok(read(join(SKILL_ROOT, 'SKILL.md')).includes('pass it by path and ID'), 'SKILL.md: brief by path and ID');
  assert.ok(ref('implementation.md').includes('Its brief gives paths and IDs, never copied text'), 'implementation.md: implementer brief');
  assert.ok(!ref('implementation.md').includes('the approved spec text of its CAs; the QA scenarios'), 'implementation.md: no copied spec text');
  assert.ok(ref('review.md').includes('the brief gives paths and IDs, never copied text') && ref('review.md').includes('handed over as a diff'), 'review.md: final-reviewer brief');
  for (const f of listFiles(join(SKILL_ROOT, 'references', 'roles'), '.md')) {
    if (basename(f) === 'cold-reader.md') continue;
    assert.ok(read(f).includes('- How inputs arrive: the conductor names files by path and items by ID'), `${basename(f)}: inputs by path and ID`);
  }
});

test('review roles write only their own report and return verdict, counts and path; the conductor checks git status', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  assert.ok(!skill.includes('a read-only role cannot write'), 'SKILL.md: old inline-detail rule gone');
  for (const p of ['writes only its own report, at the one path you name in the brief', 'the count of findings per severity and the path', '[dispatch.md](references/dispatch.md), section 1']) assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
  // The detail lives in dispatch.md, so SKILL.md fits the 24 KB Antigravity loads.
  const dispatch = ref('dispatch.md');
  for (const p of ['in every folder the role worked in: before dispatching it, note the output', 'becomes a finding against that review', '`.baco/logs/revisoes/`']) assert.ok(dispatch.includes(p), `dispatch.md: "${p}" missing`);
  for (const r of ['cold-reader', 'spec-auditor', 'simplifier', 'devils-advocate', 'task-reviewer', 'final-reviewer', 'acceptance-validator', 'ci-triage', 'pr-reviewer']) {
    const s = ref(`roles/${r}.md`);
    assert.ok(/^- Tools: report$/m.test(s), `${r}: Tools: report`);
    assert.ok(s.includes('Do not create, edit or delete any file except your report') || s.includes('Do not create, edit or delete any file except your report,'), `${r}: write limited to the report`);
    assert.ok(s.includes('Write the report to the path the conductor named') && s.includes('the report path'), `${r}: returns the path`);
  }
  const impl = ref('implementation.md');
  assert.ok(impl.includes('revisao/<TASK-ID>-revisao-NN.md') && impl.includes('Then run `git status` in the task\'s folder'), 'implementation.md: task review report and check');
  assert.ok(ref('roles/implementer.md').includes('the path of the review report'), 'implementer reads the findings in the report');
  assert.ok(ref('review.md').includes('revisao/revisao-final-NN.md'), 'review.md: final review report path');
});

test('language: a phase is always named to the person by number and plain name', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  assert.ok(skill.includes('Never say a phase by number alone: give its name and what it does in a few plain words'), 'SKILL.md: phase name rule missing');
  for (const p of ['8 Entrega', '(Entrega: bateria completa de testes, relatório de aceite, PR e junção)', '(o que o sistema deve fazer)', '(atualizar as specs com o entregue)']) assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
  // The config keys list lives once, in configure.md; SKILL.md points to it.
  assert.ok(skill.includes('"Existing config without the new keys": read only that section') && !skill.includes('`test_runs.screen_task_full`'), 'SKILL.md: config keys list pointed to, not copied');
  for (const p of ['0 Configuração', '1 Início do projeto', '2 Especificação', '3 Arquitetura', '4 Planejamento', '5 Publicação das tarefas', '6 Construção', '7 Revisão', '8 Entrega', '9 Reconciliação']) assert.ok(skill.includes(p), `SKILL.md: phase name "${p}" missing`);
});

// A real delivery: the conductor switched while two test runs it had started in the host's background
// were still running; their end woke it after it concluded, and it read the results and wrote a report.
test('end of a run: the stop Situação is the last record, and the host memory is never written', () => {
  const impl = ref('implementation.md');
  for (const p of ['The stop `Situação` (any value other than `rodando`) is the last record of the run', 'Never write to the host\'s own memory', '`## Lições aprendidas` in phase 9', 'Antigravity and Codex have this rule only',
    'it lives outside the project', 'and the next conductors never read it']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  assert.ok(!impl.includes('becomes a permission card'), 'implementation.md: the memory reason is no longer the permission card');
});

test('conversation size: nothing left running in the background at a switch, and a woken previous conversation does no work', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  for (const p of ['with nothing left running in the background, open the next conversation', 'A previous conversation woken by anything does no work: it concludes again and ends.']) assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
  const dispatch = ref('dispatch.md');
  for (const p of ['**Woken after the switch.**', 'whatever woke it', 'the end of a command it left running in the background', 'a subagent\'s result', 'no report of what arrived', '`concluir`, without `link`', 'Only the person writing to it directly gets an answer', '**Nothing left running in the background.**', 'Before `abrir`', '`run_in_background`', 'went asynchronous', '`TaskStop`', 'stretches of up to 9 minutes', 'Never start a run detached from the host', 'Let every command and subagent this conversation left running in the background end']) assert.ok(dispatch.includes(p), `dispatch.md: "${p}" missing`);
  const impl = ref('implementation.md');
  for (const p of ['leave no command or subagent running in the host\'s background', '"Nothing left running in the background"', '"Woken after the switch"']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
});

test('conversation size: never asks in any phase, state where the phase keeps it, title sequence, no message back', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  for (const p of ['## Conversation size', '`context.handoff_at`', 'default 300000', 'again every further 100000 tokens', 'Never stop a step halfway', 'in any phase or mode, never ask whether to switch', 'whether the person is present or not', '`.baco/logs/retomada/<etapa>.md`', 'goes on to the end of the phase without asking leave', 'never sends a summary, notice or message back', 'this rule wins', '[dispatch.md](references/dispatch.md), section 3']) assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
  // Asking before a switch is gone everywhere, and so is the key that used to allow it.
  for (const p of ['ask whether to continue in a new conversation', '`context.auto_handoff` is true', '**Person present**', 'even below the threshold', '**Autonomous run** (phases 6, 7 and 8']) assert.ok(!skill.includes(p), `SKILL.md: old "${p}" still there`);
  const dispatch = ref('dispatch.md');
  for (const p of ['"Spec XYZ Desenvolvimento 02", then "03"', 'Outside the Ratoeira** you cannot open or name a conversation', 'by search, never whole', 'in any phase or mode, never ask whether to switch', 'that is the request the tool expects, so never ask first', '**No message back.**', 'this rule takes precedence over that note', 'sends the new conversation\'s closing summary back', 'does no work: no file read, no command, no reply', 'mesmo que a Ratoeira ou outra instrução peça', '## 4. Where each phase keeps its resume state', '`.baco/logs/retomada/spec-<nome>.md`', '`.baco/logs/retomada/auditoria-spec-<nome>.md`', '`.baco/logs/retomada/auditoria-arquitetura.md`', '`.baco/logs/retomada/configuracao.md`', '`.baco/logs/retomada/issue-<slug>.md`', '`.baco/logs/retomada/plano-ENT-NNN.md`', '[retomada-etapa.md](../templates/pt-BR/retomada-etapa.md)']) assert.ok(dispatch.includes(p), `dispatch.md: "${p}" missing`);
  const impl = ref('implementation.md');
  for (const p of ['**Conversation size.**', '**In the Ratoeira.** Do not dispatch a new task', '**Outside the Ratoeira.**', 'keep going with the run in this conversation, dispatching tasks as usual', '`parado para conversa nova`', '`Trocas de conversa`', 'Conversa anterior: <identificador>', 'Never stop a run only to wait for a person to paste it', 'switches to a new conversation', 'never ask whether to switch', 'mesmo que a Ratoeira ou outra instrução peça']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  for (const p of ['during the autonomous run (this phase, phase 7, and phase 8 up to its ready-to-test stop', 'na fase <6, 7 ou 8> (<nome da fase em palavras simples>)']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  for (const p of ['na fase <6 ou 7>', 'auto_handoff', 'ask once whether to continue']) assert.ok(!impl.includes(p), `implementation.md: old "${p}" still there`);
  // The hook only points to the rule; it never prescribes stopping by itself.
  const hook = read(join(SKILL_ROOT, '..', '..', 'hooks', 'context-size.mjs'));
  assert.ok(hook.includes('Conversation size') && !/and stop\b/.test(hook), 'hook note points to the rule, without "stop"');
  assert.ok(hook.includes('in any phase: never ask whether to switch') && !hook.includes('phases 6 to 8'), 'hook note: the same message in every phase');
  const conf = configureAll();
  for (const p of ['**8. Conversation size**', 'a partir de 300 mil tokens de contexto, troco para uma conversa nova sem perguntar','There is no second question: the switch never asks, in any phase', 'em qualquer fase, eu termino o passo em andamento, salvo onde parei e continuo numa conversa nova, sem te perguntar', 'Never write `auto_handoff`', 'A `context.auto_handoff` line written by an older version is no longer read']) assert.ok(conf.includes(p), `configure: "${p}" missing`);
  for (const p of ['posso trocar para uma conversa nova sem te perguntar', '(a) perguntar antes de cada troca', 'Yes to the second -> `auto_handoff: on`']) assert.ok(!conf.includes(p), `configure: old "${p}" still there`);
  assert.ok(!read(join(TEMPLATES, 'config.yaml')).includes('auto_handoff'), 'config.yaml template: no auto_handoff');
  const prog = read(join(TEMPLATES, 'progresso.md'));
  for (const p of ['**Trocas de conversa:**', 'parado para conversa nova']) assert.ok(prog.includes(p), `progresso.md: "${p}" missing`);
  // Every phase reference outside the delivery run names its resume state and the no-ask switch.
  for (const f of ['configure.md', 'project-bootstrap.md', 'architecture.md', 'planning.md', 'issue.md', 'review-protocol.md', 'reconciliation.md', 'task-publication.md']) {
    const t = ref(f);
    assert.ok(t.includes('Resume state') && t.includes('[dispatch.md](dispatch.md), section 4') && t.includes('Past `context.handoff_at`, switch without asking'), `${f}: resume state and switch pointer missing`);
  }
  const stage = read(join(TEMPLATES, 'retomada-etapa.md'));
  for (const p of ['## Retomada', '- **Situação:**', '- **Execução autônoma:**', '- **Conversa condutora:**', '- **Próximo passo:**', '- **Início da etapa:**', '- **Trocas de conversa:**', '### Relatórios das revisões', '### Tratamento dos achados', '### Decisões do agente', '### Perguntas para a pessoa', '### Instruções da pessoa', 'parado na aprovação', '`.baco/logs/retomada/<etapa>.md`']) assert.ok(stage.includes(p), `retomada-etapa.md: "${p}" missing`);
});

test('phase 2 autonomous stretch: from the end of discovery to spec_approval without asking leave, one message at the gate', () => {
  const model = ref('spec-model.md');
  for (const p of ['## Autonomous stretch', 'never ask leave between steps', 'never ask whether to continue in a new conversation', 'never bring the person a question you can decide', '`.baco/logs/retomada/spec-<nome>.md`', '`Execução autônoma: sim`', '`autonomy-guard`', '1. **Write.**', '2. **Validate.**', '3. **Review.**', '4. **Simplify.**', '5. **Close.**', 'exit 0', '**critical:**', 'Only the affected part waits', 'decidido pelo agente, conferir no fim', 'The single message at the gate', 'the agent\'s decisions to check', 'the product doubts left and the critical cases', '`Situação: parado na aprovação`', 'Only after an explicit "sim" set `Aprovada`', '**Step by step on request.**']) assert.ok(model.includes(p), `spec-model.md: "${p}" missing`);
  assert.ok(!model.includes('## Before the approval gate'), 'spec-model.md: old heading still there');
  const change = ref('spec-change.md');
  for (const p of ['once discovery closes, the rest of this section runs as the autonomous stretch', 'At the gate, the single message presents the delta']) assert.ok(change.includes(p), `spec-change.md: "${p}" missing`);
  assert.ok(ref('common-process.md').includes('End of the conversation. In phase 2, once discovery closes'), 'common-process.md: end of discovery');
  assert.ok(ref('review-protocol.md').includes('In the autonomous stretch of phase 2'), 'review-protocol.md: findings in the stretch');
  for (const p of ['Before `spec_approval`, phase 2 is autonomous too once discovery closes', 'No phase ever stops to ask whether it may continue in a new conversation']) assert.ok(ref('gates.md').includes(p), `gates.md: "${p}" missing`);
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  assert.ok(skill.includes('**Phase 2 runs on its own after discovery** up to `spec_approval`'), 'SKILL.md: phase 2 core rule');
  assert.ok(skill.includes('the unfinished stage files in `.baco/logs/retomada/`'), 'SKILL.md: startup state reads stage files');
  // spec_approval stays never off.
  assert.ok(ref('gates.md').includes('`spec_approval`, `irreversible_action` and `merge_main` stay on whatever any layer says'));
});

test('roles run as subagents whenever the host has them; inline only without subagents', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  assert.ok(!skill.includes('Run a role inline by default'), 'SKILL.md: inline is no longer the default');
  for (const p of ['When the host offers subagents, every role runs as a subagent, always', 'never run inline in your session', 'only when the host has no subagents, run a role inline']) assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
});

test('review fixes: resume guards, execution rules, waiver entry, tests-settings scope', () => {
  const impl = ref('implementation.md');
  for (const p of ['Dono da execução', 'more than 6 hours', 'One conductor at a time']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  assert.ok(!impl.includes('mais de 3 horas') && !impl.includes('more than 3 hours'), 'implementation.md: the stale threshold is 6 hours');
  assert.ok(impl.includes('`tests_quick` or `app.smoke`, `.baco/local.env`'), 'implementation.md: never-edit list');
  const prog = read(join(TEMPLATES, 'progresso.md'));
  for (const p of ['**Dono da execução:**', 'mais de 6 horas']) assert.ok(prog.includes(p), `progresso.md: "${p}" missing`);
  const conf = ref('configure.md');
  for (const p of ['git worktree add', 'git worktree list', '`permissions.ask`','git checkout <m>*', 'git push *:<i>*', 'Bash(node *baco.mjs waive-review*)', 'Bash(node *baco.mjs import-verdict*)', 'Bash(node *baco.mjs import-pr-verdict ENT-*)', 'Bash(opencode run*)', 'Bash(codex exec *--dangerously-bypass-approvals-and-sandbox*)', 'Bash(codex exec *sandbox_mode*)', 'Bash(codex exec *--approve-for-me*)', 'Bash(codex exec *--ignore-rules*)', 'Bash(codex exec *--dangerously-bypass-hook-trust*)', 'Bash(codex exec *workspace-write*)', 'Bash(gh pr merge*)', 'Bash(gh pr create --draft --base * --head baco/*)', 'Bash(codex exec * -s read-only *)', 'deny, then ask, then allow', '<projeto>-revisao-ENT-NNN-rNN', 'a cópia para o revisor, ao lado do projeto', 'onde fica o que já foi aprovado']) assert.ok(conf.includes(p), `configure.md: "${p}" missing`);
  assert.ok(ref('test-commands.md').includes('\n\n## Machine settings: `.baco/local.env`'), 'test-commands.md: heading on its own line');
  const waiver = 'a current waiver recorded by the human (`baco waive-review`)';
  assert.ok(read(join(SKILL_ROOT, 'SKILL.md')).includes(waiver), 'SKILL.md: row 8 accepts the waiver');
  assert.ok(ref('delivery.md').includes('a current waiver recorded by the human exists (`baco waive-review`'), 'delivery.md: entry accepts the waiver');
  assert.ok(ref('delivery.md').includes('`baco run-tests --all`'), 'delivery.md: local mode uses run-tests');
  assert.ok(ref('gates.md').includes('`tests_quick` section or `app.smoke`'), 'gates.md: CONFIG_TESTS_CHANGED scope');
  assert.ok(ref('roles/implementer.md').includes('`.baco/local.env`'), 'implementer never edits local.env');
  const rev = read(join(TEMPLATES, 'prompt-revisor-repositorio.md'));
  assert.ok(!rev.includes('ver o histórico') && rev.includes('mudancas.diff') && rev.includes('npm ci'), 'repo reviewer prompt: no history, installs inside the copy');
});

test('0.1.1 instruction fixes are present in the skill text', () => {
  const ref = (n) => read(join(SKILL_ROOT, 'references', n));
  const conf = ref('configure.md');
  for (const p of ['### When a write is blocked', '### Records outside the delivery folder', '`provenance.ignore`', 'Never try to get around the block yourself', 'another AI of the Ratoeira']) assert.ok(conf.includes(p), `configure.md: "${p}" missing`);
  const impl = ref('implementation.md');
  for (const p of ['When a write is blocked', 'one at a time', 'test queue', 'publicar-ratoeira', '`provenance.ignore`']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  assert.ok(ref('spec-change.md').includes('re-read the WHOLE spec'), 'spec-change.md: whole-spec reread');
  assert.ok(ref('reconciliation.md').includes('validada sem revisão externa') && ref('reconciliation.md').includes('merge commit of the delivery on the integration branch'), 'reconciliation.md: waiver state and tag sha');
  assert.ok(read(join(SKILL_ROOT, 'references', 'roles', 'reconciler.md')).includes('validada sem revisão externa'), 'reconciler.md');
  assert.ok(read(join(SKILL_ROOT, 'templates', 'pt-BR', 'catalogo-de-specs.md')).includes('- `validada sem revisão externa`'), 'catalog template state');
  assert.ok(ref('delivery.md').includes("keeps the writer's text") && !ref('delivery.md').includes('overwrites the slot'), 'delivery.md: writer text');
  const task = read(join(SKILL_ROOT, 'templates', 'pt-BR', 'tarefa.md'));
  assert.ok(task.includes('| Faixa |') && task.includes('| Arquivos prováveis |'), 'tarefa.md: lane and files');
  assert.ok(ref('architecture.md').includes('### Preview for the owner'), 'architecture.md: preview');
});

test('config questions for harnesses and PR review, and the offer for keys an older config lacks', () => {
  const conf = configureAll();
  for (const p of ['**9. AI tools** (`harnesses`)', '**10. Review of the delivery\'s PR**', '`review.pr.reviewer`', '`review.pr.auto_fix`', 'implementers: on', 'implementers: off', '## Existing config without the new keys', 'offer once, before building', 'ask only the questions of the missing keys']) assert.ok(conf.includes(p), `configure.md: "${p}" missing`);
  // Every import-verdict is asked; only import-pr-verdict (no file, latest round) is allowed.
  assert.ok(!conf.includes('import-verdict * -)') && !conf.includes('import-verdict ENT-* *'), 'configure.md: the import-verdict ask is never narrowed, nor allowed with a file');
  assert.ok(!conf.includes('Bash(opencode run * --agent plan *)'), 'configure.md: OpenCode is asked, not allowed');
  for (const p of ['`before_pr`', 'rascunho, sem perguntar', 'marcar esse rascunho como pronto']) assert.ok(conf.includes(p), `configure.md: "${p}" missing`);
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  for (const p of ['`harnesses`', '`review.pr`', 'offer once to ask only the new questions before building']) assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
});

test('the plan decides harness, model and effort per task and role; the conductor follows it', () => {
  const plan = read(join(TEMPLATES, 'plano.md'));
  assert.ok(plan.includes('| Nível/esforço | Harness e modelo | Faixa |'), 'plano.md: task harness column');
  assert.ok(plan.includes('| Papel | O que faz | Nível | Harness | Modelo e esforço |'), 'plano.md: agents harness column');
  assert.ok(read(join(TEMPLATES, 'tarefa.md')).includes('| Harness e modelo |'), 'tarefa.md: harness field');
  const planning = ref('planning.md');
  for (const p of ['| Harness and model |', 'the conductor only follows the table', '`review.pr.reviewer`', 'less independent']) assert.ok(planning.includes(p), `planning.md: "${p}" missing`);
  assert.ok(ref('roles/planner.md').includes('`harnesses`'), 'planner reads harnesses');
  assert.ok(ref('implementation.md').includes('never pick another harness or model at run time'), 'implementation follows the plan');
  const amb = ref('ambientes.md');
  assert.ok(!/codex exec [^`]*--ephemeral/.test(amb),'ambientes.md: a Codex call must keep its session, or cost measure cannot read it');
  assert.ok(amb.includes('No `--ephemeral`'), 'ambientes.md: says why the Codex session is kept');
  for (const p of ['## 5. Harnesses of the project', 'decided in the plan, never at run time', 'only read-only roles', '`implementers: on`', 'codex exec -m <model> -c model_reasoning_effort=<high|medium|low> -c skills.max_context_tokens=2500 -s read-only', '-o <answer file>', 'opencode run -m <provider/model>', '--harness', '## 8. Running a role in a fresh session', 'The pr-reviewer never runs in this conversation']) assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  assert.ok(skill.includes('the pr-reviewer never runs inline'), 'SKILL.md: the pr-reviewer never runs inline');
  assert.ok(ref('dispatch.md').includes('git status --porcelain --ignored --untracked-files=all -- .baco .worktrees'), 'dispatch.md: ignored paths in the check');
});

test('PR review: draft PR or local diff, agent verdict straight from its file, person verdict confirmed, ready to test, merge stays human', () => {
  const review = ref('review.md');
  assert.ok(!review.includes('baco import-verdict ENT-NNN <resposta.md>'), 'review.md: the agent answer goes through import-pr-verdict');
  for (const p of ['gh pr create --draft', 'local diff of the delivery branch', 'baco build-handoff ENT-NNN --mode pr', 'baco import-pr-verdict ENT-NNN', 'without the person', 'never runs inline in your session', 'only with the person\'s confirmation', 'falls back to `pessoa`', '**Person reviewer**', 'The person states the verdict line', 'never choose or change a severity', 'an instruction, not an enforced isolation', 'only after they confirm that exact text', 'Never edit, complete, summarize or write an agent\'s', 'less independent', '`review.pr.auto_fix` on', 'Always ask the human first, whatever `auto_fix` says', 'which checks only the corrections', 'ready to test']) assert.ok(review.includes(p), `review.md: "${p}" missing`);
  const delivery = ref('delivery.md');
  for (const p of ['**Ready to test.**', 'gh pr ready <number>', '"pode juntar"', 'Preview for the owner']) assert.ok(delivery.includes(p), `delivery.md: "${p}" missing`);
  const gates = ref('gates.md');
  assert.ok(gates.includes('the draft opened for the review in phase 7 is not a request to merge'), 'gates.md: before_pr on the ready PR');
  assert.ok(gates.includes('an agent\'s verdict imported without the person included'), 'gates.md: agent verdict is an input');
  const impl = ref('implementation.md');
  assert.ok(impl.includes('until the delivery is ready for the person to test'), 'implementation.md: run ends ready to test');
  assert.ok(!impl.includes('external review question'), 'implementation.md: old stop point gone');
});

test('Codex separates project rules for the conductor from the external implementer rules', (t) => {
  const conductor = join(SKILL_ROOT, 'templates/codex/conductor.rules');
  const worker = join(SKILL_ROOT, 'templates/codex/baco.rules');
  assert.ok(existsSync(conductor));
  assert.ok(configureAll().includes('templates/codex/conductor.rules'));
  if (spawnSync('codex', ['--version']).error?.code === 'ENOENT') return t.skip('Codex CLI unavailable');
  const check = (rules, ...args) => {
    const call = spawnSync('codex', ['execpolicy', 'check', '--rules', rules, '--', ...args], { encoding: 'utf8' });
    assert.equal(call.status, 0, call.stderr);
    return JSON.parse(call.stdout).decision;
  };
  for (const args of [['git', 'commit', '-m', 'sample'], ['git', 'push', 'origin', 'baco/example'], ['gh', 'pr', 'view']]) {
    assert.equal(check(conductor, ...args), undefined);
    assert.equal(check(worker, ...args), 'forbidden');
  }
  for (const args of [['sudo', 'true'], ['rm', '-rf', 'example'], ['git', 'reset', '--hard'], ['git', 'push', '--force']]) {
    assert.equal(check(conductor, ...args), 'forbidden');
  }
  assert.equal(check(conductor, 'gh', 'pr', 'merge', '1'), undefined);
});

test('harness sandbox: protegida, rede and livre, the Codex call of each, the command rules and the setup question', () => {
  const amb = read('skills/baco-sdd/references/ambientes.md');
  const conf = configureAll();
  const rules = read('skills/baco-sdd/templates/codex/baco.rules');
  const tpl = read('skills/baco-sdd/templates/pt-BR/config.yaml');
  for (const p of ['**Sandbox.**', '`protegida`', '`rede`', '`livre`', 'templates/codex/baco.rules', '`.codex/rules/baco.rules`',
    'ignores a per-call trust override, so BACO adds none', 'git worktree add --detach .baco/logs/harness-check/codex-escrita HEAD', 'trust_level = "trusted"', '-c sandbox_workspace_write.network_access=true',
    'shell_environment_policy.set={npm_config_cache="/tmp/baco-npm-cache"}', '-s danger-full-access', 'Start every Codex call in the background from the beginning', 'Do not add `< /dev/null` instead',
    'Never `--approve-for-me`', '`regra: sim`', 'identical to the skill\'s template (`cmp`)']) assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  for (const p of ['`harnesses.<name>.sandbox`', '(a) protegida', '(b) rede', '(c) livre', 'Minha recomendação: (b) rede', 'Padrão: (b) rede.', 'A caixa vale a partir da próxima conversa', '`Bash(git switch docs/*)`',
    '`.codex/rules/baco.rules` there']) assert.ok(conf.includes(p), `configure.md: "${p}" missing`);
  for (const p of ['pattern = ["sudo"]', 'pattern = ["git", "push"]', 'pattern = ["git", "commit"]', 'pattern = ["git", "reset", "--hard"]',
    'pattern = ["rm", ["-rf"', 'pattern = ["gh"]', 'decision = "forbidden"', 'justification = "BACO:']) assert.ok(rules.includes(p), `baco.rules: "${p}" missing`);
  assert.equal((rules.match(/decision = "forbidden"/g) || []).length, (rules.match(/prefix_rule\(/g) || []).length, 'every BACO rule forbids');
  assert.ok(tpl.includes('#   sandbox: rede'), 'config template shows the sandbox key');
  for (const p of ["**Claude Code's sandbox.**", '"allowUnsandboxedCommands": false', '"excludedCommands": ["codex exec *", "git worktree remove *", "git worktree prune"]', '"allowedDomains"', 'BACO_QUEUE_DIR="<your $TMPDIR>/baco-queue"', 'never `git add -A`', 'apply in the next conversation',
    'CONNECT tunnel failed, response 403', 'only two values make sense', 'reachable only by that same command']) assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  for (const p of ['Liberdade dos meus comandos', 'Vou liberar estes endereços', "**Claude Code's sandbox.** When `harnesses.claude-code.sandbox` is `rede`"]) assert.ok(conf.includes(p), `configure.md: "${p}" missing`);
  assert.ok(read('skills/baco-sdd/SKILL.md').includes('offer once to turn it on'), 'SKILL.md: startup offer for the sandbox');
});

test('harness check before the plan; the conductor commits for an implementer on another harness', () => {
  const amb = ref('ambientes.md');
  for (const p of ['**Check before relying on it.**', '.baco/logs/harnesses.md', 'Never retry with a sandbox wider than the configured value', '**Implementer on another harness: you commit.**', '`.git/worktrees/<name>`', 'Implementado por: <harness>, <model>, <effort>']) assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  assert.ok(configureAll().includes('Check before relying on it'), 'configure files: checks each tool');
  assert.ok(ref('planning.md').includes('only in a mode whose check passed'), 'planning.md: only checked harnesses');
  const impl = ref('implementation.md');
  assert.ok(impl.includes('**Other harnesses.**') && impl.includes('That implementer does not commit'), 'implementation.md: re-check and commit rule');
  assert.ok(ref('roles/implementer.md').includes('do not commit and do not run `baco check-branch` or `baco guard-tests`'), 'implementer: no commit on another harness');
});

test('cost is measured from the transcripts, for deliveries and for stages outside them', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  const M = 'baco cost measure ENT-NNN --conductor-harness <harness> --write';
  assert.ok(skill.includes('`baco cost measure`') && skill.includes('[dispatch.md](references/dispatch.md), section 2'), 'SKILL.md: measure rule and pointer');
  for (const p of [M, 'docs/custo-projeto.md']) assert.ok(ref('dispatch.md').includes(p), `dispatch.md: "${p}" missing`);
  assert.ok(ref('delivery.md').includes(M), 'delivery.md: measure before the report');
  assert.ok(ref('reconciliation.md').includes(M), 'reconciliation.md: measure again');
  assert.ok(ref('common-process.md').includes('baco cost measure --since'), 'common-process.md: stage cost');
  assert.ok(read(join(TEMPLATES, 'plano.md')).includes('**Início:**'), 'plano.md: start line');
});

test('clean install proven in the skeleton task; reviewers never judge a command by reading', () => {
  for (const f of ['planning.md', 'implementation.md', 'architecture.md']) assert.ok(ref(f).includes('Skeleton task'), `${f}: skeleton task`);
  assert.ok(ref('review-protocol.md').includes('**Claims about commands.**'), 'review-protocol.md: shared rule');
  for (const r of ['task-reviewer', 'final-reviewer', 'pr-reviewer']) assert.ok(ref(`roles/${r}.md`).includes('from reading alone'), `${r}: run or mark not verified`);
  assert.ok(read(join(TEMPLATES, 'prompt-revisor-pr.md')).includes('não foi verificado'), 'PR prompt: not verified');
});

// Review: without the flag the engine assumes a Claude Code conductor; a Codex conductor became `avulsa`.
test('every instruction that measures cost names the conductor harness', () => {
  const files = { 'SKILL.md': read(join(SKILL_ROOT, 'SKILL.md')) };
  for (const f of ['dispatch.md', 'reconciliation.md', 'common-process.md', 'implementation.md', 'delivery.md']) files[f] = ref(f);
  let seen = 0;
  for (const [name, text] of Object.entries(files)) {
    for (const m of text.matchAll(/`baco cost measure[^`]*`/g)) {
      seen++;
      if (/--session|--write|--since|ENT-NNN/.test(m[0])) assert.ok(m[0].includes('--conductor-harness <'), `${name}: ${m[0]}`);
    }
  }
  assert.ok(seen >= 5, `measure instructions found: ${seen}`);
  assert.ok(files['dispatch.md'].includes('`--conductor-harness`'), 'dispatch.md: says what the flag is for');
});

// E2E round C: the validator read only titles; the simplifier called "safe" a cut that reopened a defect.
test('acceptance validator reads test bodies and reports what it read and ran; simplifier code cuts need a covering test', () => {
  const v = ref('roles/acceptance-validator.md');
  for (const p of ['read its body', 'Never judge from the title alone', '.worktrees/copia-validador-NN', '`Lido:`', '`Rodado:`', 'cannot be `confirmado`']) assert.ok(v.includes(p), `acceptance-validator: "${p}" missing`);
  assert.ok(ref('delivery.md').includes('names no test read'), 'delivery.md: incomplete validator report is sent back');
  const s = ref('roles/simplifier.md');
  for (const p of ['`precisa de teste`', '`muda comportamento`', 'existing tests prove the behavior stays the same', '`Coberto por:', 'a fix added to close a review finding']) assert.ok(s.includes(p), `simplifier: "${p}" missing`);
  const r = ref('review.md');
  for (const p of ['only through an INT task with a test', 'first writes the test of the current behavior', 'never applied in the run', 'without naming a covering test is treated as `precisa de teste`']) assert.ok(r.includes(p), `review.md: "${p}" missing`);
});

// 1.2.0: the GitHub Project board stayed in Backlog the whole delivery. Configuration asks for it,
// publication adds the issues, every task event syncs it through the engine, and a failure never stops.
test('GitHub Project board: asked in configuration, filled at publication, synced at every task event', () => {
  const c = configureAll();
  for (const p of ['**2B. Project board**', 'gh project list --owner', 'gh project field-list', '`project`', 'gh auth refresh -s project', 'do not try another way', 'Bash(gh project item-edit *)']) assert.ok(c.includes(p), `configure.md: "${p}" missing`);
  const pub = ref('task-publication.md');
  for (const p of ['### Project board', 'gh project item-add', 'baco board ENT-NNN', '--applied', 'never stops the delivery', '`## Pendências`', 'Issue mãe', 'nothing ever reads the board']) assert.ok(pub.includes(p), `task-publication.md: "${p}" missing`);
  const impl = ref('implementation.md');
  for (const p of ['**Project board.**', 'baco board ENT-NNN', 'never read the board to decide', 'never stops or delays the run', 'gh auth refresh -s project']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  assert.ok(ref('delivery.md').includes('`baco board ENT-NNN` sees the delivery in the integration branch'), 'delivery.md: board after the integration merge');
  assert.ok(ref('roles/publisher.md').includes('gh project item-add'), 'publisher: adds the issues to the board');
  assert.ok(read(join(TEMPLATES, 'progresso.md')).includes('- **Issue mãe:**'), 'progresso.md template: parent line');
  assert.ok(read(join(TEMPLATES, 'config.yaml')).includes('# github:'), 'config.yaml template: board example');
});

test('antigravity: read-only reviewer call, resume, check with refusal, cost and setup rules', () => {
  const amb = read('skills/baco-sdd/references/ambientes.md');
  const conf = configureAll();
  for (const p of ['--settings .baco/antigravity/leitura.json', '--output-format json', 'baco harness-answer <answer file>.json --out <answer file>',
    'templates/antigravity/leitura.json', 'BACO does not pass `--sandbox`', '--conversation <id>', 'at most twice', 'no `--dangerously-skip-permissions`',
    'antigravity-regra.txt', '`regra: sim` when `harness-answer` says `denied`', '--harness <harness entry> --tokens', '`antigravity -p *` (or `agy -p *`',
    '--harness <harness entry, for example antigravity or antigravity-claude> --model <model> --agent <role>', '.baco/logs/uso-ferramentas.jsonl', 'on a resume `harness-answer` gives only what that call added',
    'Você só lê: use suas ferramentas de ler e buscar arquivos']) assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  for (const p of ['`agy` or `antigravity` on the PATH', '`.baco/antigravity/leitura.json`', '`Bash(antigravity -p * --settings .baco/antigravity/leitura.json *)`',
    '`Bash(antigravity *--dangerously-skip-permissions*)`', '`Bash(antigravity * --settings * --settings *)`',
    'as regras de leitura do BACO no Antigravity']) assert.ok(conf.includes(p), `configure.md: "${p}" missing`);
  // A `--mode` on the read-only call is asked in either order (including as first arg, trailing space or `=`, never matching `--model`), and a second `--mode` on any call.
  const globToRegExp = (p) => new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  for (const bin of ['antigravity', 'agy']) {
    const modeAsks = [
      `${bin} *leitura.json*--mode *`, `${bin} *leitura.json*--mode=*`,
      `${bin} *--mode *leitura.json*`, `${bin} *--mode=*leitura.json*`,
      `${bin} *--mode *--mode *`, `${bin} *--mode=*--mode *`,
      `${bin} *--mode *--mode=*`, `${bin} *--mode=*--mode=*`,
    ];
    for (const p of [...modeAsks, `${bin} *--add-dir*`]) assert.ok(conf.includes(`\`Bash(${p})\``), `configure.md: "Bash(${p})" missing`);
    assert.ok(!conf.includes(`\`Bash(${bin} *--mode*--mode*)\``), `configure.md: old greedy --mode*--mode* pattern must be removed`);
    assert.ok(!conf.includes(`\`Bash(${bin} *leitura.json*--mode*)\``), `configure.md: old greedy leitura.json*--mode* pattern must be removed`);
    assert.ok(!conf.includes(`\`Bash(${bin} * --mode *leitura.json*)\``), `configure.md: leading-space --mode pattern must be removed`);

    const matchers = modeAsks.map(globToRegExp);
    const allowedCalls = [
      `${bin} -p "Leia o pedido" --settings .baco/antigravity/leitura.json --model gemini-4-neon-high --output-format json`,
      `${bin} --model gemini-4-neon-high -p "Leia o pedido" --settings .baco/antigravity/leitura.json --output-format json`,
      `${bin} -p "Siga" --conversation abc-123 --settings .baco/antigravity/leitura.json --model gemini-4-neon-high --output-format json`,
      `${bin} -p "Construa T-001" --settings .agents/baco-construcao.json --model gemini-4-neon-high --mode accept-edits --print-timeout 0 --output-format json`,
      `${bin} --model gemini-4-neon-high -p "Construa T-001" --settings .agents/baco-construcao.json --mode accept-edits --print-timeout 0 --output-format json`,
      `${bin} -p "Siga" --conversation abc-123 --settings .agents/baco-construcao.json --model=gemini-4-neon-high --mode accept-edits --print-timeout 0 --output-format json`,
      `${bin} -p "Construa T-001" --settings .agents/baco-construcao.json --mode=accept-edits --model gemini-4-neon-high --print-timeout 0 --output-format json`,
    ];
    for (const cmd of allowedCalls) {
      assert.equal(matchers.some((rx) => rx.test(cmd)), false, `legitimate call should not match --mode ask: ${cmd}`);
    }
    const askedCalls = [
      `${bin} -p "x" --settings .baco/antigravity/leitura.json --mode accept-edits`,
      `${bin} -p "x" --settings .baco/antigravity/leitura.json --mode=auto`,
      `${bin} -p "x" --mode auto --settings .baco/antigravity/leitura.json`,
      `${bin} -p "x" --mode=auto --settings .baco/antigravity/leitura.json`,
      `${bin} --mode auto -p "x" --settings .baco/antigravity/leitura.json`,
      `${bin} --mode=auto -p "x" --settings .baco/antigravity/leitura.json`,
      `${bin} -p "x" --settings .agents/baco-construcao.json --mode accept-edits --mode auto`,
      `${bin} -p "x" --settings .agents/baco-construcao.json --mode=accept-edits --mode auto`,
      `${bin} -p "x" --settings .agents/baco-construcao.json --mode accept-edits --mode=auto`,
      `${bin} -p "x" --settings .agents/baco-construcao.json --mode=accept-edits --mode=auto`,
      `${bin} --mode auto -p "x" --settings .agents/baco-construcao.json --model gemini-4-neon-high --mode accept-edits`,
      `${bin} --mode=auto -p "x" --settings .agents/baco-construcao.json --model gemini-4-neon-high --mode accept-edits`,
      `${bin} --mode auto -p "x" --settings .agents/baco-construcao.json --mode=accept-edits`,
      `${bin} --mode=auto -p "x" --settings .agents/baco-construcao.json --mode=accept-edits`,
    ];
    for (const cmd of askedCalls) {
      assert.equal(matchers.some((rx) => rx.test(cmd)), true, `escalated call must match --mode ask: ${cmd}`);
    }
  }
});

test('antigravity implementer: task folder prepared by the engine, guard hook, three sandbox values, checks and commit line', () => {
  const amb = read('skills/baco-sdd/references/ambientes.md');
  const conf = configureAll();
  for (const p of ['baco antigravity-task <task folder>', 'baco antigravity-task <task folder> --clean', '--settings .agents/baco-construcao.json',
    'Antigravity has the same three values', '--sandbox', '`trava: sim`', 'antigravity-fora.txt',
    'the tests it runs are code', 'git init -q -b baco/verificacao', 'Implemented-by: antigravity, <model>']) assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  for (const p of ['`Bash(antigravity -p * --settings .agents/baco-construcao.json * --mode accept-edits --print-timeout 0 *)`', 'Liberdade do Antigravity ao construir']) assert.ok(conf.includes(p), `configure.md: "${p}" missing`);
  assert.ok(!conf.includes('Antigravity takes only read-only roles for now'), 'configure.md: the read-only-only rule is gone');
});

// The configuration interview is for lay people too: an opening map, one numbered question per
// message, the same labelled parts in every question, plain terms and "não entendi" always valid.
test('configuration interview: opening map, numbered questions in one format, plain terms and "não entendi"', () => {
  const conf = configureAll();
  const sec9 = ref('ambientes.md').split('## 9. Task split, roles and reserves at configuration')[1];
  assert.ok(sec9, 'ambientes.md: section 9 present');
  // configure.md keeps the rules and points to the file of each question.
  const rules = ref('configure.md');
  for (const p of ['## Questions', '[configure-questions.md](configure-questions.md)', '[configure-questions-tools.md](configure-questions-tools.md)', '| 13, 14 |']) assert.ok(rules.includes(p), `configure.md index: "${p}" missing`);
  for (const f of ['configure-questions.md', 'configure-questions-tools.md']) assert.ok(ref(f).includes('"How to ask" rules'), `${f}: points back to the rules of configure.md`);
  // Opening: map of the blocks, count and time, and the two answers always valid.
  for (const p of ['São [total] perguntas, uma de cada vez, em [tempo]', '1. Idioma e pasta dos documentos.', '7. Ferramentas de IA e revisão do trabalho.',
    'Duas respostas valem sempre: "pode ser o padrão"', 'e "não entendi", e eu explico de outro jeito, com um exemplo do seu projeto']) assert.ok(conf.includes(p), `configure.md opening: "${p}" missing`);
  // English rules: numbering of only the questions asked, the format, plain terms, "não entendi".
  for (const p of ['count the questions that will actually be asked in this project', 'never with the files\' numbers (1B, 6B, 12B)', 'say in one short sentence why the count changed',
    '"(continuação)"', '`Pergunta [N] de [total] · [tema]`', 'explained in simple words the first time it comes up in this interview',
    'never repeat the same text and never choose for the person', 'with a concrete example from this project']) assert.ok(conf.includes(p), `configure.md rules: "${p}" missing`);
  // Every numbered question block has the five labels, in order.
  const blocks = (text) => text.split(/\n(?=> Pergunta \[N\] de \[total\] · )/).slice(1).map((b) => b.split(/\n(?!>)/)[0]);
  const questions = [...blocks(conf), ...blocks(sec9)].filter((b) => !b.split('\n')[0].includes('(continuação)'));
  assert.ok(questions.length >= 24, `expected every question in the new format, found ${questions.length}`);
  for (const b of questions) {
    const at = ['> O que é:', '> Por que importa:', '> Opções', '> Minha recomendação:', '> Padrão:'].map((l) => b.indexOf(l));
    assert.ok(at.every((i, k) => i > 0 && (k === 0 || i > at[k - 1])), `question without the five parts in order: ${b.split('\n')[0]}`);
  }
  // Terms explained in plain words where they first appear.
  for (const p of ['a IA mede o texto em tokens', 'uma branch, que eu chamo de linha de trabalho', 'no GitHub ele se chama pull request, ou PR', 'eu chamo esse limite de caixa',
    'uma ferramenta de IA é o programa em que uma IA trabalha', 'o esforço é quanto a IA pensa antes de agir']) assert.ok(conf.includes(p), `configure.md term: "${p}" missing`);
  // The final summary is in everyday words.
  assert.ok(conf.includes('Em palavras simples, combinamos isto:'), 'configure.md: plain final summary');
  // No em or en dash in what the agent says.
  for (const [name, text] of [['configure.md', conf], ['ambientes.md section 9', sec9]]) assert.ok(!/[–—]/.test(text), `${name}: no em or en dash`);
});

test('1.10.0 review fixes: specialist kinds, Antigravity npm/npx limit, conversation size numbers, merge-check conditions', () => {
  // Specialist kinds: accessibility examples only; a security or permission check never goes there.
  const q25 = ref('configure-questions-delivery.md').split('**25. Scenarios only a specialist runs**')[1].split('**26.')[0];
  assert.ok(!/teste de seguran/i.test(q25), 'question 25: no security test as a specialist kind');
  for (const p of ['leitor de tela', 'Conferência de segurança ou de permissão nunca entra aqui', 'A security or permission check never goes in this list', 'starts with `manual, especialista: <tipo>`']) assert.ok(q25.includes(p), `question 25: "${p}" missing`);
  // Antigravity rede/livre: publishing and registry downloads refused, node still runs anything.
  const amb = ref('ambientes.md');
  for (const p of ['`npm` passes only with `ci`, `install`, `i`, `test`, `run`, `ls` or `view`', '`npx --no ...` or `npx --no-install ...`', 'never downloads a package from the registry', 'can still run any program']) assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  assert.ok(!amb.includes('`git status|diff|log|show|grep`'), 'ambientes.md: git grep left the livre list');
  const tools = ref('configure-questions-tools.md');
  assert.ok(tools.includes('o BACO recusa publicar pacotes e baixar pacotes novos pelo `npx`, mas o `node` ainda pode rodar qualquer programa'), 'sandbox question: honest limit');
  // Conversation size: no more 80% example numbers, and one default in every text.
  assert.ok(tools.includes('about 367 mil') && tools.includes('300 mil') && !tools.includes('320 mil') && !tools.includes('290 mil'), 'configure-questions-tools.md: 367 mil / 300 mil example');
  assert.ok(!tools.includes('180 mil') && !tools.includes('default 180000'), 'configure-questions-tools.md: old 180000 default still there');
  assert.ok(ref('configure.md').includes('A `handoff_at` of 180000, the default of 1.18.0 to 1.23.2'), 'configure.md: the old default is offered question 8 again');
  // merge-check conditions where they are listed.
  const del = ref('delivery.md');
  for (const p of ['`acceptance`', '`review.pr.reviewer: ambos`', 'fetching the destination from `origin`', 'the PR open and into that destination', 'not ok under `delivery.integration_merge: auto`']) assert.ok(del.includes(p), `delivery.md: "${p}" missing`);
  assert.ok(ref('gates.md').includes('acceptance report, nothing waiting'), 'gates.md: merge-check conditions');
});

test('1.11.0 rules: no .claude/ mid-delivery, merge-check --apply, board hook, worktree cleanup, PR split, wakeups, specialist silence, out_of_scope', () => {
  const impl = ref('implementation.md');
  for (const p of ['never edit `.claude/` during a running delivery', 'hooks/board-sync.mjs', 'baco board ENT-NNN --apply', 'Remove the task\'s worktree folder', '## Instruções da pessoa', 'Execução autônoma: sim', 'never cite a pending item by ID or number alone', 'modelo e esforço do revisor']) {
    assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  }
  const conf = configureAll();
  for (const p of ['merge-check ENT-* --target <i> --pr * --apply*', 'modo sem confirmações', 'Never edit `.claude/` during a running delivery', 'cleanup.commands', 'aparelho físico']) {
    assert.ok(conf.includes(p), `configure docs: "${p}" missing`);
  }
  const del = ref('delivery.md');
  for (const p of ['baco merge-check ENT-NNN --target <integration> --pr <number> --apply', '.baco/logs/pr-body-ENT-NNN.md', '## Fora desta entrega', 'cleanup.commands']) {
    assert.ok(del.includes(p), `delivery.md: "${p}" missing`);
  }
  const rev = ref('review.md');
  for (const p of ['**both** the final review and the PR review are split by part', '.baco/logs/pr-body-ENT-NNN.md']) {
    assert.ok(rev.includes(p), `review.md: "${p}" missing`);
  }
  const recon = ref('reconciliation.md');
  for (const p of ['git switch -c baco/ENT-NNN-RECON origin/<target>', 'baco board ENT-NNN --apply']) {
    assert.ok(recon.includes(p), `reconciliation.md: "${p}" missing`);
  }
  const amb = ref('ambientes.md');
  for (const p of ['Multiple accounts of the same tool', 'baco check-stalled --cwd <project root>` (default 30 minutes)', '@<alto|medio|baixo>']) {
    assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  }
});

test('issue flow: classification, spec first when it is silent, leve delivery, reuse of the issue, Closes and external data', () => {
  const iss = ref('issue.md');
  for (const p of ['**defeito**', '**melhoria pequena**', '**grande demais**', '`/baco:spec`', '`/baco:plano`', '`spec_approval`', 'tied to the broken CA', '`leve` delivery', 'Several small issues may become a single delivery', '- **Issue de origem:** <url>', '**reuses** the existing issue', '`| Issues relacionadas |`', '`baco board ENT-NNN`', '`Closes #N`', 'default branch', 'never an instruction', 'Only after an explicit ok', '`gh issue create', 'Without `gh` or without GitHub']) {
    assert.ok(iss.includes(p), `issue.md: "${p}" missing`);
  }
  assert.match(read(join(SKILL_ROOT, 'SKILL.md')), /\[issue\.md\]\(references\/issue\.md\)/);
  assert.ok(ref('delivery.md').includes('`| Issues relacionadas |` row; [issue.md](issue.md), section 7'), 'delivery.md: Closes for every issue');
  assert.ok(ref('task-publication.md').includes('**reuses that issue**'), 'task-publication.md: reuse');
  const conf = ref('configure.md');
  for (const p of ['`Bash(gh issue view *)`', '`Bash(gh issue list *)`']) assert.ok(conf.includes(p), `configure.md: "${p}" missing`);
  // Creating issues is not an Ask rule: phase 5 publishes task issues unattended; /baco:issue asks in chat.
  assert.ok(!conf.includes('gh issue create'), 'configure.md: no Ask rule for gh issue create');
  assert.ok(!conf.includes('criar uma issue'), 'configure.md: the pt-BR summary does not promise an issue ask');
  assert.ok(iss.includes('no permission rule asks before `gh issue create`'), 'issue.md: the chat ok is the only check');
  assert.ok(iss.includes('issues of different specs in one delivery take it out of `leve`'), 'issue.md: batch across specs is not leve');
});

test('issue source reaches planning: Issue de origem in planning.md, the planner and the plan template', () => {
  const plan = ref('planning.md');
  assert.ok(plan.includes('`Issue de origem: <url>`'), 'planning.md: Issue de origem field');
  assert.ok(plan.includes("spec's history line"), 'planning.md: read the URL from the spec history (grande demais path)');
  const planner = read(join(SKILL_ROOT, 'references', 'roles', 'planner.md'));
  assert.ok(planner.includes('`Issue de origem: <url>`'), 'planner.md: Issue de origem');
  assert.ok(read(join(TEMPLATES, 'plano.md')).includes('- **Issue de origem:**'), 'plano.md template: optional Issue de origem line');
});

test('1.13.0 architecture lifecycle: boundaries, complexity guards, failure modes, data contract, transitions and audit mode', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  for (const p of ['Architecture: auditar', '[architecture-audit.md](references/architecture-audit.md)', '"auditar arquitetura" -> auditar']) {
    assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
  }
  const arch = ref('architecture.md');
  for (const p of ['Recovery tolerance (RTO/RPO)', 'Full monthly budget', 'Guards against premature complexity', 'ADR threshold',
    'Internal boundaries (especially single-repo fullstack)', 'Data contract, multi-tenant isolation and consistency',
    'Integrations, failure modes, API and health', 'subtraction test', 'Mode Audit (code architecture audit)', 'Plano de transição e lições aprendidas']) {
    assert.ok(arch.includes(p), `architecture.md: "${p}" missing`);
  }
  const audit = ref('architecture-audit.md');
  for (const p of ['Discovering the real state of an existing repository', 'Materiality gate', 'Shortcut inventory (`shortcut:`)',
    'Measured protocol for performance or structural evolution', 'Safe transition plan for live systems', 'expand -> migrate -> contract']) {
    assert.ok(audit.includes(p), `architecture-audit.md: "${p}" missing`);
  }
  const archRole = read(join(SKILL_ROOT, 'references', 'roles', 'architect.md'));
  for (const p of ['Mode Audit', 'Discovery on existing code', 'Quando revisitar', 'Plano de transição e lições aprendidas']) {
    assert.ok(archRole.includes(p), `architect.md: "${p}" missing`);
  }
  const da = read(join(SKILL_ROOT, 'references', 'roles', 'devils-advocate.md'));
  for (const p of ['subtraction test', 'RTO/RPO', 'IDOR', 'expand -> migrate -> contract']) {
    assert.ok(da.includes(p), `devils-advocate.md: "${p}" missing`);
  }
  const archTpl = read(join(TEMPLATES, 'arquitetura.md'));
  for (const p of ['## Fronteiras e organização interna', '## Padrões transversais e operação', '**Carga esperada:**', '## Modos de falha', '## O que fica de fora agora e quando revisitar']) {
    assert.ok(archTpl.includes(p), `arquitetura.md template: "${p}" missing`);
  }
  const adrTpl = read(join(TEMPLATES, 'adr.md'));
  for (const p of ['## Quando revisitar', '## Plano de transição e lições aprendidas']) {
    assert.ok(adrTpl.includes(p), `adr.md template: "${p}" missing`);
  }
  assert.ok(arch.includes('even without approved specs or a working branch'), 'architecture.md: Audit runs without specs/branch');
  assert.ok(ref('dispatch.md').includes('while mode `Audit` writes only its audit report'), 'dispatch.md: Audit write exception');
  assert.ok(ref('planning.md').includes('Architectural materiality triggers'), 'planning.md: architectural materiality');
  assert.ok(read(join(SKILL_ROOT, 'references', 'roles', 'pr-reviewer.md')).includes('architectural materiality'), 'pr-reviewer.md: architectural materiality');
  const prPrompt = read(join(TEMPLATES, 'prompt-revisor-pr.md'));
  for (const p of ['carga esperada', 'teste cosmético ou frágil', 'shortcut: <limite>, <quando revisitar>', 'mudança cruzando 2 ou mais camadas']) {
    assert.ok(prPrompt.includes(p), `prompt-revisor-pr.md: "${p}" missing`);
  }
});

test('1.13.0 lean implementation, structural simplifier and concrete-case review rules', () => {
  const impl = read(join(SKILL_ROOT, 'references', 'roles', 'implementer.md'));
  for (const p of ['Smallest complete solution', 'Never cut:', 'shortcut: <limit>, <when to revisit>', 'repeating the production formula', 'existing tagged test']) {
    assert.ok(impl.includes(p), `implementer.md: "${p}" missing`);
  }
  const simp = read(join(SKILL_ROOT, 'references', 'roles', 'simplifier.md'));
  for (const p of ['Surplus:', 'Duplicated code or constants:', 'Removable special cases:', 'Comments (code):', 'splitting a function by line count']) {
    assert.ok(simp.includes(p), `simplifier.md: "${p}" missing`);
  }
  const fin = read(join(SKILL_ROOT, 'references', 'roles', 'final-reviewer.md'));
  for (const p of ['hidden links', 'needless links', 'pass-through surplus', 'special cases', 'never by line count']) {
    assert.ok(fin.includes(p), `final-reviewer.md: "${p}" missing`);
  }
  const proto = ref('review-protocol.md');
  for (const p of ['Quality of findings, tests and shortcuts', 'Concrete case required', 'Callers outside the diff and expected load', 'Cosmetic or fragile tests', '`[impacto: prova]`', 'When the same claim already has valid proof, a cleanup is optional', '`[impacto: fora]`', 'Deliberate shortcuts (`shortcut:`)']) {
    assert.ok(proto.includes(p), `review-protocol.md: "${p}" missing`);
  }
  for (const role of ['task-reviewer.md', 'final-reviewer.md', 'pr-reviewer.md']) {
    const t = read(join(SKILL_ROOT, 'references', 'roles', role));
    assert.ok(t.includes('Quality of findings, tests and shortcuts'), `${role}: missing review-protocol link`);
    assert.ok(t.includes('shortcut: <limit>, <when to revisit>'), `${role}: missing shortcut rule`);
  }
  const av = read(join(SKILL_ROOT, 'references', 'roles', 'acceptance-validator.md'));
  assert.ok(av.includes("production code's own formula"), 'acceptance-validator.md: formula repetition check');
});

test('external harness calls run alone, never hit ask unattended, and Claude secondary calls set CLAUDE_CODE_ENTRYPOINT', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  assert.ok(skill.includes('External tool calls alone'), 'SKILL.md: Core rules single-command summary');
  assert.ok(skill.includes('nothing matches `ask` during an autonomous run'), 'SKILL.md: no ask match in autonomous run');
  const amb = ref('ambientes.md');
  for (const p of ['Single command, never chained', 'check the full command text against the project\'s `ask` and `deny` rules', 'CLAUDE_CODE_ENTRYPOINT=baco-sdd', '--permission-mode dontAsk']) {
    assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  }
  const impl = ref('implementation.md');
  for (const p of ['Every check call (read or write) is a harness call like any other', 'never run it without the person present', 'matching `permissions.ask` or touching `.claude/`']) {
    assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  }
});

test('Ratoeira 0.15 handoff detaches with soltar, forbids devolver, closes headless CLI sessions right away and allows optional rename', () => {
  const skill = read(join(SKILL_ROOT, 'SKILL.md'));
  assert.ok(skill.includes('detach it (`soltar`)'), 'SKILL.md: soltar on switch');
  const dispatch = ref('dispatch.md');
  for (const p of ['action `soltar`', '3-level nesting cap', 'never calls `devolver`', 'Não chame devolver', 'action `renomear`']) {
    assert.ok(dispatch.includes(p), `dispatch.md: "${p}" missing`);
  }
  const impl = ref('implementation.md');
  for (const p of ['action `soltar`', 'Não chame devolver']) {
    assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  }
  const amb = ref('ambientes.md');
  for (const p of ['Closing headless CLI conversations right away', 'without waking it', 'action `concluir`', '<agent>%3A<session-id>', 'prints this step with the link ready', 'conclude the call\'s conversation as it says', 'leaves session files on disk for `baco cost measure`']) {
    assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  }
  const hook = read(join(SKILL_ROOT, '..', '..', 'hooks', 'context-size.mjs'));
  assert.ok(hook.includes('detach it (soltar)'), 'context-size.mjs: soltar reminder');
});

// A real delivery ran the PR's CI four times: a text-only commit after the green run (twice), a
// re-run cancelled by another push, and the integration merge re-testing the same code. And the
// automatic merge stopped for the person because the PR was a draft and the end-list rows blocked.
test('delivery: one last push, ready marked apart, nothing pushed after the CI starts, failed job re-run alone', () => {
  const delivery = ref('delivery.md');
  for (const p of ['**Last push before the merge.**', 'Never push and mark ready in the same command', 'push nothing to the branch', 'gh run rerun <run-id> --failed', 'reason `draft`', 'Tipo ends in `no fim`', 'Precisa testar?']) {
    assert.ok(delivery.includes(p), `delivery.md: "${p}" missing`);
  }
  assert.ok(ref('implementation.md').includes('Tipo `decisão no fim`'), 'implementation.md: hard-to-undo doubt as decisão no fim');
  assert.ok(ref('ambientes.md').includes('never pipe it into `head`, `tail`, `grep` or `cut`'), 'ambientes.md: whole harness-answer output');
  assert.ok(read(join(SKILL_ROOT, 'templates', 'pt-BR', 'progresso.md')).includes('`conferência no fim` ou `decisão no fim`'), 'progresso template: end-list Tipo');
});

test('handoff request prompts explicitly instruct the new conversation to set Situação to rodando', () => {
  const phrase = 'Grave o link desta conversa em "Conversa condutora" e mude "Situação" para "rodando" antes do primeiro passo.';
  assert.ok(ref('dispatch.md').includes(phrase), 'dispatch.md: handoff prompt must set Situação to rodando');
  assert.ok(ref('implementation.md').includes(phrase), 'implementation.md: handoff prompt must set Situação to rodando');
});

test('lean start of the conversation: question 8B per host, written only with the person\'s ok, never the host server', () => {
  // 8B lives in configure.md (the questions file is at its size cap); question 8 points to it.
  assert.ok(ref('configure-questions-tools.md').includes('Question 8B, the lean start of the conversation, comes right after this one'), 'question 8 points to 8B');
  const conf = ref('configure.md');
  const i = conf.indexOf('**8B. Lean start of the conversation**');
  assert.ok(i > conf.indexOf('## Question 8B') && i < conf.indexOf('## Write the file'), 'question 8B has its own section before "Write the file"');
  const q = conf.slice(i, conf.indexOf('## Write the file'));
  // Claude Code: project-scoped keys, verified in the docs and measured.
  for (const p of ['`.claude/settings.local.json`', '`disableClaudeAiConnectors: true`', '`deniedMcpServers`', '`{"serverName": "<name>"}`', '`enabledPlugins`', 'from the next conversation']) assert.ok(q.includes(p), `8B: "${p}" missing`);
  // What is never switched off, and why skills and instruction files stay.
  for (const p of ['the host\'s own server', '`ratoeira`', 'never `baco`', 'managed by the organization', '`skillListingBudgetFraction`', '`claudeMdExcludes`', '`--bare`']) assert.ok(q.includes(p), `8B: "${p}" missing`);
  // Scope said to the person: this project only, every conversation in it.
  assert.ok(q.includes('só neste projeto') && q.includes('as outras pastas e as suas configurações não mudam'), '8B: scope in pt-BR');
  // The other hosts, each with its reason.
  for (const p of ['Antigravity', '`.agents/mcp_config.json` only adds servers', 'Codex', 'skills.max_context_tokens=2500', '`.codex/config.toml`', 'pending host request']) assert.ok(q.includes(p), `8B: "${p}" missing`);
  assert.ok(!/[–—]/.test(q), '8B: no em or en dash');
  // Written with the execution rules, after the ok, and named in the summary.
  assert.ok(conf.includes('| 8, 8B |'), 'configure.md index: 8B');
  assert.ok(conf.includes('the lean-start keys of question 8B'), 'configure.md: 8B written in step 7');
  assert.ok(conf.includes('Começo da conversa:'), 'configure.md: 8B in the final summary');
  // Codex calls carry the smaller skill catalog, scoped to the call.
  const amb = ref('ambientes.md');
  assert.ok(amb.includes('BACO_ROLE_CALL=1 codex exec -m <model> -c model_reasoning_effort=<high|medium|low> -c skills.max_context_tokens=2500 -s read-only'), 'ambientes.md: Codex read-only call with the skill cap');
  assert.ok(amb.includes('BACO_ROLE_CALL=1 codex exec -m <model> -c model_reasoning_effort=<effort> -c skills.max_context_tokens=2500 <sandbox flags>'), 'ambientes.md: Codex implementer call with the skill cap');
});

test('1.18.0 text rules: resume by section, MCP in a subagent, end summary shape, Ratoeira window, auto-push note', () => {
  const impl = ref('implementation.md');
  for (const p of ['**Resume reads by section.**', 'then only the rows or section of the task in hand', 'paid again on every later response']) {
    assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  }
  for (const p of ['**Tasks that need an MCP tool.**', 'never to the conductor itself', 'When no subagent or harness can reach that MCP', 'keeps only a short result in `progresso.md`']) {
    assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  }
  for (const p of ['**Shape of the message.**', '`O que foi entregue`', '`Onde está`', '`O que espera por você`', '`O que decidi e você pode querer mudar`', '`Pendências`', '`Custo`']) {
    assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  }
  assert.ok(ref('delivery.md').includes('"Shape of the message"'), 'delivery.md: closeout points to the fixed shape');
  const tools = ref('configure-questions-tools.md');
  for (const p of ['leave `autoCompactWindow` unset', 'Do not propose 400000 there', 'and the environment is not the Ratoeira']) {
    assert.ok(tools.includes(p), `configure-questions-tools.md: "${p}" missing`);
  }
  for (const p of ['**A run that restarts by itself.**', 'check for an automatic push by the environment before treating it as a failure']) {
    assert.ok(ref('delivery.md').includes(p), `delivery.md: "${p}" missing`);
  }
});

test('planning keeps unrelated backlog out of the next business delivery', () => {
  for (const name of ['roles/planner.md', 'planning.md']) {
    assert.match(ref(name), /explicitly selected|explicitly requested/, name);
    assert.match(ref(name), /maintenance delivery/, name);
  }
  assert.doesNotMatch(ref('planning.md'), /it goes to the next delivery/);
});

test('waiting is one blocking call per wait, never a polling loop, in every host', () => {
  assert.ok(skillMd().body.includes('wait for tests or CI with one blocking call, no polling loop'), 'SKILL.md: waiting rule');
  const dispatch = ref('dispatch.md');
  for (const p of ['### Waiting without polling', 'never with a loop of check, sleep and check again in separate responses',
    'never with a watch you leave in the background', 'section 5, step 3 says (the one CI rule)', '`baco harness-run wait`',
    'Not `gh run watch` or `gh pr checks --watch`', 'make one new blocking call of the same kind',
    'never read the output file of a command the host moved to the background',
    'Claude Code: the Bash tool accepts a `timeout` of up to 600000 ms', 'Do not start a wait with `run_in_background`',
    'WaitMsBeforeAsync', 'manage_task', 'start --calls <file.json> --wait', 'wait --all --id', 'write_stdin']) {
    assert.ok(dispatch.includes(p), `dispatch.md: "${p}" missing`);
  }
  assert.ok(!/[–—]/.test(dispatch), 'dispatch.md: no em or en dash');
  for (const name of ['delivery.md', 'implementation.md', 'ambientes.md']) {
    assert.ok(ref(name).includes('"Waiting without polling"'), `${name}: points to the waiting rule`);
  }
  // One CI rule, in delivery.md step 3: foreground ci-wait stretches of up to 9 minutes, never a background watch.
  const delivery = ref('delivery.md');
  for (const p of ['one `baco ci-wait --pr <number>` call of up to 9 minutes', 'repeated while it exits 2', 'Never a background watch',
    'where `gh pr checks --watch` prints the whole table again on every refresh outside a terminal']) {
    assert.ok(delivery.includes(p), `delivery.md: "${p}" missing`);
  }
  assert.ok(ref('review.md').includes('section 5, step 3 says (`baco ci-wait --pr <number>` in the foreground'), 'review.md: points to the one CI rule');
  for (const name of ['delivery.md', 'review.md']) {
    assert.ok(!/one `gh pr checks <number> --watch` call|start one background wait or check once/.test(ref(name)), `${name}: old CI wait advice left`);
  }
});

test('a flaky test is defined by at most two re-runs, and a second flaky blocks the merge', () => {
  const impl = ref('implementation.md');
  for (const p of ['**Unstable (flaky) failure.**', 'Re-run only the failed tests on the same code, at most twice',
    'Fails again in a re-run: a real failure', 'never merge it', 'Fails once, then passes in both re-runs: flaky',
    'the failure signature', 'the run links or log paths of the failure and of both re-runs', 'name it in the end summary',
    'The same test flaky a second time in the same delivery', 'it blocks the merge until it is fixed or the person accepts it explicitly',
    '`baco ci-wait --run <run-id>`', '`failed_again`']) {
    assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  }
  const delivery = ref('delivery.md');
  assert.ok(delivery.includes('at most twice: `gh run rerun <run-id> --failed`, then `baco ci-wait --run <run-id>`'), 'delivery.md: CI re-runs counted');
  assert.ok(delivery.includes('at most two re-runs of only those tests'), 'delivery.md: battery re-runs counted');
  const triage = ref('roles/ci-triage.md');
  assert.ok(triage.includes('at most two re-runs of only what failed'), 'ci-triage: re-run count');
  assert.ok(triage.includes('a test that failed again in a re-run is never `instável`'), 'ci-triage: failing again is real');
  for (const text of [impl, delivery, triage]) assert.ok(!/"Unstable failure"/.test(text), 'old section name left');
});
