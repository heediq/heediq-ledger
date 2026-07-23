# heediq-ledger

## Purpose

Node.js Lambda worker that reconciles a Context's **Decision Ledger** (D-136) at review time
(D-148). When a Source's extraction review is approved, `heediq-api` commits the kept ExtractedItems
and enqueues a job; this worker loads the Context's current ledger plus that Source's kept items,
makes **one prompt-cached Claude call** to merge/dedupe them into the ledger's next state, computes
each entry's status itself (never trusting the model), persists the result, and pushes a
`ledger_ready` WS event. Reconciliation only ever **adds or updates** entries — it never deletes
(explicit removal is a user action via the API DELETE route). Deployed by CI
(`aws lambda update-function-code`) — infra shell is `heediq-infra`'s `LedgerStack`.

## Key Files

- `src/handler.ts` — SQS handler entry point; orchestrates load context/ledger/items → reconcile →
  persist → push `ledger_ready`
- `src/lambda.ts` — Lambda entrypoint re-export
- `src/config.ts` — loads runtime config; fetches Claude API key from Secrets Manager at cold start
- `src/loader.ts` — `loadContext` (Get + org-ownership guard), `loadExistingLedger` (all entries for
  the contextId), `loadKeptItems` (this Source's `status='kept'` items → `{ category, text }[]`)
- `src/provider.ts` — `LedgerProvider` interface + `ClaudeProvider.reconcile` (D-032, mirrors the
  chat/summarization workers); a permissive `RawResponseSchema` parses the model's JSON — all strict
  shaping happens in `reconcile.ts`, never trusted from the model
- `src/reconcile.ts` — **pure** `reconcileEntries`: the trust boundary. Recomputes status from
  answer/confidence, resolves matchEntryId against real entries, protects user-authored answers,
  flips a changed-confirmed entry to `needs_review`, and unions `sourceRefs`
- `src/writer.ts` — `persistEntries` (BatchWrite upserts, chunked at 25)
- `src/wsPush.ts` — standalone `pushToOrg` (by-org GSI query + `PostToConnection`, prunes stale
  connections on `GoneException`) — this worker's own WS-push, not a shared import
- `.github/workflows/ci.yml` — PR gate: typecheck + unit tests
- `.github/workflows/deploy.yml` — push gate: test → esbuild bundle → `lambda update-function-code`
  per environment

## Data Flow

```
SQS heediq-ledger (batchSize=1)
  │  LedgerJobMessage { jobId, contextId, sourceId, orgId, tier }
  ▼
Lambda handler
  ├── loadContext(contextId, orgId)     → heediq-contexts (Get); asserts context.orgId === orgId
  │                                        (D-021 isolation — the ledger table carries no orgId)
  ├── loadExistingLedger(contextId)     → heediq-decision-ledger (Query by contextId, all statuses)
  ├── loadKeptItems(sourceId, orgId)    → heediq-extracted-items (Query by sourceId, status='kept')
  │       (the three loads run in parallel via Promise.all)
  ├── ClaudeProvider.reconcile({ contextName, domain, existingLedger, keptItems })
  │       system = [{ text: RECONCILE_INSTRUCTIONS, cache_control: 'ephemeral' }]  (D-139)
  │       free: claude-haiku-4-5-20251001 · paid: claude-sonnet-4-6 (D-139)
  │       → permissive JSON: entries[] { matchEntryId, topic, answer, confidence, supportedByNewSource }
  ├── reconcileEntries({ modelEntries, existingEntries, sourceId, now, newEntryId })  ← PURE
  │       status = open (answer null) | needs_review (conf < 0.5) | confirmed
  │       matchEntryId resolved against real entries; user answers preserved; confirmed→needs_review
  │       flip on change; sourceRefs unioned when supportedByNewSource
  ├── persistEntries(entries)           → heediq-decision-ledger (BatchWrite PutRequest upserts)
  └── pushToOrg(orgId, ledger_ready { contextId, sourceId, entryCount })
      (on error: log ids only (D-093); rethrow so SQS retries → DLQ after maxReceiveCount. There is
       no ledger_failed event — D-148 defines only ledger_ready; a stalled job leaves the prior ledger.)
```

## Contracts

### SQS message — LedgerJobMessage (`@heediq/shared`)

| Field | Type | Notes |
|---|---|---|
| `jobId` | UUID | Correlation id for logs, not a table key |
| `contextId` | UUID | Key attribute of `heediq-contexts` and `heediq-decision-ledger` |
| `sourceId` | UUID | Key attribute of `heediq-extracted-items`; also the `sourceRefs` value stamped on entries |
| `orgId` | UUID | Ownership guard against the Context; WS-push scope (`ledger_ready` is org-scoped) |
| `tier` | `'free' \| 'paid'` | Selects Claude model: free → Haiku, paid → Sonnet (D-139) |

### DynamoDB reads & writes

- `heediq-contexts` (R): `Key: { contextId }` — Context name/domain for the prompt; org-ownership guard
- `heediq-extracted-items` (R, by `sourceId` PK): items with `status='kept'` only
- `heediq-decision-ledger` (RW, PK=`contextId` SK=`entryId`): reads all entries, writes reconciled ones
- `heediq-ws-connections` (RW, via `by-org` GSI): reads connections to push to; deletes stale rows

### Environment variables (CDK-injected, D-038)

| Var | Source |
|---|---|
| `CONTEXTS_TABLE_NAME` | DynamoDB table name (CDK-injected) |
| `EXTRACTED_ITEMS_TABLE_NAME` | DynamoDB table name (CDK-injected) |
| `DECISION_LEDGER_TABLE_NAME` | DynamoDB table name (CDK-injected) |
| `WS_CONNECTIONS_TABLE_NAME` | DynamoDB table name (CDK-injected) — this worker's own WS-push needs it directly; `grantPush()` only grants IAM, not this var |
| `WS_MANAGEMENT_ENDPOINT` | API Gateway Management API endpoint (CDK-injected) |
| `CLAUDE_SECRET_NAME` | Hardcoded by CDK (`/heediq/ledger/anthropic-api-key`) |
| `AWS_REGION` | Injected automatically by Lambda runtime (defaults to `eu-west-1` locally) |

Claude API key is fetched from Secrets Manager at cold start — never passed as an env var in
plaintext (D-038).

### IAM grants (from `LedgerStack`)

- `heediq-contexts`: Read
- `heediq-extracted-items`: Read
- `heediq-decision-ledger`: ReadWrite
- `heediq-ws-connections` (+ `by-org` GSI): ReadWrite, plus `execute-api:ManageConnections` on the WS API stage (`grantPush()`)
- Secrets Manager: `GetSecretValue` on `/heediq/ledger/*`

## Dependencies

- **Upstream**: `heediq-infra/LedgerStack` (SQS queue + DLQ, Lambda shell, IAM grants, env vars) —
  must be deployed first
- **Upstream**: `heediq-api`'s review-approval route — commits kept ExtractedItems and enqueues the
  job this worker consumes (6d)
- **Downstream**: nothing — `ledger_ready` is consumed directly by the frontend over the existing WS
  connection (D-109); the frontend refetches the ledger and filters by `contextId`
- **Shared**: `@heediq/shared` (`LedgerJobMessage`, `Context`/`DecisionLedgerEntry` schemas,
  `LEDGER_REVIEW_CONFIDENCE_THRESHOLD`, WS event contracts) — pinned to `^0.15.4`. Renovate (D-048)
  keeps this pin current; bump only when a published change is actually consumed here.

## Testing

```bash
pnpm install
pnpm run test:pre-pr   # typecheck + unit tests
pnpm run test          # unit tests only
```

Tests mock at the module boundary (`config`, `loader`, `provider`, `writer`, `wsPush`), matching the
chat/summarization workers' convention — `handler.test.ts` verifies orchestration order and that
`ledger_ready` carries the persisted entry count, not DynamoDB internals. `reconcile.test.ts` is the
densest suite because `reconcile.ts` is the pure trust boundary: status computation, matchEntryId
resolution, user-answer preservation, the confirmed→needs_review flip, and sourceRefs union are all
exercised directly with no mocks. `provider.test.ts` mocks `@anthropic-ai/sdk` to assert JSON parsing
+ the `cache_control` breakpoint; `loader.test.ts` covers the org-isolation guards.

## Gotchas & Constraints

- **The model is never trusted for status, origin, id resolution, or provenance.** `provider.ts`
  only parses permissive JSON; every ledger invariant — `status` (D-136 threshold 0.5), whether a
  `matchEntryId` names a real entry, whether a user answer is protected, whether `sourceRefs` grows —
  is computed in the **pure** `reconcile.ts`. Any logic that starts trusting a model-supplied status
  or entryId is a correctness/isolation bug.
- **User-authored answers are immutable to auto reconciliation.** An entry with `origin`
  `user`/`chat_prompted` and a non-null answer keeps its answer/status/confidence/origin; only
  `sourceRefs`/`updatedAt` may change. A `user` entry with a *null* answer has nothing to protect and
  is reconciled normally.
- **confirmed → needs_review flip (D-148).** When this Source changes the answer of a previously
  `confirmed` entry, status flips to `needs_review` so the reviewer re-confirms rather than silently
  accepting a shift. An unchanged answer is idempotent (no flip, no `updatedAt` churn).
- **Reconciliation never deletes.** Entries the model omits are left untouched (not returned). The
  writer upserts; removal is an explicit user action on the API DELETE route (6d).
- **This worker pushes WS directly, org-scoped.** `wsPush.ts` here is a standalone `pushToOrg` — a
  deliberate duplicate of `heediq-api`'s equivalent, not extracted into `@heediq/shared` because
  D-109 keeps that package free of AWS SDK deps (the frontend depends on it too). The D-148 job
  carries `orgId`, not the reviewer's userId, so `ledger_ready` fans out to the org and the frontend
  filters by `contextId`. The payload is opaque UUIDs + a count (no ledger content), so a member
  without access to a personal Context simply ignores an event they can't act on — no D-021 exposure.
- **Claude API key fetched at cold start** — any Secrets Manager error on init fails all warm
  invocations until the next cold start.
- **Module-level client caching** — `handler.ts` caches DynamoDB, API Gateway Management, and table
  names at module level via `getClients()`; a new `ClaudeProvider` is constructed per invocation
  since its model depends on the job's `tier`. Tests mock at the module boundary to avoid state leak.
- **Mandatory prompt caching (D-139)** — the `cache_control: 'ephemeral'` breakpoint MUST sit on the
  stable `RECONCILE_INSTRUCTIONS` block in `system`; the per-job ledger/items ride in the user
  message. Interleaving per-job content before that breakpoint defeats caching and multiplies cost.
- **`@heediq/shared` install:** CI uses `NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}` to pull from
  GitHub Packages. Local dev requires a GitHub PAT with `read:packages` scope set as
  `NODE_AUTH_TOKEN` — add `//npm.pkg.github.com/:_authToken=<PAT>` to `~/.npmrc` or export the var
  before running `pnpm install`.
- **Structured logging (D-085/D-093):** logs via `@heediq/shared`'s `createLogger('heediq-ledger')` —
  structured JSON correlated by `contextId`/`sourceId`/`jobId`. Ledger **topics/answers are never
  logged** (D-093 PII rule) — only ids, stage, and error text. Raw `console.log`/`console.error` is
  disallowed (D-093).
