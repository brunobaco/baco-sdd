# Ficha de UX | `<capacidade>`

<!--
Copie para `docs/ux/ux-<capacidade>.md` depois que a spec e o protótipo das telas estiverem aprovados. Use os caminhos e IDs do projeto. Preencha só as telas tocadas. Escreva o que a pessoa percebe e faz. Mudança no contrato volta à aprovação da spec. Apague este comentário e substitua os exemplos.
-->

| Campo | Valor |
|---|---|
| Versão da ficha | `<versão>` |
| Spec aprovada | `docs/specs/spec-<capacidade>.md@<versão>` |
| Protótipo aprovado | `<link com revisão ou exportação versionada>` |
| Evidência da aprovação | `<referência verificável, data e responsável>` |
| Design system | `<fonte canônica e versão, se houver, ou componentes e estilos do projeto>` |

## Mapa de telas

Para cada tela, registre o link direto do protótipo, as prévias de computador e celular e o efeito de cada ação. Em alterações, registre também a tela em uso que serviu de referência.

| Tela | Âncora | Protótipo | CAs | O que muda |
|---|---|---|---|---|
| `TEL-001` | `<rota/arquivo/componente, marcado como novo se previsto>` | `<quadro da revisão aprovada>` | `CA-XYZ-001` | `<mudança observável>` |

## TEL-001 | `<nome da tela>`

| Situação | O que a pessoa vê e pode fazer | CA e cenário de QA |
|---|---|---|
| Normal | `<conteúdo, seleção e ações disponíveis>` | `<CA e CT>` |
| Vazia | `<mensagem e ação disponível, inclusive após filtro se aplicável>` | `<CA e CT>` |
| Carregando | `<o que fica visível e quais ações continuam disponíveis>` | `<CA e CT>` |
| Erro ou validação | `<mensagem, foco, dados preservados e nova tentativa>` | `<CA e CT>` |
| Sem permissão | `<resposta da tela e operação que o servidor deve recusar>` | `<CA e CT>` |
| Recuperação ou retorno | `<quando volta, o que recupera e onde fica o foco>` | `<CA e CT>` |

- **Teclado e foco:** `<ordem de navegação e destino na entrada, no erro e no retorno>`
- **Toque, textos longos e larguras:** `<como se usa a tela, como o conteúdo se adapta em 640 a 767 px e o que muda antes e depois dessa faixa>`
- **Componentes:** `<o que reutiliza, o que precisa mudar ou ser criado e por quê>`

Marque um estado como `não se aplica` com o motivo quando a tela não o tiver. Se faltar uma decisão que o protótipo deveria mostrar, indique a lacuna e as tarefas afetadas.

## Sinais visuais

| Tela e sinal | Componente | Token |
|---|---|---|
| `TEL-001`, `<estado, erro ou foco>` | `<nome no design system>` | `<token do projeto>` |

## Histórico

| Versão | Data | Quem | Alteração e motivo |
|---|---|---|---|
| `<versão>` | `<data>` | `<responsável>` | `<alteração e motivo>` |
