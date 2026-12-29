# BACO-SDD

Se existir `/srv/ratoeira/areas/trabalho/AGENTS.md`, leia também esse arquivo antes de qualquer trabalho (vale para Codex e Antigravity; o Claude Code já o carrega).

Skill portátil (Agent Skills) e plugin nativo para Claude Code, Antigravity e Codex voltado a desenvolvimento orientado por especificação (v2.0: 4 estágios fixos + Arquitetura condicional, 3 trilhos proporcionais ao risco e 6 agentes). Plugin `baco`; marketplace e repositório público `baco-sdd`. Este arquivo orienta apenas quem desenvolve o BACO e não é carregado nos projetos de quem o usa.

## Nada pessoal vai para o GitHub

Repositório público: nada pessoal entra em arquivos, mensagens de commit, nomes de branch, tags, PRs, issues ou releases. Isso inclui:

1. E-mail: commits usam apenas o e-mail privado local do GitHub (`...@users.noreply.github.com`), nunca o pessoal.
2. Caminhos de máquina (`/home/...`, `/srv/...`, `/Users/...`, temporários), servidores ou IPs. Única exceção: a linha inicial deste arquivo.
3. Nomes de outros projetos, clientes, empresas ou pessoas (exceto o autor no manifesto do plugin e no `LICENSE`). Produtos integrados (Claude Code, Antigravity, Codex, Ratoeira e outros) entram apenas ao tratar da integração.
4. Trechos de sessão, conversas, pedidos da pessoa, planos pessoais, pesquisas, transcrições ou resultados de rodadas com dados reais. Evals e documentos versionados (`docs/estado.md`, `docs/decisoes.md`) usam apenas dados fictícios ou texto genérico; registros de trabalho ficam fora do repositório.
5. Qualquer chave, token ou senha.

O envio automático fica desligado aqui. No fim de cada conversa que alterou o repositório, o agente confere `git log origin/main..HEAD --format='%an <%ae>%n%B'` e `git diff origin/main..HEAD`, junta commits ainda não enviados fora do padrão (mensagem automática, pedido copiado ou e-mail pessoal) em um commit no padrão, faz o push e informa o que enviou. Commit já enviado nunca é reescrito. Na dúvida, fica de fora. A trava local `.git/hooks/pre-push` recusa e-mail fora do privado ou mensagem fora do padrão; se barrar, corrigir o commit e nunca desligar a trava.

## Toda mudança vale para Claude Code, Antigravity e Codex

Toda mudança no BACO ou no que o cerca (gancho, motor, regra, receita, script de apoio, automação, leitura de uso/transcrição, instalação) é feita e testada para Claude Code, Antigravity e Codex. Não existe entrega só para uma ferramenta. Tratar os caminhos e formatos de cada uma; quando alguma não oferece o recurso, registrar o motivo e a alternativa na mudança e como pendência em `docs/estado.md`. O relato final diz como cada ferramenta foi conferida.

## Comandos e referências

- Testes do motor (Node 22+): `npm test`. Contrato do motor em `skills/baco-sdd/scripts/README.md`.
- Evals: `evals/README.md` (Linux exige `bubblewrap` e `socat`). Rodada ponta a ponta e limpeza obrigatória ao fim: `evals/e2e/roteiro.md`.
- Pacote da skill: `node tools/package.mjs`.
- Instalação local: `npm run install-local` (atualiza, valida e confere a versão em Claude Code, Antigravity e Codex; só vale com `Tudo em X.Y.Z`). Rodar sem esperar pedido após toda junção de versão nova na `main`, em qualquer ferramenta; ferramenta nova entra em `tools/install-local.mjs`. Depois, abrir conversa nova em cada ferramenta.

## Convenções

- Arquivos da skill em inglês; texto voltado à pessoa em pt-BR simples, sem travessão.
- Teste primeiro em mudança do motor; mensagens em `skills/baco-sdd/scripts/lib/messages.mjs` (pt-BR e en).
- Commits pequenos em inglês no padrão `tipo(escopo): resumo` (nunca copiando o pedido).
- Mudanças em branch própria saindo da `main` (este projeto não usa `develop`); versão nova com `CHANGELOG.md`, tag `vX.Y.Z` e release com o pacote da skill.
