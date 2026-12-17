# Contributing to Mailgent

Thanks for your interest in improving Mailgent! This guide covers the local
workflow, repository conventions and how an AI coding agent is expected to help.

## Prerequisites

- Node.js 18+ (the VM image ships Node 24)
- A Cloudflare account if you want to deploy (Workers, D1, Queues)
- An S3-compatible bucket for email storage (Cloudflare R2 also works through
  its S3 API)

## Setup

```bash
npm install
cp .env.example .dev.vars      # fill in the S3 credentials
npm run db:migrate            # create the local D1 database
npm run dev                  # http://localhost:8787
```

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the local worker with Wrangler |
| `npm run typecheck` | TypeScript, no emit |
| `npm run lint` | ESLint over `src/` |
| `npm test` | Vitest test suite |
| `npm run db:migrate` | Apply D1 migrations locally |
| `npm run deploy` | Deploy to Cloudflare |

## Before opening a pull request

Run all three and make sure they pass:

```bash
npm run typecheck && npm run lint && npm test
```

## Branches and commits

- Branch from `main`: `feat/<topic>`, `fix/<topic>`, `docs/<topic>`, `chore/<topic>`.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/):
  `feat: ...`, `fix: ...`, `docs: ...`, `refactor: ...`, `test: ...`, `chore: ...`.
- Keep commits focused; describe *why* in the body, not just *what*.
- Open a pull request against `main` and fill in the template.

## Code style

- TypeScript everywhere, ESM imports, 2-space indentation, single quotes.
- API handlers return Hono responses directly (`return c.json(...)`) - never
  `await c.json(...)`, which leaves the context unfinalized.
- Storage goes through `StorageService` (`src/services/storage.ts`); do not
  talk to the bucket directly from handlers.
- SQL identifiers that collide with keywords (e.g. `references`) must be quoted.
- Add or update tests for behavior changes.

## Working with an AI agent

This repository ships OpenCode agent definitions in `.opencode/agents/`
(`reviewer`, `docs-writer`, `test-runner`) and task skills in
`.opencode/skills/` (`mailgent`, `mailgent-agent`, `mailgent-deploy`). See
`AGENTS.md` for the skill table and project conventions, and
`docs/opencode-skills.md` for how the skills are structured. Validate them with
`npm run check:skills`.

## Security

Never commit credentials. `.dev.vars`, `.env*` files and wrangler secrets are
git-ignored; production secrets belong in `wrangler secret put`. Please report
vulnerabilities privately instead of opening a public issue.
