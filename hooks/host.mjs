// Codex and Claude Code share most fields and responses. Each hook reads its input through
// readHookInput and answers through the functions below. The Antigravity hooks.json passes
// `--host antigravity`, so the answer keeps that host's format even when the input is unreadable:
// there, a PreToolUse answer without a `decision` denies the tool (checked with CLI 1.5.10).
import { closeSync, openSync, readSync } from 'node:fs';

const str = (v) => (typeof v === 'string' && v ? v : null);

function transcriptHeader(transcriptPath, bytes) {
  if (!str(transcriptPath)) return null;
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    const line = buf.subarray(0, n).toString('utf8').split('\n')[0];
    return JSON.parse(line);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Antigravity starts a child transcript with a message from its parent.
export function isAntigravitySubagent(transcriptPath) {
  const first = transcriptHeader(transcriptPath, 16 * 1024);
  return first?.type === 'SYSTEM_MESSAGE' && /sender=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(String(first.content ?? ''));
}

function isCodexSubagent(transcriptPath) {
  // A harness-run role can start before its transcript exists. An unmarked headless
  // conversation can conduct a delivery, so the source "exec" alone is insufficient.
  if (process.env.BACO_ROLE_CALL === '1') return true;
  // session_meta includes the host instructions, often larger than a 16 KiB block.
  const first = transcriptHeader(transcriptPath, 128 * 1024);
  return first?.type === 'session_meta' && Boolean(first.payload?.source?.subagent);
}

export function readHookInput(input, argv = process.argv.slice(2)) {
  const i = argv.indexOf('--host');
  const host = i >= 0 && ['antigravity', 'codex'].includes(argv[i + 1]) ? argv[i + 1] : 'claude';
  const raw = input && typeof input === 'object' ? input : {};
  if (host === 'antigravity') {
    const args = raw.toolCall?.args && typeof raw.toolCall.args === 'object' ? raw.toolCall.args : {};
    const transcript = str(raw.transcriptPath);
    return {
      host, raw,
      event: str(raw.hookEventName),
      session: str(raw.conversationId),
      transcript,
      cwd: str(raw.cwd),
      tool: str(raw.toolCall?.name),
      filePath: str(args.Path) ?? str(args.TargetFile) ?? str(args.AbsolutePath) ?? str(args.FilePath),
      command: str(args.CommandLine),
      terminationReason: str(raw.terminationReason),
      stopHookActive: raw.continuationActive === true,
      compact: false,
      permissionMode: null,
      subagent: () => isAntigravitySubagent(transcript),
    };
  }
  const ti = raw.tool_input && typeof raw.tool_input === 'object' ? raw.tool_input : {};
  // A Codex patch can span worktrees. Keep both ends of a move and ignore hunk contents.
  const patchPaths = host === 'codex' && raw.tool_name === 'apply_patch'
    ? [...new Set(Array.from((str(ti.command) ?? '').matchAll(/^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/gm), m => m[1].trim()))]
    : null;
  return {
    host, raw,
    patchPaths,
    event: str(raw.hook_event_name),
    session: str(raw.session_id),
    transcript: str(raw.transcript_path),
    cwd: str(raw.cwd),
    tool: str(raw.tool_name),
    filePath: str(ti.file_path) ?? str(ti.notebook_path),
    command: str(ti.command),
    terminationReason: null,
    stopHookActive: raw.stop_hook_active === true,
    compact: raw.source === 'compact',
    // bypassPermissions, auto, default, acceptEdits, dontAsk or plan; absent in older versions.
    permissionMode: str(raw.permission_mode),
    // Codex can share the parent's session_id. A child's own rollout is a second signal.
    subagent: () => raw.agent_id != null || (host === 'codex' && isCodexSubagent(raw.transcript_path)),
  };
}

// PreToolUse: Claude Code takes no output as "no objection"; Antigravity needs `allow`, which leaves
// its permission rules in charge (unlike `auto_approve`).
export function preToolAnswer(host, result) {
  if (host === 'antigravity') return JSON.stringify(result.deny ? { decision: 'deny', reason: result.reason } : { decision: 'allow' });
  return result.deny
    ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: result.reason } })
    : '';
}

// Stop: Claude Code blocks a turn end with `{ decision: "block", reason }`; Antigravity CLI 1.5.15
// re-enters the loop with `{ decision: "continue", reason }` and lets it end with `{}` (or any
// decision other than "continue").
export function stopAnswer(host, result) {
  if (host === 'antigravity') return result?.block ? JSON.stringify({ decision: 'continue', reason: result.reason }) : '{}';
  return result?.block ? JSON.stringify({ decision: 'block', reason: result.reason }) : quietAnswer(host);
}

// Text for the model: Claude Code's additionalContext, or an Antigravity system message.
export function contextAnswer(host, event, text) {
  if (host === 'antigravity') return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
}

// Nothing to say: Antigravity expects a JSON object on stdout.
export const quietAnswer = (host) => (host === 'claude' ? '' : '{}');
