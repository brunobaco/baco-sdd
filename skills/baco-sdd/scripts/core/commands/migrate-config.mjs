// baco migrate-config: lossless migration of .baco/config.yaml from v1.x to v2.0.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseYamlSubset, resolveConfig } from '../lib/config.mjs';

export const usage = 'baco migrate-config [--dry-run] [--backup] [--force] [--json] [--cwd <dir>]';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const TOP_ORDER = [
  'schema_version', 'language', 'docs_root', 'tracker', 'branches', 'delivery', 'parallel',
  'gates', 'manual_pending', 'provenance', 'tests', 'tests_quick', 'app', 'test_runs',
  'planning', 'review', 'models', 'harnesses', 'roles', 'qa', 'ci', 'cleanup', 'product',
  'context', 'github', 'extensions',
];

function quoteKey(k) {
  return /^[a-zA-Z0-9_.-]+$/.test(k) ? k : JSON.stringify(k);
}

function quoteScalar(v) {
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  const s = String(v);
  if (s === '') return '""';
  if (/^(true|false|on|off|null|~)$/i.test(s) || /^[-+]?(\d+\.?\d*|\.\d+)$/.test(s) ||
      /[:#[\]{},"'*?&!|>%@`]|^\s|\s$|\n/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

function formatInlineValue(v) {
  if (Array.isArray(v)) {
    return `[${v.filter((x) => x !== undefined && x !== null).map(formatInlineValue).join(', ')}]`;
  }
  if (isPlainObject(v)) {
    const entries = Object.entries(v)
      .filter(([, sv]) => sv !== undefined && sv !== null)
      .map(([sk, sv]) => `${quoteKey(sk)}: ${formatInlineValue(sv)}`);
    return `{${entries.join(', ')}}`;
  }
  return quoteScalar(v);
}

function formatInlineList(arr) {
  return formatInlineValue(arr);
}

// Deterministic YAML serializer guaranteed to round-trip cleanly through `parseYamlSubset`.
export function serializeConfigYaml(obj) {
  const lines = ['# BACO-SDD v2.0 configuration (migrated from v1)'];

  function emitMap(map, indent) {
    const pad = ' '.repeat(indent);
    const keys = indent === 0
      ? [...TOP_ORDER.filter((k) => Object.hasOwn(map, k)), ...Object.keys(map).filter((k) => !TOP_ORDER.includes(k))]
      : Object.keys(map);
    for (const key of keys) {
      const val = map[key];
      if (val === undefined || val === null) continue;
      if (indent === 0 && lines.length > 1 && isPlainObject(val)) lines.push('');
      const k = quoteKey(key);
      if (Array.isArray(val)) {
        if (val.length === 0) {
          lines.push(`${pad}${k}: []`);
        } else if (val.every((x) => !isPlainObject(x) && !Array.isArray(x)) && val.length <= 4 && formatInlineList(val).length <= 72) {
          lines.push(`${pad}${k}: ${formatInlineList(val)}`);
        } else {
          lines.push(`${pad}${k}:`);
          for (const item of val) {
            if (item === undefined || item === null) continue;
            lines.push(`${pad}  - ${formatInlineValue(item)}`);
          }
        }
      } else if (isPlainObject(val)) {
        const subKeys = Object.keys(val).filter((sk) => val[sk] !== undefined && val[sk] !== null);
        if (subKeys.length === 0) {
          lines.push(`${pad}${k}: {}`);
        } else {
          lines.push(`${pad}${k}:`);
          emitMap(val, indent + 2);
        }
      } else {
        lines.push(`${pad}${k}: ${quoteScalar(val)}`);
      }
    }
  }

  emitMap(obj, 0);
  return lines.join('\n') + '\n';
}

// Pure migration transform from parsed v1 config object to v2 config object.
export function migrateConfigObject(raw) {
  const src = structuredClone(raw ?? {});
  const removed = [];
  const migrated = [];
  const next = { schema_version: 2 };

  // Copy all top-level keys first so unknown custom keys are never silently dropped.
  for (const [k, v] of Object.entries(src)) {
    if (k === 'schema_version') continue;
    next[k] = v;
  }

  // 1. Gates: remove retired project_start & task_batch.
  if (isPlainObject(next.gates)) {
    for (const retired of ['project_start', 'task_batch']) {
      if (Object.hasOwn(next.gates, retired)) {
        delete next.gates[retired];
        removed.push(`gates.${retired}`);
      }
    }
  }

  // 2. Review: enxuto is the sole review mode in v2; retire mode, final_rounds_max, round5_importante.
  if (isPlainObject(next.review)) {
    if (Object.hasOwn(next.review, 'round5_importante')) {
      if (!Object.hasOwn(next.review, 'last_round_importante')) {
        next.review.last_round_importante = next.review.round5_importante;
        migrated.push('review.round5_importante -> review.last_round_importante');
      }
      delete next.review.round5_importante;
      removed.push('review.round5_importante');
    }
    for (const retired of ['mode', 'final_rounds_max']) {
      if (Object.hasOwn(next.review, retired)) {
        delete next.review[retired];
        removed.push(`review.${retired}`);
      }
    }
  }

  // 3. Context: drop retired auto_handoff.
  if (isPlainObject(next.context) && Object.hasOwn(next.context, 'auto_handoff')) {
    delete next.context.auto_handoff;
    removed.push('context.auto_handoff');
  }

  // 4. Extensions: migrate github.project -> extensions.board and ensure extensions.cost exists.
  const extensions = isPlainObject(next.extensions) ? { ...next.extensions } : {};
  if (isPlainObject(next.github) && isPlainObject(next.github.project)) {
    const proj = next.github.project;
    extensions.board = {
      enabled: true,
      ...proj,
    };
    delete next.github.project;
    if (Object.keys(next.github).length === 0) delete next.github;
    migrated.push('github.project -> extensions.board');
  } else if (!Object.hasOwn(extensions, 'board')) {
    extensions.board = { enabled: false };
  }
  if (!Object.hasOwn(extensions, 'cost')) {
    extensions.cost = { enabled: true };
  }
  next.extensions = extensions;

  const preservedSections = Object.keys(next).filter((k) => k !== 'schema_version');
  return { config: next, removed, migrated, preservedSections };
}

export async function run(args, ctx) {
  const dryRun = args.flags['dry-run'] === true;
  const backup = args.flags.backup === true;
  const force = args.flags.force === true;
  const configPath = join(ctx.root, '.baco', 'config.yaml');
  if (!existsSync(configPath)) {
    return { code: 65, data: { path: configPath }, messages: [{ key: 'env.file_not_found', params: { path: configPath } }] };
  }

  const rawText = readFileSync(configPath, 'utf8');
  const parsed = parseYamlSubset(rawText);
  if (parsed?.schema_version === 2 && !force) {
    return {
      code: 0,
      data: { path: configPath, alreadyV2: true },
      messages: [{ key: 'migrate.already_v2', params: { path: configPath } }],
    };
  }

  const { config: v2Obj, removed, migrated, preservedSections } = migrateConfigObject(parsed);
  const yaml = serializeConfigYaml(v2Obj);

  // Strict round-trip validation through parseYamlSubset + resolveConfig.
  const reparsed = parseYamlSubset(yaml);
  const resolved = resolveConfig(reparsed);

  if (dryRun) {
    return {
      code: 0,
      data: {
        path: configPath,
        dryRun: true,
        removed,
        migrated,
        preservedSections,
        warnings: resolved.warnings,
        yaml,
      },
      messages: [
        { key: 'migrate.dry_run', params: { removed: removed.length, preserved: preservedSections.length } },
        { key: 'cli.raw', params: { text: yaml.trimEnd() } },
      ],
    };
  }

  let backupPath = null;
  if (backup) {
    backupPath = join(ctx.root, '.baco', 'config.v1.bak.yaml');
    copyFileSync(configPath, backupPath);
  }
  writeFileSync(configPath, yaml);

  return {
    code: 0,
    data: {
      path: configPath,
      backupPath,
      removed,
      migrated,
      preservedSections,
      warnings: resolved.warnings,
    },
    messages: [{ key: 'migrate.done', params: { path: configPath, removed: removed.length, preserved: preservedSections.length } }],
  };
}
