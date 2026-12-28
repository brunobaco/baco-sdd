import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { join, dirname, relative, basename } from 'node:path';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { COMMANDS, commandFile } from '../skills/baco-sdd/scripts/baco.mjs';
import { readCatalog, IMPLEMENTED_COL, VALIDATED_COL } from '../skills/baco-sdd/scripts/core/lib/catalog.mjs';
import { readSpec, validateSpec } from '../skills/baco-sdd/scripts/core/lib/spec.mjs';
import { readQa, appendEvidence } from '../skills/baco-sdd/scripts/core/lib/qa.mjs';
import { readPlanHeader } from '../skills/baco-sdd/scripts/core/lib/delivery.mjs';
import { validatePlanYaml, extractPlanYaml } from '../skills/baco-sdd/scripts/core/lib/plan-yaml.mjs';
import { parseYamlSubset, resolveConfig, DEFAULTS, reviewMode } from '../skills/baco-sdd/scripts/core/lib/config.mjs';
import { fold } from '../skills/baco-sdd/scripts/core/lib/markdown.mjs';
import { SKILL_ROOT, SOURCE_NAME_RE, listFiles, frontmatter, mdLinks, bacoMentions, read } from './helpers/content.mjs';

const SKILLS_DIR = dirname(SKILL_ROOT);
const rel = (p) => relative(SKILL_ROOT, p);
const inScripts = (p) => rel(p).split('/')[0] === 'scripts';
const mdFiles = () => listFiles(SKILL_ROOT, '.md');
const lineCount = (s) => s.replace(/\n$/, '').split('\n').length;
const BINARY = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf)$/i;
const TEMPLATES = join(SKILL_ROOT, 'templates', 'pt-BR');
const ref = (name) => read(join(SKILL_ROOT, 'references', name));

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

test('size caps: SKILL.md <= 14 KB & <= 200 lines, roles <= 120 lines, other refs <= 300 lines', () => {
  const skill = join(SKILL_ROOT, 'SKILL.md');
  const bytes = Buffer.byteLength(read(skill));
  assert.ok(bytes <= 14_000, `SKILL.md is ${bytes} bytes (> 14000)`);
  const { data, body } = frontmatter(read(skill));
  assert.ok(lineCount(body) <= 200, `SKILL.md body ${lineCount(body)} lines > 200`);
  assert.ok((data.description ?? '').length <= 1024, 'description > 1024 chars');
  for (const f of listFiles(join(SKILL_ROOT, 'references'), '.md')) {
    const n = lineCount(read(f));
    const isRole = rel(f).startsWith('references/roles/');
    const cap = isRole ? 120 : 300;
    assert.ok(n <= cap, `${rel(f)}: ${n} lines > ${cap}`);
  }
});

test('role file headers and exact 6 v2 roles present', () => {
  const expected = ['architect', 'implementer', 'planner', 'reconciler', 'reviewer', 'spec-reviewer'];
  const files = listFiles(join(SKILL_ROOT, 'references', 'roles'), '.md');
  assert.deepEqual(files.map((f) => basename(f, '.md')).sort(), expected);
  for (const f of files) {
    const lines = read(f).split('\n');
    const head = lines.slice(0, 8);
    assert.ok(lines[0].startsWith('# Role: '), `${rel(f)}: first line must start with "# Role: "`);
    for (const re of [/^- Phase: /, /^- Level: (leve|medio|forte|per-task)$/, /^- Effort: (baixo|medio|alto|per-task)$/, /^- Tools: /]) {
      assert.ok(head.some((l) => re.test(l)), `${rel(f)}: missing header ${re}`);
    }
  }
});

test('catalog template parses and carries required state lists', () => {
  const md = read(join(TEMPLATES, 'catalogo-de-specs.md'));
  const { headers, rows } = readCatalog(md);
  assert.ok(headers.includes(IMPLEMENTED_COL));
  assert.ok(headers.includes(VALIDATED_COL));
  assert.equal(rows.length, 1);
  for (const v of ['Rascunho', 'Em descoberta', 'Em revisão', 'Aprovada', 'Substituída', 'não verificada', 'não iniciada', 'em implementação', 'implementada', 'pendente', 'parcialmente validada', 'validada', 'não conforme']) {
    assert.ok(md.includes(`- \`${v}\``), `state "${v}" missing`);
  }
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

test('spec and QA templates validate and parse cleanly', () => {
  for (const f of ['spec.md', 'spec-minima.md']) {
    const path = join(TEMPLATES, f);
    assert.deepEqual(validateSpec(path).filter((x) => x.level === 'error'), []);
    const spec = readSpec(path);
    assert.equal(spec.code, 'XYZ');
    assert.equal(spec.version, '0.1');
    const ids = spec.definitions.map((d) => d.id);
    for (const id of ['RF-XYZ-001', 'CA-XYZ-001']) assert.ok(ids.includes(id));
  }
  const qaSrc = join(TEMPLATES, 'cenarios-qa.md');
  const qa = readQa(qaSrc);
  assert.equal(qa.scenarios.length, 2);
  assert.equal(qa.scenarios[0].automation, 'automatizado');
  assert.equal(qa.scenarios[1].automation, 'manual');
  const appended = appendEvidence(read(qaSrc), { ct: 'CT-XYZ-002', result: 'aprovado', date: '2026-10-28', where: 'staging', delivery: 'ENT-001' });
  const dir = mkdtempSync(join(tmpdir(), 'baco-qa-'));
  try {
    const copy = join(dir, 'qa.md');
    writeFileSync(copy, appended);
    assert.equal(readQa(copy).evidence.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v2 plan template carries valid yaml baco-plan block and parses cleanly', () => {
  const src = join(TEMPLATES, 'plano.md');
  const text = read(src);
  const { found, plan, errors } = extractPlanYaml(text);
  assert.equal(found, true);
  assert.deepEqual(errors, []);
  const check = validatePlanYaml(plan);
  assert.equal(check.ok, true, check.errors.join('; '));
  const header = readPlanHeader(text);
  assert.equal(header.schemaVersion, 2);
  assert.equal(header.track, 'padrao');
  assert.equal(header.specs.length, 1);
  assert.equal(header.specs[0].path, 'docs/specs/spec-exemplo.md');
});

test('v2 config template parses with zero warnings and schema_version 2', () => {
  const src = join(TEMPLATES, 'config.yaml');
  const resolved = resolveConfig(parseYamlSubset(read(src)));
  assert.deepEqual(resolved.warnings, []);
  assert.equal(resolved.schema_version, 2);
  assert.equal(reviewMode(resolved), 'enxuto');
  assert.deepEqual(resolved.tracker, ['files']);
  assert.deepEqual(resolved.tests.patterns, DEFAULTS.tests.patterns);
});

test('ci template mentions junit and upload-artifact', () => {
  const yml = read(join(TEMPLATES, 'ci-github-actions.yml'));
  assert.ok(yml.includes('.baco/junit') && yml.includes('upload-artifact'));
});

test('SKILL.md frontmatter, stage routing, startup fallback and zero orphan references', () => {
  const src = join(SKILL_ROOT, 'SKILL.md');
  const { data, body } = frontmatter(read(src));
  const plugin = JSON.parse(read(join(SKILL_ROOT, '..', '..', '.claude-plugin', 'plugin.json')));
  assert.equal(data.name, 'baco-sdd');
  assert.equal(data['metadata.version'], plugin.version);
  for (const p of ['.baco/config.yaml', 'defaults', 'baco init', 'without blocking']) {
    assert.ok(body.includes(p), `SKILL.md: "${p}" missing`);
  }
  const links = new Set(mdLinks(body).map((t) => t.split('#')[0]));
  for (const r of [
    'references/protocol.md',
    'references/config-schema.md',
    'references/stages/01-spec.md',
    'references/stages/02-architecture.md',
    'references/stages/03-plan.md',
    'references/stages/04-execute.md',
    'references/stages/05-deliver.md',
    'references/ops/ambientes.md',
    'references/ops/accounts.md',
  ]) assert.ok(links.has(r), `SKILL.md: missing link to ${r}`);

  const sources = [src, ...listFiles(join(SKILL_ROOT, 'references'), '.md')];
  const targets = (s) => mdLinks(read(s)).map((t) => join(dirname(s), t.split('#')[0]));
  for (const f of listFiles(join(SKILL_ROOT, 'references'), '.md')) {
    assert.ok(sources.some((s) => s !== f && targets(s).includes(f)), `orphan reference: ${rel(f)}`);
  }
});

test('every baco flag mentioned in docs exists in command usage', async () => {
  const { pathToFileURL } = await import('node:url');
  const usages = {};
  for (const cmd of COMMANDS) usages[cmd] = (await import(pathToFileURL(commandFile(cmd)).href)).usage;
  for (const f of mdFiles().filter((p) => !inScripts(p))) {
    for (const [, cmd, rest] of read(f).matchAll(/\bbaco ([a-z][a-z-]+)([^`\n]*)/g)) {
      if (!usages[cmd]) continue;
      for (const [flag] of rest.matchAll(/--[a-z][a-z-]*/g)) {
        assert.ok(
          usages[cmd].includes(`${flag} `) || usages[cmd].includes(`${flag}]`) || usages[cmd].includes(`${flag})`) || usages[cmd].includes(`${flag}=`),
          `${rel(f)}: "baco ${cmd}" has no flag ${flag}`,
        );
      }
    }
  }
});

test('v2 protocol documents immutable gates, 1 vs 2 review passes and the 3 provenance guarantees', () => {
  const proto = ref('protocol.md');
  for (const p of ['spec_approval', 'irreversible_action', 'merge_main', 'TAGGED_TEST_EXTENDED', 'TAGGED_TEST_WEAKENED', 'UNTAGGED_ASSERTION_REMOVED', 'inherited_manuals', '## Evidências', '1 unified cold review pass', '2 independent cold passes']) {
    assert.ok(proto.includes(p), `protocol.md: "${p}" missing`);
  }
});

test('v2 architecture and execute references cover devils-advocate cold session and single-call waits', () => {
  const arch = ref('stages/02-architecture.md');
  assert.ok(arch.includes('devils-advocate') && arch.includes('separate cold session'));
  const amb = ref('ops/ambientes.md');
  assert.ok(amb.includes('baco harness-run wait') && amb.includes('--max 540') && amb.includes('Never poll'));
  const del = ref('stages/05-deliver.md');
  assert.ok(del.includes('baco ci-wait') && del.includes('--max 540'));
});

test('Codex separates project rules for the conductor from the external implementer rules', (t) => {
  const conductor = join(SKILL_ROOT, 'templates/codex/conductor.rules');
  const worker = join(SKILL_ROOT, 'templates/codex/baco.rules');
  assert.ok(existsSync(conductor) && existsSync(worker));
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
