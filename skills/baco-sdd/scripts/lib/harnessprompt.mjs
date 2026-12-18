// What another AI tool is told about its terminal, and what `baco harness-run start` refuses to send.
//
// An Antigravity call in a BACO role ends with no answer on the first action its rules deny (the
// read rules in `.baco/antigravity/leitura.json`, or the task rules `antigravity-task` writes), and
// each denial costs a resume or the whole call. So:
// - `RULES` holds the line the engine puts before the conductor's prompt on every Antigravity call
//   (`withRules`): what the rules allow, said the way they match it, and why. Codex and Claude Code get
//   the prompt unchanged: a denied command there does not end the call (Claude Code's `dontAsk` refuses
//   it and goes on; Codex's read-only sandbox runs reading commands).
// - `promptProblems` lists what a prompt asks for that a BACO call denies: `sed` (no rule allows it;
//   files change only through the edit tools), `npx` (none in a reader; `npx --no` only in an
//   implementer, so nothing is downloaded) and a path outside the call's folder (Antigravity's file
//   tools read only in the folder the call runs in, `read_file(.)`; every harness call is confined to
//   that folder, and an implementer gets what it must read copied into it). It is checked for every
//   tool, because the same brief may go to the role's reserve on another tool. It reads the prompt
//   only, never the files it names.
import { realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

export const RULES = {
  reader: 'Você só lê: use suas ferramentas de ler e buscar arquivos, só dentro desta pasta (nada fora dela, nem AGENTS.md de pastas acima). No terminal, só git diff, show, log, blame, status e rev-parse, ls, cat, head, tail, wc, grep e pwd, sem redirecionamento, pipe ou encadeamento; no grep, use grep -F para texto literal ou ponha o padrão entre aspas simples, nunca barra invertida fora delas; nada de sed, find, rg, git grep ou npx. Qualquer outra leitura ou comando é negado e encerra a chamada sem resposta.',
  implementer: 'Regras desta chamada: leia e grave só dentro desta pasta (o que você precisa já foi copiado para cá; nada fora dela, nem AGENTS.md de pastas acima). Para ler e buscar, use suas ferramentas de ler e buscar arquivos; para mudar um arquivo, as de editar, nunca sed. No terminal, só os comandos de leitura, o comando de teste que o pedido dá e, se a tarefa deixa instalar, npm e npx --no (npx sem --no baixa pacote e é negado), sem |, &&, ; ou >; no grep, use grep -F para texto literal ou ponha o padrão entre aspas simples, nunca barra invertida fora delas. Um comando fora da lista é negado e encerra a chamada sem resposta.',
};

// The rules line, a blank line, then the conductor's prompt; a prompt that already starts with it is kept.
export const withRules = (mode, prompt) => (prompt.startsWith(RULES[mode]) ? prompt : `${RULES[mode]}\n\n${prompt}`);

// A command word starts the text or follows a space, a backtick, a quote, `(`, `;`, `|`, `&` or `=`.
const LEAD = String.raw`(?:^|(?<=[\s\x60'"(;|&=]))`;
// sed with something that reads as its first argument (an option, a quoted script, `s/`, a line number):
// the Portuguese word "sede" or a file "based.md" is not a command.
const SED = new RegExp(String.raw`${LEAD}sed\s+(?=[-'"\d]|s[^\w\s])[^\s\x60]+(?:\s+[^\s\x60]+)?`, 'g');
const NPX = new RegExp(String.raw`${LEAD}npx(?=[\s\x60'"]|$)(?:\s+([^\s\x60]+))?`, 'g');
const NPX_OK = new Set(['--no', '--no-install']);
// A read-only call must never be instructed to write or save a report/file on disk.
const READER_WRITE = /\b(?:grave|grava|salve|salva|escreva|write|save)\b[^.\n]{0,45}\b(?:em|no|na|para|to|into)\s+[\x60'"]?(?:docs\/|\.baco\/|[^\s\x60'"]+\.(?:md|json|txt|ya?ml|ts|js|mjs))\b/gi;
const NEGATED_WRITE = /\b(?:n[aã]o|sem|nunca|jamais|do\s+not|don't|never)\s+(?:tente\s+)?$/i;
// A path: from the home folder (`~/`), going up (`../`), or absolute with at least two parts (`/a/b`),
// so a command name such as `/baco-executar` and a URL (`https://...`) are not paths.
const CH = String.raw`[^\s\x60'"()<>|;,]`;
const PATH = new RegExp(String.raw`${LEAD}(?:~\/${CH}*|(?:\.\.\/)+${CH}*|\/${CH}+)`, 'g');

function insideAny(p, roots) {
  return roots.some((r) => p === r || p.startsWith(r.endsWith(sep) ? r : `${r}${sep}`));
}

// [{ key, params, index }] in the order found: `hrun.prompt_sed` and `hrun.prompt_npx` ({ found }),
// `hrun.prompt_outside` ({ found, folder }). `allow` lists exact absolute paths a prompt may name
// outside the folder (BACO's own `baco.mjs`, for the implementer's test command).
export function promptProblems(prompt, { mode, folder, home = null, allow = [] }) {
  if (typeof prompt !== 'string') return [];
  const out = [];
  for (const m of prompt.matchAll(SED)) out.push({ index: m.index, key: 'hrun.prompt_sed', params: { found: m[0] } });
  for (const m of prompt.matchAll(NPX)) {
    if (mode === 'implementer' && NPX_OK.has(m[1])) continue;
    out.push({ index: m.index, key: 'hrun.prompt_npx', params: { found: m[0] } });
  }
  const base = resolve(folder);
  const roots = [base];
  try { const real = realpathSync(base); if (real !== base) roots.push(real); } catch { /* the caller checks the folder */ }
  const allowed = new Set(allow.map((a) => resolve(a)));
  for (const m of prompt.matchAll(PATH)) {
    const found = m[0].replace(/[.:!?]+$/, '');
    let p = null;
    if (found.startsWith('~/')) p = home ? join(home, found.slice(2)) : null;
    else if (found.startsWith('../')) p = resolve(base, found);
    else if ((found.match(/\//g) ?? []).length >= 2 && !found.startsWith('//')) p = resolve(found);
    else continue;
    if (p && (allowed.has(p) || insideAny(p, roots))) continue;
    out.push({ index: m.index, key: 'hrun.prompt_outside', params: { found, folder: base } });
  }
  if (mode === 'reader') {
    for (const m of prompt.matchAll(READER_WRITE)) {
      const before = prompt.slice(Math.max(0, m.index - 24), m.index);
      if (NEGATED_WRITE.test(before)) continue;
      out.push({ index: m.index, key: 'hrun.prompt_reader_write', params: { found: m[0].trim() } });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}
