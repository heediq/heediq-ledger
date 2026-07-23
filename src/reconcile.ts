import {
  DecisionLedgerEntrySchema,
  LEDGER_REVIEW_CONFIDENCE_THRESHOLD,
  type DecisionLedgerEntry,
  type LedgerEntryStatus,
} from '@heediq/shared'
import type { ReconciledEntry } from './provider.js'

export interface ReconcileArgs {
  contextId: string
  sourceId: string
  modelEntries: ReconciledEntry[]
  existingEntries: DecisionLedgerEntry[]
  now: string
  newEntryId: () => string
}

// Computes an entry's status from its effective answer + confidence (D-136). Never taken from the
// model — this is the quality gate the whole ledger relies on.
function computeStatus(answer: string | null, confidence: number): LedgerEntryStatus {
  if (answer === null) return 'open'
  if (confidence < LEDGER_REVIEW_CONFIDENCE_THRESHOLD) return 'needs_review'
  return 'confirmed'
}

function unionSourceRef(refs: string[], sourceId: string): string[] {
  return refs.includes(sourceId) ? refs : [...refs, sourceId]
}

// Turns the model's proposed reconciliation into the concrete `DecisionLedgerEntry`s to persist
// (D-148). Invariants the model is NOT trusted to hold, enforced here:
//   - status is always recomputed from answer/confidence (D-136 threshold 0.5).
//   - a matchEntryId only counts if it names a real existing entry; otherwise it's a new entry.
//   - a user-authored decision (origin user/chat_prompted with a non-null answer) is NEVER
//     overwritten by auto reconciliation — its answer/status/confidence/origin are preserved; only
//     `sourceRefs` grows.
//   - a previously-`confirmed` entry whose answer this source actually changes flips to
//     `needs_review` (D-148), so the reviewer re-confirms rather than silently accepting a shift.
//   - sourceRefs gains this sourceId only when the source supported/changed the entry.
//
// Entries the model omits are intentionally left as-is (not returned here) — reconciliation updates
// and adds, never deletes; explicit removal is a user action (the API DELETE route).
export function reconcileEntries(args: ReconcileArgs): DecisionLedgerEntry[] {
  const { contextId, sourceId, modelEntries, existingEntries, now, newEntryId } = args
  const existingById = new Map(existingEntries.map((e) => [e.entryId, e]))

  return modelEntries.map((m) => {
    const existing = m.matchEntryId ? existingById.get(m.matchEntryId) : undefined
    const supported = m.supportedByNewSource

    // Preserve a human decision: auto reconciliation may add provenance but never rewrites the answer.
    const userAuthored =
      existing !== undefined &&
      (existing.origin === 'user' || existing.origin === 'chat_prompted') &&
      existing.answer !== null

    if (existing && userAuthored) {
      const entry: DecisionLedgerEntry = {
        entryId: existing.entryId,
        contextId,
        topic: existing.topic,
        answer: existing.answer,
        status: existing.status,
        confidence: existing.confidence,
        origin: existing.origin,
        sourceRefs: supported ? unionSourceRef(existing.sourceRefs, sourceId) : existing.sourceRefs,
        createdAt: existing.createdAt,
        updatedAt: supported ? now : existing.updatedAt,
      }
      return DecisionLedgerEntrySchema.parse(entry)
    }

    const answer = m.answer
    const confidence = m.confidence
    let status = computeStatus(answer, confidence)

    // D-148 flip: this source changed a decision that was previously confirmed → re-review.
    if (
      existing &&
      existing.status === 'confirmed' &&
      supported &&
      answer !== null &&
      answer !== existing.answer
    ) {
      status = 'needs_review'
    }

    const sourceRefs = supported
      ? unionSourceRef(existing?.sourceRefs ?? [], sourceId)
      : (existing?.sourceRefs ?? [])

    const entry: DecisionLedgerEntry = {
      entryId: existing?.entryId ?? newEntryId(),
      contextId,
      topic: m.topic,
      answer,
      status,
      confidence,
      origin: 'auto',
      sourceRefs,
      createdAt: existing?.createdAt ?? now,
      updatedAt: existing && !supported ? existing.updatedAt : now,
    }
    return DecisionLedgerEntrySchema.parse(entry)
  })
}
