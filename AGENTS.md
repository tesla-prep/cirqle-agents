# Repository Guide

## Purpose and Scope

This repository is the TypeScript monorepo for CIRQLE's operational agents. It
contains the agent runtimes, shared runtime packages, tests, systemd units, and
GitHub Actions workflows that deploy those agents.

It does not contain the Learning Center application or the GBrain service.
Those systems live in sibling repositories and are external dependencies here:

- `lc-gbrain` — GBrain APIs, model gateway, durable records, knowledge, and MCP
  capabilities consumed by agents.
- `learning-center` — Learning Center application, ingestion pipeline, admin
  surfaces, and the source of truth for Agent Content.
- `learning-center-brain` — generated Markdown projection of Learning Center
  Agent Content for GBrain indexing. It is disposable output, not the editing
  source of truth.

Do not guess or duplicate an external contract in this repository. If a task
changes a GBrain route, Learning Center schema, Agent Content lifecycle, or
projection format, inspect the owning repository and coordinate the contract
change there.

`CLAUDE.md` is a symlink to this file, so these instructions apply to Claude
Code as well as tools that load `AGENTS.md` directly.

## How the System Works

Most agents use the same durable shape:

```text
Telegram / MCP / webhook / email
                 |
                 v
        ingress and authorization
                 |
                 v
       Temporal workflow per entity
      (chat, contact, request, or run)
                 |
                 v
        worker activities and model
                 |
                 +--> GBrain / Learning Center capabilities
                 +--> provider MCP or API
                 |
                 v
       durable intent, receipt, delivery
                 |
                 v
          reply or human review
```

The ingress boundary authenticates and validates incoming work. Temporal owns
ordering, durable state, retries, and recovery. Workers own model and provider
credentials. External side effects use stable identities, intents, and
receipts so a restart or duplicate delivery does not perform the action twice.

This is the common shape, not permission to make every agent identical. Read
the target agent's `README.md`, configuration, entry points, and Temporal code
before changing it.

## Repository Map

### Root

- `ARCHITECTURE.md` — mandatory architectural principles: minimal
  implementation, pragmatic isolated tests, reuse first, filesystem legibility,
  and semantic types.
- `ETHOS.md` — product and engineering principles.
- `docs/ENGINEERING.md` — permanent coding rules, verification expectations,
  and completion status protocol.
- `docs/ENGINEERING_EXAMPLES.md` — concrete good and bad execution examples.
- `package.json` / `package-lock.json` — npm workspace graph and root check and
  build commands. Workspaces are every direct child of `code/`.
- `knip.json` — Knip entry points and project boundaries.
- `.codex/skills/` and `.claude/skills/` — repository-local workflows. Use a
  matching skill when the request names it or clearly requires it.
- `.github/workflows/knip-approval.yml` — merge-gate unused-code check.

### Shared Packages Under `code/`

- `code/orchestration` (`@cirqle/orchestration`) — shared Temporal connection,
  configuration validation, and error classification. Change this only when
  the behavior is truly shared by multiple agents.
- `code/telegram` (`@cirqle/telegram`) — Telegram Markdown-to-safe-HTML
  rendering, message splitting, run footer, and thinking-draft utilities.
- `code/mcp-access-registry` (`@cirqle/mcp-access-registry`) — fail-closed
  employee MCP authorization against the Learning Center Entities PostgreSQL
  registry. It currently owns the `crm.converse`, `invoice`, and
  `stripe.converse` grants.

Do not move agent-specific policy into a shared package merely to remove a
small amount of duplication. Shared packages should own stable infrastructure
contracts, not business behavior.

### Agent Workspaces

| Workspace | What it owns | Runtime processes | Important boundaries |
| --- | --- | --- | --- |
| `code/invoice-agent` | Conversational invoice intake from Telegram and MCP; analysis of text/PDF/images; creation of one Revolut, Mercury, or Wise draft | `main.ts` ingress and `worker-main.ts` Temporal worker | Creates drafts only; it cannot approve, fund, schedule, or send payments |
| `code/invoice-email-agent` | Jeff email adapter around Invoice Agent: Gmail intake, clarification threads, finance review, callbacks, reminders, and outbox delivery | `main.ts` ingress, `worker-main.ts` worker, `scheduler-main.ts` scheduler | Deploys only when `JEFF_DEPLOY_ENABLED=true`, always with live effects off; the optional Invoice Agent Jeff API defaults off and requires dedicated OAuth and mailbox provisioning |
| `code/crm-agent` | CRM outcomes from approved agents plus conversational HubSpot requests over Telegram and MCP | `main.ts` ingress and `worker-main.ts` worker | `crm.update` is narrow; `crm.converse` can expose HubSpot writes and is for approved people only |
| `code/stripe-payment-links-agent` | Conversational Stripe access through Telegram and `ask_stripe` MCP, including Payment Link creation when allowed | `main.ts` ingress and `worker-main.ts` worker | The restricted Stripe key and employee registry grants are the authorization boundary |
| `code/customer-facing-agent` | Respond.io Reception, Sales, and Customer Support routing and replies | one `main.ts` process containing HTTP ingress and Temporal worker | Human takeover, identity binding, grounded content, and rollout flags are fail-closed safety boundaries |
| `code/task-secretary-agent` | Task proposals for Andrey from QBrain work chats: a Telegram card with Approve/Reject, Approve creates an It's a Plan card | `main.ts` ingress and `worker-main.ts` worker | Nothing is created in It's a Plan without the reviewer's button; the GBrain client is read-only and granted to work chats only |
| `code/team-messenger-relay-bot` | Team access to CIRQLE's WhatsApp numbers and teachers' Telegram accounts through Matrix (tuwunel + mautrix bridges): the connection page and Directory API for linking accounts, relay mode in each bridged chat, staff membership, and the pool of school Telegram numbers issued to teachers | one `main.ts`: Matrix appservice plus the connection page, the teachers' sign-in page and `/api` on a second port | Staff list (set from Directory) decides who sees chats; the relay bot is the only bridge admin; connection links are signed per account; `/api` needs the admin token; bridge encryption stays off so chats can be exported; pool numbers' service sessions and cloud passwords are sealed with `TEAM_MESSENGER_TELEGRAM_SECRETS_KEY` |
| `code/team-messenger-respond-io` | Respond.io Custom Channel for the private chats of the WhatsApp numbers switched on in Directory: customer messages, staff and phone replies as echoes, delivery and read statuses to Respond.io; managers' replies back out through relay | one `main.ts`: appservice `respond-io` plus `/respond-io/message` and signed file links on one port | Never groups; the relay bot decides which chats `@respond-io` is in (per-inbox switch from Directory, off by default); chat files only through expiring signed links; channel API tokens only in the server env |

Each agent directory owns its own:

- `README.md` — current behavior, integrations, configuration, rollout, and
  operator notes. Read it first.
- `.env.example` when present — configuration contract and safe defaults. Never
  add real credentials.
- `src/config.ts` and `src/config-check.ts` — parsed runtime configuration and
  startup validation.
- `src/main.ts` — ingress or combined-process entry point.
- `src/worker-main.ts` when present — isolated Temporal worker entry point.
- `src/temporal/` or `src/invoice/` — workflows, activities, clients, contracts,
  and worker registration.
- `test/*.test.mjs` when present — isolated Node tests against compiled output.

### Deployment

- `deploy/cirqle-agents/` deploys Invoice Agent and CRM Agent as versioned
  releases with systemd and rollback.
- `deploy/stripe-payment-links-agent/` deploys Stripe ingress and worker.
- `deploy/customer-facing-agent/` deploys the combined customer-facing service.
- `deploy/team-messenger/` holds the shared `configure.sh`, the local Docker stand
  (`local/`) and the production stack on cirqle-vps-misc (`prod/`, deployed by
  hand with rsync and docker compose; no GitHub workflow), including the
  Respond.io adapter.
- `deploy/task-secretary-agent/` holds the Task Secretary systemd units; it is
  deployed by hand (see its README), with no GitHub workflow.
- `deploy/invoice-email-agent/` deploys Jeff's ingress, worker and scheduler
  into their own release root with systemd and rollback.
- Other `deploy/<agent>/` directories contain systemd units for their processes.
- `zoom-bot/` is @cirqle_zoom_bot (Python, Zoom links for staff), not an npm
  workspace. It runs with Docker Compose in `/opt/cirqle-zoom-bot` on
  cirqle-vps-misc and is deployed by hand (see its README); tests: `pytest`
  in `zoom-bot/`.

The production workflows are not passive CI:

- `.github/workflows/deploy-cirqle-agents.yml` runs on **every push to `main`**
  and on a weekly schedule. It checks the whole repository and deploys Invoice
  and CRM. It has no path filter, so even a docs-only push to `main` can start a
  production deployment.
- `.github/workflows/deploy-stripe-payment-links-agent.yml` is path-filtered and
  additionally gated by `STRIPE_PAYMENT_LINKS_DEPLOY_ENABLED=true`.
- `.github/workflows/deploy-customer-facing-agent.yml` is path-filtered and
  additionally gated by `CUSTOMER_FACING_DEPLOY_ENABLED=true`.
- `.github/workflows/deploy-invoice-email-agent.yml` is path-filtered and
  additionally gated by `JEFF_DEPLOY_ENABLED=true`. It deploys Jeff into its own
  release root `/opt/cirqle-agents/invoice-email`, separate from Invoice and CRM,
  and always writes its four `JEFF_*_ENABLED` flags as `false`: merging to `main`
  can ship Jeff's code but never turns on the mailbox, webhook or outbound mail.
  Turning those on stays an operator action on the box.

Never push, merge, dispatch a workflow, run a deploy script, restart a service,
or change a production rollout variable unless the user explicitly asks for
that operation. A request to edit code authorizes local edits and local checks,
not deployment.

## Coding Task Bootstrap

Treat this file as the repository map, not the full manual. Before any coding,
debugging, refactoring, or code review task, read all of:

- `ARCHITECTURE.md`
- `ETHOS.md`
- `docs/ENGINEERING.md`
- `docs/ENGINEERING_EXAMPLES.md`

Then read the target agent's `README.md`, `package.json`, `.env.example` when it
exists, entry point, and the exact modules involved in the requested behavior.
Search the repository for existing implementations before adding a new one.

## Core Engineering Principle

Choose the simplest solution that fully solves the task.

- Prefer clear, explicit code over clever abstractions.
- Make the smallest change that preserves correctness, tests, and error
  handling.
- Avoid adding layers, helpers, files, or indirection unless they clearly reduce
  overall complexity.
- Keep business-domain names and module paths specific and searchable.
- Do not refactor adjacent code, reformat unrelated files, or broaden behavior
  while making a small fix.

## Safety Invariants

Treat these as constraints unless the target agent documents a stricter rule:

1. **Authentication fails closed.** A registry, OAuth, signature, allowlist, or
   provider outage must not silently grant access.
2. **Ingress and worker secrets stay separated.** Do not give an ingress process
   model, bank, Stripe, HubSpot, or other provider credentials merely for
   convenience.
3. **Side effects are idempotent.** Preserve stable request IDs, operation IDs,
   intent/receipt records, and replay behavior. Never blindly retry an ambiguous
   external write.
4. **Temporal workflows stay deterministic.** Do I/O, environment reads, time,
   randomness, and provider calls in activities or injected boundaries, not in
   workflow code.
5. **Human control wins.** Do not weaken approval, takeover, review, identity,
   or finance boundaries to make an automated path easier.
6. **Model and tool output is untrusted.** Validate tool schemas, ground claims
   in allowed sources, and keep business authorization in deterministic code.
7. **Credentials never enter Git or logs.** Use `.env.example` placeholders,
   deployment secrets, and secret-name indirection where the agent supports it.
8. **External contracts are explicit.** If a tool schema, OAuth scope, callback,
   database table, or content snapshot changes, update every local contract and
   test that owns that boundary; coordinate sibling-repository changes instead
   of assuming them.

## Where to Make a Small Change

- Prompt, tool choice, or agent behavior: start at the target `*-agent.ts`,
  turn/responder module, or capability module; keep authorization outside model
  instructions.
- Telegram or webhook intake: start at `telegram-bot.ts`, webhook modules,
  `main.ts`, and the application layer that submits to Temporal.
- Durable state, ordering, retry, or cancellation: inspect the complete target
  workflow, activities, workflow client, contracts, and worker registration.
- External MCP or provider call: inspect the local client/gateway, startup
  preflight, schema validation, timeout, idempotency, and ambiguous-result path.
- Configuration: change `config.ts`, `config-check.ts`, `.env.example`, README,
  workflow variables/secrets, and systemd environment wiring only when each is
  genuinely part of the same configuration contract.
- Customer-facing copy or knowledge: first determine ownership. Published Agent
  Content belongs to Learning Center, while safety and authorization policy
  belongs in this repository.
- Deployment behavior: inspect the workflow, deploy script, all affected systemd
  units, health checks, release layout, and rollback as one system.

## Local Change Workflow

1. Confirm the target workspace and user-visible outcome.
2. Read the required root documents and target workspace documentation.
3. Trace the current path end to end before editing: ingress -> workflow ->
   activity/provider -> receipt/delivery.
4. Reuse the existing contract and pattern. Add a new abstraction only when the
   existing design cannot express the requirement clearly.
5. Make the narrowest complete edit and add or update isolated tests for changed
   behavior.
6. Run the smallest relevant check first, then broader checks in proportion to
   blast radius.
7. Review `git diff` for unrelated edits, leaked values, stale documentation,
   and accidental deployment changes.
8. Report what changed, exact checks run, anything not verified, and whether any
   operational action is still required. Do not push or deploy by default.

## Commands and Verification

Use Node.js 24 and npm workspaces. From the repository root:

```sh
npm ci --ignore-scripts
npm run check:<workspace>
npm run build:<workspace>
npm run check:knip
npm run check:all
```

Available root workspace suffixes are:

- `orchestration`
- `telegram`
- `mcp-access-registry`
- `invoice-agent`
- `invoice-email-agent`
- `crm-agent`
- `stripe-payment-links-agent`
- `customer-facing-agent`
- `task-secretary-agent`
- `team-messenger-relay-bot`

Run isolated tests when the workspace has them:

```sh
npm test --workspace @cirqle/invoice-agent
npm test --workspace @cirqle/crm-agent
npm test --workspace @cirqle/stripe-payment-links-agent
npm test --workspace @cirqle/customer-facing-agent
npm test --workspace @cirqle/task-secretary-agent
npm test --workspace @cirqle/team-messenger-relay-bot
```

Important details:

- `check:invoice-agent`, `check:invoice-email-agent`, `check:stripe-payment-links-agent`, and
  `check:customer-facing-agent` already include their tests.
- `check:crm-agent` does not run CRM tests; run the explicit CRM test command for
  behavior changes.
- Invoice Email includes isolated adapter contract tests. Run its check and
  config check as applicable; the check also builds and runs those tests.
- Tests must not require live PostgreSQL, Telegram, Temporal, GBrain, Gmail,
  Respond.io, HubSpot, Stripe MCP, Stripe API, or banking providers.
- Run `npm run check:knip` when files, exports, dependencies, entry points, or
  package scripts change.
- Run `npm run check:all` before handoff when the change can affect shared code,
  repository configuration, or more than one workspace.

Configuration checks require a build and may require the documented example
environment. Follow the target README rather than inventing credentials or
connecting to production.

## OpenSpec Workflow

OpenSpec workspace state is intentionally ignored through `.openspec/` so local
proposal and spec artifacts do not clutter the repository. When a task should
follow the OpenSpec flow, initialize it locally with `openspec init` and keep
the generated OpenSpec state out of Git.
