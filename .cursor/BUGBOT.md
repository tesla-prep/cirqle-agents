# Bugbot review bar

Review pull requests for **real correctness bugs only**. Do not post style nits, taste preferences, speculative hardening, or maintainability essays.

## Output

- Post **inline comments** only for real findings (concrete breakages, security/authz holes, wire-format regressions, idempotency/retry bricks, evidence-gate failures).
- Post **one short summary**.
- Use `REQUEST_CHANGES` when a finding blocks correct production behavior; otherwise leave a clean summary with no inline comments.
- Prefer one or two high-confidence blockers over a laundry list.

## What to flag

Flag issues that would break users, callers, or durable state on a reachable path:

- Wrong or leaked wire DTO fields (e.g. spreading identity types into bodies that must stay flat)
- Authz / actor binding gaps (spoofable `actorId` / `clientId` / `producer`, unbound ownership checks)
- Non-idempotent IDs or missing recover/find paths that brick retries after partial success
- Evidence gates that accept prose as success, or skip required tool evidence
- Contract / schema drift that silently accepts invalid tool I/O (when the code claims fail-closed)
- Race or ordering bugs that corrupt in-flight runs, sessions, or clarification state on the happy path
- Secrets, tokens, or PII logged or returned to callers

Name the file, function, and failure mode. Tie the finding to what the caller or user experiences.

## What to leave alone

Do not comment on:

- Formatting, naming taste, comment wording, or “could be cleaner” refactors
- Design preferences when behavior matches the stated README/spec
- Hardening-only concerns that need sustained abuse or exotic config to matter
- Missing tests when the change is otherwise correct (unless the PR claims coverage it does not have)
- Pre-existing issues outside the diff unless the PR reintroduces or widens them
- Documentation tone, runbook completeness, or DX footguns that do not break the shipped path

## Repo context

This repo ships agent services under `code/*` (Invoice Agent, CRM Update Agent, orchestration). Recurring high-signal areas:

- MCP ingress/egress: OAuth client binding, scopes, resource indicators, per-request Streamable HTTP lifecycle
- Telegram ingress: allowlists, media/caption handling, clarification or run-state continuity
- Model tool loops: `stopAtToolNames`, parsed tool evidence vs model prose, allowlisted MCP tools only
- Durable runs (Temporal / run state): revision binding, cancel/reject, retry after partial side effects

Match existing agent patterns before treating a shared pattern as a new bug.
