# OpenCode skills in this repository

Mailgent ships [OpenCode](https://opencode.ai) skills in `.opencode/skills/`.
A skill is a `SKILL.md` with frontmatter; OpenCode advertises its ID and
description to the model, and the model loads the body only when the task
matches. That keeps every prompt small while making deep project knowledge
available on demand.

## Why three skills

| Skill | Loaded when | Why separate |
| --- | --- | --- |
| `mailgent` | editing code, tests, migrations | the daily workflow; small enough to load for every change |
| `mailgent-api` | calling the deployed API, client code, webhooks | consumers of the API do not need the source layout |
| `mailgent-deploy` | deploy, production migrations, secrets, incidents | production actions carry different rules and risk |

Splitting by *task* (not by file) keeps each description precise, which is what
OpenCode uses to decide what to advertise. A single giant skill would either be
loaded for everything or be too vague to trigger.

## Layout

```text
.opencode/skills/
├── mailgent/
│   ├── SKILL.md                 # id: mailgent
│   └── references/architecture.md
├── mailgent-api/
│   ├── SKILL.md                 # id: mailgent-api
│   └── references/endpoints.md
└── mailgent-deploy/
    ├── SKILL.md                 # id: mailgent-deploy
    └── references/runbook.md
```

- The **ID is the directory name**, not the frontmatter `name`.
- Supporting files are listed but not loaded automatically; `SKILL.md` tells the
  agent when to read them.
- `description` is the only text the model sees before loading, so it names the
  task, the stack and Indonesian trigger words.

## Auto-discovery

- `.opencode/skills/` is discovered automatically when OpenCode runs anywhere
  inside this repository (or a worktree of it).
- `AGENTS.md` is always in context and contains a task → skill table, so an
  agent knows which ID to load without guessing.
- `scripts/check-skills.mjs` (`npm run check:skills`) validates frontmatter,
  IDs, duplicate IDs and links to supporting files. CI runs it, so a broken
  skill fails the build instead of silently disappearing from the list.

## Adding a skill

1. Create `.opencode/skills/<kebab-case-id>/SKILL.md`.
2. Add frontmatter with a `name` and a trigger-rich `description`.
3. Put long tables, runbooks or architecture notes in `references/`.
4. Add a row to the table in `AGENTS.md`.
5. Run `npm run check:skills`, then restart nothing - OpenCode reloads skills
   when the file changes.

## Verifying what OpenCode sees

The local server exposes the discovered skills:

```bash
opencode api get '/api/skill?location[directory]=/home/boxd/chatgpt/mailgent' \
  | jq -r '.data[] | "\(.id): \(.description)"'
```

If a skill is missing, check the ID (case-sensitive), the `SKILL.md` filename,
and that the file has a `description`.
