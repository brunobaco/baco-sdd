import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// The Ratoeira is detected as implementation.md, section 10, says: `/usr/local/bin/ratoeira-cron` or
// `~/.config/ratoeira/` exists. BACO_RATOEIRA=1 or 0 forces the answer (tests, or a machine where
// the detection is wrong).
export function inRatoeira(env = process.env) {
  if (env.BACO_RATOEIRA === '1') return true;
  if (env.BACO_RATOEIRA === '0') return false;
  return existsSync('/usr/local/bin/ratoeira-cron') || existsSync(join(homedir(), '.config', 'ratoeira'));
}

// The `chat=` value of a conversation's link in the Ratoeira (`<agent>:<session id>`, encoded as the
// Ratoeira's own links are). The `de=` part (the owner) is not known here: the conductor copies it
// from its own link in `conversa` (action `listar`).
export const ratoeiraChat = (agent, id) => encodeURIComponent(`${agent}:${id}`);
