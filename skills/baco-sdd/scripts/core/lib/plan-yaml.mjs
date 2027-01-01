// Structured YAML block parser and validator for v2.0 `plano.md` (` ```yaml baco-plan `).
// Replaces brittle prose table parsers (planagents.mjs / plannedeffort.mjs) in core,
// while preserving clean detection (`found: false`) for legacy v1.x plans.
import { globToRegExp } from './glob.mjs';
import { normalizeInheritedManuals } from './plan-approval.mjs';

// Resolve the same builder for the approval, published task and worker launch.
export function builderCell(task, roles = {}) {
  const choice = task.harness ?? task.implementer ?? roles[task.part] ?? roles.implementer;
  const value = Array.isArray(choice) ? choice[0] : choice;
  if (typeof value === 'string') {
    const m = /^([\w.-]+)\/(.+)@([\wé]+)$/.exec(value.trim());
    return m ? m[1] + ': ' + m[2] + ', ' + m[3] : value.trim();
  }
  if (!value?.harness || !value.model) return null;
  return value.harness + ': ' + value.model + (value.effort ? ', ' + value.effort : '');
}

export const TRACKS = ['direta', 'padrao', 'critica'];
const TRACK_RANK = { direta: 0, padrao: 1, critica: 2 };
const RISKS = ['mecanica', 'padrao', 'arriscada'];
const ENT_RE = /^ENT-\d+$/;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const FENCE_RE = /^```yaml\s+baco-plan\s*$([\s\S]*?)^```\s*$/m;

function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i);
  }
  return s;
}

function splitTop(s, sep) {
  const parts = [];
  let depth = 0, q = null, cur = '';
  for (const c of s) {
    if (q) { if (c === q) q = null; cur += c; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '[' || c === '{') depth++;
    if (c === ']' || c === '}') depth--;
    if (c === sep && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (q || depth !== 0) throw new Error('Unbalanced quote or bracket');
  parts.push(cur);
  return parts;
}

function findKeyColon(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === ':' && (i === s.length - 1 || /\s/.test(s[i + 1]))) return i;
  }
  return -1;
}

function parseKey(raw) {
  const k = raw.trim();
  if ((k[0] === '"' || k[0] === "'") && k.at(-1) === k[0] && k.length >= 2) return k.slice(1, -1);
  return k;
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === '~') return null;
  if ((s[0] === '"' || s[0] === "'") && s.at(-1) === s[0] && s.length >= 2) return s.slice(1, -1);
  if (s[0] === '[' && s.at(-1) === ']') {
    const inner = s.slice(1, -1).trim();
    return inner === '' ? [] : splitTop(inner, ',').map(parseScalar);
  }
  if (s[0] === '{' && s.at(-1) === '}') {
    const inner = s.slice(1, -1).trim();
    const out = {};
    if (inner === '') return out;
    for (const p of splitTop(inner, ',')) {
      const t = p.trim();
      const i = findKeyColon(t);
      if (i < 0) throw new Error(`Invalid inline map entry: ${t}`);
      out[parseKey(t.slice(0, i))] = parseScalar(t.slice(i + 1));
    }
    return out;
  }
  if (s === 'true' || s === 'on') return true;
  if (s === 'false' || s === 'off') return false;
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return Number(s);
  return s;
}

// Minimal YAML parser supporting nested maps, block lists of scalars, block lists of maps,
// and inline lists/maps. Zero external dependencies.
export function parseYamlBlock(text) {
  const lines = [];
  String(text).split(/\r?\n/).forEach((raw, idx) => {
    const indentMatch = /^[ \t]*/.exec(raw)[0];
    if (indentMatch.includes('\t')) throw new Error(`Tab indentation not allowed (line ${idx + 1})`);
    const body = stripComment(raw.slice(indentMatch.length)).trimEnd();
    if (body.trim() === '') return;
    lines.push({ indent: indentMatch.length, text: body, ln: idx + 1 });
  });
  if (!lines.length) return {};

  let pos = 0;

  function parseNode(indent) {
    if (lines[pos].text === '-' || lines[pos].text.startsWith('- ')) return parseList(indent);
    return parseMap(indent);
  }

  function parseList(indent) {
    const out = [];
    while (pos < lines.length && lines[pos].indent === indent) {
      const { text, ln } = lines[pos];
      if (!(text === '-' || text.startsWith('- '))) break;
      const rest = text.slice(1).trim();
      pos++;
      if (rest === '') {
        if (pos < lines.length && lines[pos].indent > indent) out.push(parseNode(lines[pos].indent));
        else out.push(null);
        continue;
      }
      const colon = findKeyColon(rest);
      if (colon > 0 && !rest.startsWith('{') && !rest.startsWith('[') && !rest.startsWith('"') && !rest.startsWith("'")) {
        // Inline first key of a map item inside a list: `- key: val`
        const item = {};
        const key = parseKey(rest.slice(0, colon));
        const val = rest.slice(colon + 1).trim();
        if (val !== '') item[key] = parseScalar(val);
        else if (pos < lines.length && lines[pos].indent > indent) item[key] = parseNode(lines[pos].indent);
        else item[key] = null;
        if (pos < lines.length && lines[pos].indent > indent) {
          const more = parseMap(lines[pos].indent);
          Object.assign(item, more);
        }
        out.push(item);
      } else {
        try { out.push(parseScalar(rest)); } catch (e) { throw new Error(`${e.message} (line ${ln})`); }
      }
    }
    return out;
  }

  function parseMap(indent) {
    const out = {};
    while (pos < lines.length && lines[pos].indent === indent) {
      const { text, ln } = lines[pos];
      if (text === '-' || text.startsWith('- ')) break;
      const colon = findKeyColon(text);
      if (colon < 0) throw new Error(`Expected "key: value" (line ${ln})`);
      const key = parseKey(text.slice(0, colon));
      const rest = text.slice(colon + 1).trim();
      pos++;
      if (rest !== '') {
        try { out[key] = parseScalar(rest); } catch (e) { throw new Error(`${e.message} (line ${ln})`); }
      } else if (pos < lines.length && lines[pos].indent > indent) {
        out[key] = parseNode(lines[pos].indent);
      } else {
        out[key] = null;
      }
    }
    return out;
  }

  return parseNode(lines[0].indent);
}

// Extracts and parses the fenced `yaml baco-plan` block from `plano.md`.
export function extractPlanYaml(md) {
  const m = FENCE_RE.exec(String(md ?? '').replace(/\r\n?/g, '\n'));
  if (!m) return { found: false, plan: null, errors: [] };
  try {
    const plan = parseYamlBlock(m[1]);
    return { found: true, plan, errors: [] };
  } catch (e) {
    return { found: true, plan: null, errors: [e.message] };
  }
}

const DEFAULT_TEST_PATTERNS = ['**/*.test.*', '**/*.spec.*', '**/e2e/**', '**/tests/**', '**/__tests__/**', '.maestro/**'];

// True only when every declared task provably touches test files exclusively (zero product,
// migration or security-config files). Fails closed (returns false) when tasks omit file lists.
function isTestOnlyPlan(tasks, config = null) {
  if (!Array.isArray(tasks) || tasks.length === 0) return false;
  const patterns = Array.isArray(config?.tests?.patterns) && config.tests.patterns.length
    ? config.tests.patterns
    : DEFAULT_TEST_PATTERNS;
  const matchers = patterns.map(globToRegExp);
  const isTestPath = (p) => typeof p === 'string' && p.trim() !== '' && matchers.some((re) => re.test(p.trim()));
  return tasks.every((t) => {
    if (!t || typeof t !== 'object') return false;
    const files = Array.isArray(t.files) ? t.files.filter((f) => typeof f === 'string' && f.trim() !== '') : [];
    const tests = Array.isArray(t.tests) ? t.tests.filter((f) => typeof f === 'string' && f.trim() !== '') : [];
    const part = String(t.part ?? '').trim().toLowerCase();
    if (files.length > 0) return files.every(isTestPath);
    return part === 'teste' || tests.length > 0;
  });
}

// Computes the minimum required track from objective triggers and returns track policy defaults
// (incorporating Experiment 1: 1 unified review pass in direta/padrao, 2 complementary passes in critica).
export function resolveTrackPolicy(plan, config = null) {
  const triggers = [];
  if (plan?.delivery === 'ENT-001') triggers.push('foundation:ENT-001');
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : [];
  if (tasks.some((t) => String(t?.risk ?? '').toLowerCase() === 'arriscada')) triggers.push('risk:arriscada');
  if (Array.isArray(plan?.adrs) && plan.adrs.length > 0) triggers.push('adrs');
  if (plan?.triggers?.touches_focus_always === true && !isTestOnlyPlan(tasks, config)) triggers.push('focus:always');
  if (plan?.triggers?.touches_ai === true) triggers.push('product:uses_ai');
  const fullGlobs = (config?.tests?.full_paths ?? []).map(globToRegExp);
  const allFiles = tasks.flatMap((t) => (Array.isArray(t?.files) ? t.files : []));
  if (fullGlobs.length && allFiles.some((f) => fullGlobs.some((re) => re.test(f)))) triggers.push('tests:full_paths');

  let required = 'direta';
  if (triggers.length > 0) required = 'critica';
  else if (tasks.length > 4 || (Array.isArray(plan?.specs) && plan.specs.length > 1) || plan?.triggers?.changes_spec === true) required = 'padrao';

  const declared = TRACKS.includes(plan?.track) ? plan.track : required;
  const effective = TRACK_RANK[declared] >= TRACK_RANK[required] ? declared : required;
  return {
    declared,
    required,
    effective,
    promoted: effective !== declared,
    triggers,
    reviewPasses: effective === 'critica' ? 2 : 1,
    acceptanceValidator: effective === 'critica' ? 'full' : effective === 'padrao' ? 'delta' : 'off',
    taskReviewer: effective === 'direta' && tasks.length <= 3 ? 'off' : 'on',
    requireFullBatteryOnFullPaths: true,
    requireReconciler: effective === 'critica' ? 'always' : effective === 'padrao' ? 'delta' : 'if_changed',
  };
}

export function validatePlanYaml(plan, config = null) {
  const errors = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return { ok: false, errors: ['Plan YAML must be a map'], policy: null };
  if (plan.schema_version !== 2) errors.push('schema_version must be 2');
  if (typeof plan.delivery !== 'string' || !ENT_RE.test(plan.delivery)) errors.push('delivery must match ENT-NNN');
  if (typeof plan.track !== 'string' || !TRACKS.includes(plan.track)) errors.push(`track must be one of: ${TRACKS.join(', ')}`);
  if (typeof plan.base !== 'string' || !SHA_RE.test(plan.base)) errors.push('base must be a valid git commit SHA');
  if (!Array.isArray(plan.specs) || plan.specs.length === 0) errors.push('specs must be a non-empty list');
  else {
    for (const [i, s] of plan.specs.entries()) {
      if (!s || typeof s.path !== 'string' || !s.path.trim()) errors.push(`specs[${i}].path is required`);
      if (s?.version === undefined || s?.version === null || String(s.version).trim() === '') errors.push(`specs[${i}].version is required`);
    }
  }
  if (!Array.isArray(plan.tasks) || plan.tasks.length === 0) errors.push('tasks must be a non-empty list');
  else {
    const seen = new Set();
    for (const [i, t] of plan.tasks.entries()) {
      if (!t || typeof t.id !== 'string' || !t.id.trim()) errors.push(`tasks[${i}].id is required`);
      else if (seen.has(t.id)) errors.push(`duplicate task id: ${t.id}`);
      else seen.add(t.id);
      if (t?.risk !== undefined && !RISKS.includes(String(t.risk).toLowerCase())) errors.push(`tasks[${i}].risk must be one of: ${RISKS.join(', ')}`);
    }
  }
  if (plan.inherited_manuals !== undefined && plan.inherited_manuals !== null) {
    if (normalizeInheritedManuals(plan.inherited_manuals) === null) errors.push('inherited_manuals contains invalid entries (requires ct, from_delivery, from_commit, sensitive_paths)');
  }
  const policy = resolveTrackPolicy(plan, config);
  if (TRACKS.includes(plan.track) && TRACK_RANK[plan.track] < TRACK_RANK[policy.required] && !plan.track_override_reason) {
    errors.push(`track "${plan.track}" is below required "${policy.required}" (${policy.triggers.join(', ')})`);
  }
  return { ok: errors.length === 0, errors, policy };
}

// Extracts normalized fields compatible with `readPlanHeader` and `approve-plan`.
export function readPlanYamlHeader(md) {
  const { found, plan, errors } = extractPlanYaml(md);
  if (!found || !plan || errors.length) return null;
  const specs = (Array.isArray(plan.specs) ? plan.specs : [])
    .filter((s) => s && typeof s.path === 'string')
    .map((s) => ({ path: s.path.trim(), version: s.version === undefined || s.version === null ? null : String(s.version).trim() }));
  const inheritedManuals = plan.inherited_manuals ? (normalizeInheritedManuals(plan.inherited_manuals) ?? []) : [];
  const guardAllow = plan.guard_allow && typeof plan.guard_allow === 'object'
    ? {
      ids: Array.isArray(plan.guard_allow.ids) ? plan.guard_allow.ids.map(String) : [],
      untagged: Array.isArray(plan.guard_allow.untagged) ? plan.guard_allow.untagged.map(String) : [],
    }
    : null;
  return {
    schemaVersion: plan.schema_version,
    delivery: plan.delivery ?? null,
    track: plan.track ?? null,
    specs,
    baseRef: typeof plan.base === 'string' ? plan.base.trim() : null,
    inheritedManuals,
    guardAllow,
    plan,
  };
}

// Returns false only when a valid v2 `yaml baco-plan` explicitly sets `review.task_reviewer: off`
// or its effective track policy disables task_reviewer (e.g., track `direta` with <= 3 tasks).
// Fails closed (returns true) for legacy plans, missing/invalid YAML, or explicit `on`.
export function taskReviewerRequired(planText, config = null) {
  const { found, plan, errors } = extractPlanYaml(planText);
  if (!found || !plan || errors.length) return true;
  const declared = plan.review?.task_reviewer;
  if (declared === false || (typeof declared === 'string' && declared.trim().toLowerCase() === 'off')) {
    return false;
  }
  if (declared === true || (typeof declared === 'string' && declared.trim().toLowerCase() === 'on')) {
    return true;
  }
  const policy = resolveTrackPolicy(plan, config);
  return policy.taskReviewer !== 'off';
}
