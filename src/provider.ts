import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'

// An existing ledger entry the model reconciles against (no status — the worker recomputes status
// itself and never trusts the model for it).
export interface ExistingLedgerEntry {
  entryId: string
  topic: string
  answer: string | null
}

export interface ReconcileItem {
  category: string
  text: string
}

export interface ReconcileInput {
  contextName: string
  domain: string
  existingLedger: ExistingLedgerEntry[]
  keptItems: ReconcileItem[]
}

// One reconciled entry as the model proposes it. `matchEntryId` ties it back to an existing entry
// (an update) or is null (a new topic). `supportedByNewSource` says whether *this* source
// contributed to or changed the entry — the worker uses it to append `sourceRefs` and to flip a
// previously-confirmed entry to `needs_review` (D-148). Status/origin are computed by the worker,
// not taken from the model.
export interface ReconciledEntry {
  matchEntryId: string | null
  topic: string
  answer: string | null
  confidence: number
  supportedByNewSource: boolean
}

export interface ReconcileResult {
  entries: ReconciledEntry[]
}

// Provider interface (D-032, mirrors the summarization/chat workers) — swap model/vendor without
// rewriting the worker.
export interface LedgerProvider {
  reconcile(input: ReconcileInput): Promise<ReconcileResult>
}

// Permissive schema for Claude's raw JSON — strict shaping (status, sourceRefs, id resolution) is
// applied in reconcile.ts, never trusted from the model.
const RawResponseSchema = z.object({
  entries: z
    .array(
      z.object({
        matchEntryId: z.string().nullish(),
        topic: z.string().min(1),
        answer: z.string().nullish(),
        confidence: z.number().min(0).max(1).default(0.5),
        supportedByNewSource: z.boolean().default(true),
      }),
    )
    .default([]),
})

// Stable, cacheable instruction prefix (D-139 mandatory prompt caching): identical across every
// reconciliation job, so marking it `cache_control: ephemeral` turns the recurring instruction cost
// into a ~0.1x cache read. The per-job data (existing ledger + new items) rides in the user message.
const RECONCILE_INSTRUCTIONS = `You maintain a Context's Decision Ledger: a curated, deduplicated roll-up of the key decisions and open questions for a project, distinct from raw per-source notes.

You are given the Context's CURRENT LEDGER and NEW ITEMS just extracted from one newly-reviewed source. Reconcile them into the ledger's next state.

Rules:
- Merge and DEDUPLICATE. If a new item answers or refines an existing ledger topic, reconcile it INTO that entry (reuse its matchEntryId) rather than adding a duplicate.
- Keep every existing entry unless a new item clearly supersedes or answers it. Preserve existing entries you are not changing (echo them back with their matchEntryId, unchanged, supportedByNewSource=false).
- A topic that is discussed but NOT resolved is an open question — return it with answer=null.
- Set supportedByNewSource=true only for entries the NEW items contributed to or changed; false for untouched existing entries.
- confidence is your 0..1 confidence in the answer (not the topic). Use a low value when the source is ambiguous.

Return ONLY a JSON object (no markdown, no prose) with this exact shape:
{
  "entries": [
    { "matchEntryId": "<existing entryId or null>", "topic": "<short decision topic>", "answer": "<the decision/answer, or null if unresolved>", "confidence": 0.0, "supportedByNewSource": true }
  ]
}`

function buildUserMessage(input: ReconcileInput): string {
  const ledgerBlock =
    input.existingLedger.length === 0
      ? '(empty — this is the first reconciliation for this Context)'
      : input.existingLedger
          .map(
            (e) =>
              `- entryId="${e.entryId}" topic="${e.topic}" answer=${
                e.answer === null ? 'null' : `"${e.answer}"`
              }`,
          )
          .join('\n')

  const itemsBlock =
    input.keptItems.length === 0
      ? '(none)'
      : input.keptItems.map((i) => `- [${i.category}] ${i.text}`).join('\n')

  return `CONTEXT: "${input.contextName}" (domain: ${input.domain})

CURRENT LEDGER:
${ledgerBlock}

NEW ITEMS (kept from the just-reviewed source):
${itemsBlock}`
}

export class ClaudeProvider implements LedgerProvider {
  private readonly client: Anthropic
  private readonly model: string

  constructor(apiKey: string, model: string) {
    this.client = new Anthropic({ apiKey })
    this.model = model
  }

  async reconcile(input: ReconcileInput): Promise<ReconcileResult> {
    const message = await this.client.messages.create({
      model: this.model,
      max_tokens: 4096,
      // cache_control breakpoint (D-139): the instruction block is the large stable prefix reused
      // across every reconciliation job — only the per-job ledger/items after it are uncached.
      system: [{ type: 'text', text: RECONCILE_INSTRUCTIONS, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: buildUserMessage(input) }],
    })

    const text = message.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('')

    const raw = RawResponseSchema.parse(JSON.parse(text))
    return {
      entries: raw.entries.map((e) => ({
        matchEntryId: e.matchEntryId ?? null,
        topic: e.topic,
        answer: e.answer ?? null,
        confidence: e.confidence,
        supportedByNewSource: e.supportedByNewSource,
      })),
    }
  }
}
