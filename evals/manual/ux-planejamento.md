# UX e planejamento nas três ferramentas

Caso sintético compartilhado. No Claude Code, execute `ux-planejamento` pelo executor de eval. No Antigravity e no Codex, use a instrução de `ux-planejamento/prompt.md` sem seu frontmatter, com `evals/fixtures/ux-planejamento/caso.md` como caminho para o caso. Rode em modo de leitura e carregue `skills/baco-sdd/SKILL.md` deste checkout. O Antigravity e o Codex usam as mesmas instruções e rubricas, por leitura, já que o executor `claude plugin eval` só aciona o Claude Code.

Confronte as três respostas com as rubricas em `ux-planejamento/graders/`, usando a mesma entrada em cada uma. Confira também que a proposta não alterou a spec, a ficha ou o plano. Registre modelo, resultado de cada rubrica e eventual erro do ambiente. A avaliação mede o procedimento proposto. Ela não executa navegador, login ou permissões do produto fictício.
