// What the conductor spent its responses on, told from the tool calls each response made. Pure and
// deterministic: no AI, no text of a transcript leaves this module, only a type name per response.
//
// A call is { name, command?, paths? } as the host readers in usage.mjs normalise it: `name` is the
// host's tool name, `command` the shell text of a shell tool, `paths` the files an edit tool names.

export const TYPES = ['wait', 'tasks', 'engine', 'other_ai', 'read', 'record_edit', 'code_edit', 'other'];

// Strongest first: a response that edited code is a code response, whatever else it also did.
const PRIORITY = ['code_edit', 'record_edit', 'other_ai', 'engine', 'read', 'other'];

const SHELL_TOOLS = new Set(['bash', 'shell', 'exec_command', 'local_shell', 'local_shell_call', 'run_command', 'run_shell_command', 'execute_command', 'command']);
const TASK_TOOLS = new Set(['todowrite', 'taskcreate', 'taskupdate', 'tasklist', 'taskget', 'taskoutput', 'taskstop', 'update_plan', 'task_boundary', 'todo_write']);
const READ_TOOLS = new Set(['read', 'grep', 'glob', 'ls', 'notebookread', 'view_file', 'list_dir', 'grep_search', 'find_by_name', 'view_file_outline', 'read_file', 'list_directory', 'search_files', 'find', 'codebase_search', 'view_code_item']);
const EDIT_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'apply_patch', 'replace_file_content', 'multi_replace_file_content', 'write_to_file', 'edit_file', 'write_file', 'code_action']);
const AI_TOOLS = new Set(['agent', 'task', 'spawn_agent', 'send_input', 'invoke_subagent', 'run_subagent']);
const WAIT_TOOLS = new Set(['wait_agent', 'wait', 'sleep', 'monitor', 'command_status']);

// A file of the delivery's records (spec, plan, progress, cost, report, delivery folder, `.baco`) and
// not of the product: editing it is bookkeeping, not building.
const RECORD_PATH = /(^|[\\/])(docs[\\/]|entregas[\\/]|\.baco[\\/])|(^|[\\/])(progresso|plano|custo|aceite|linha-do-tempo|retomada)[^\\/]*\.md$/i;
export const isRecordPath = (p) => typeof p === 'string' && RECORD_PATH.test(p);

const AI_COMMAND = /(^|[\s;&|(])(codex\s+exec|claude\s+(-p|--print)|antigravity\s+(-p|--prompt)|agy\s+(-p|--prompt)|opencode\s+run|gemini\s+-p)(\s|$)/;
const ENGINE_COMMAND = /(^|[\s;&|(])(baco|node\s+\S*baco\.mjs)(\s|$)/;
const WAIT_COMMAND = /^(sleep\s|timeout\s+\d+\s+sleep|gh\s+run\s+watch|gh\s+pr\s+checks\s+.*--watch)|(^|[\s;&|(])(baco|node\s+\S*baco\.mjs)\s+(ci-wait|harness-run\s+wait)(\s|$)/;
const READ_COMMAND = /^(cat|head|tail|ls|grep|egrep|rg|find|wc|stat|file|tree|diff|nl|du|pwd|which|echo|printf|date|test|\[)\b|^git\s+(-C\s+\S+\s+)?(log|diff|status|show|ls-files|blame|rev-parse|branch|remote|config\s+--get|check-ignore|grep|cat-file|worktree\s+list)\b/;
const WRITE_COMMAND = /\bsed\s+-i|\btee\b|(^|[^>&0-9])>>?\s*[^&\s]|\bcp\s|\bmv\s|\brm\s|\bmkdir\s|\btouch\s|\bgit\s+(-C\s+\S+\s+)?(add|commit|merge|checkout|switch|restore|stash|apply)\b/;

// The categories of one shell line: each segment separated by && ; || | or a newline counts alone,
// so `sleep 60 && baco ci-wait` is two waits and `cat x | head` two reads.
function shellCategories(command) {
  const out = [];
  for (const raw of String(command ?? '').split(/&&|\|\||;|\||\r?\n/)) {
    const seg = raw.trim().replace(/^(cd\s+\S+\s*)/, '').replace(/^\(+/, '').trim();
    if (!seg) continue;
    if (WAIT_COMMAND.test(seg)) out.push('wait');
    else if (AI_COMMAND.test(seg)) out.push('other_ai');
    else if (/(^|[\s;&|(])(baco|node\s+\S*baco\.mjs)\s+harness-run(\s|$)/.test(seg)) out.push('other_ai');
    else if (ENGINE_COMMAND.test(seg)) out.push('engine');
    else if (WRITE_COMMAND.test(seg)) out.push(isRecordPath(seg) ? 'record_edit' : 'other');
    else if (READ_COMMAND.test(seg)) out.push('read');
    else out.push('other');
  }
  return out;
}

// One call -> the categories it stands for (a compound shell line stands for several).
export function callCategories(call) {
  const name = String(call?.name ?? '').toLowerCase().replace(/^mcp__.*__/, 'mcp:');
  if (TASK_TOOLS.has(name)) return ['tasks'];
  if (AI_TOOLS.has(name)) return ['other_ai'];
  if (WAIT_TOOLS.has(name)) return ['wait'];
  if (name === 'write_stdin') return call.waitOnly === false ? ['other'] : ['wait'];
  if (READ_TOOLS.has(name)) return ['read'];
  if (EDIT_TOOLS.has(name)) {
    const paths = (call.paths ?? []).filter(Boolean);
    return [paths.length && paths.every(isRecordPath) ? 'record_edit' : 'code_edit'];
  }
  if (SHELL_TOOLS.has(name) || (call?.command && !name)) {
    const cats = shellCategories(call.command);
    return cats.length ? cats : ['other'];
  }
  return ['other'];
}

// The type of one response from all its calls: only waits is `wait`; only task management (with
// waits at most) is `tasks`; otherwise waits and task calls step aside for the strongest of the rest.
export function classifyResponse(calls) {
  if (!calls?.length) return 'other';
  const cats = calls.flatMap(callCategories);
  if (cats.every((c) => c === 'wait')) return 'wait';
  if (cats.every((c) => c === 'wait' || c === 'tasks')) return 'tasks';
  const rest = cats.filter((c) => c !== 'wait' && c !== 'tasks');
  return PRIORITY.find((p) => rest.includes(p)) ?? 'other';
}

const blankType = () => ({ responses: 0, tokens: 0 });

// responses: [{ calls, tokens, at }]; phaseAt(at) -> phase string or null (unknown).
// The parts add up to the whole: every conductor response lands in exactly one type and one phase.
export function summarizeConductor(responses, phaseAt = () => null) {
  const byType = {};
  const byPhase = {};
  const total = blankType();
  let classified = 0, unknownPhase = 0;
  for (const r of responses) {
    const type = classifyResponse(r.calls);
    const phase = phaseAt(r.at) ?? null;
    if (type !== 'other') classified++;
    if (phase === null) unknownPhase++;
    for (const acc of [total, (byType[type] ??= blankType()), ((byPhase[phase ?? ''] ??= {})[type] ??= blankType())]) {
      acc.responses++;
      acc.tokens += r.tokens;
    }
  }
  return {
    total, byType, byPhase,
    coverage: { responses: responses.length, classified, unknownPhase, share: responses.length ? Math.round((classified / responses.length) * 1000) / 1000 : 0 },
  };
}
