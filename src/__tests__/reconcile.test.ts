import { describe, it, expect } from 'vitest'
import type { DecisionLedgerEntry } from '@heediq/shared'
import { reconcileEntries } from '../reconcile.js'
import type { ReconciledEntry } from '../provider.js'

const contextId = '00000000-0000-0000-0000-0000000000c1'
const sourceId = '00000000-0000-0000-0000-0000000000f1'
const otherSource = '00000000-0000-0000-0000-0000000000f2'
const existingId = '00000000-0000-0000-0000-0000000000e1'
const now = '2026-07-23T12:00:00.000Z'
const earlier = '2026-07-01T00:00:00.000Z'

let idCounter = 0
const newEntryId = () => `00000000-0000-0000-0000-00000000${String(++idCounter).padStart(4, '0')}`

function run(modelEntries: ReconciledEntry[], existingEntries: DecisionLedgerEntry[] = []) {
  idCounter = 0
  return reconcileEntries({ contextId, sourceId, modelEntries, existingEntries, now, newEntryId })
}

const existing = (over: Partial<DecisionLedgerEntry> = {}): DecisionLedgerEntry => ({
  entryId: existingId,
  contextId,
  topic: 'Auth provider',
  answer: 'Cognito',
  status: 'confirmed',
  confidence: 0.9,
  origin: 'auto',
  sourceRefs: [otherSource],
  createdAt: earlier,
  updatedAt: earlier,
  ...over,
})

describe('reconcileEntries — new entries', () => {
  it('creates a confirmed entry for a high-confidence answer and stamps this source', () => {
    const [entry] = run([
      { matchEntryId: null, topic: 'DB choice', answer: 'DynamoDB', confidence: 0.9, supportedByNewSource: true },
    ])
    expect(entry).toMatchObject({
      contextId, topic: 'DB choice', answer: 'DynamoDB', status: 'confirmed',
      origin: 'auto', sourceRefs: [sourceId], createdAt: now, updatedAt: now,
    })
    expect(entry.entryId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('flags needs_review when confidence is below the 0.5 threshold', () => {
    const [entry] = run([
      { matchEntryId: null, topic: 'Region', answer: 'eu-west-1', confidence: 0.4, supportedByNewSource: true },
    ])
    expect(entry.status).toBe('needs_review')
  })

  it('marks an unanswered topic open regardless of confidence', () => {
    const [entry] = run([
      { matchEntryId: null, topic: 'Rollout date', answer: null, confidence: 0.95, supportedByNewSource: true },
    ])
    expect(entry).toMatchObject({ status: 'open', answer: null })
  })

  it('treats a hallucinated matchEntryId (no such existing entry) as a new entry', () => {
    const [entry] = run([
      { matchEntryId: 'does-not-exist', topic: 'New topic', answer: 'X', confidence: 0.8, supportedByNewSource: true },
    ])
    expect(entry.entryId).not.toBe('does-not-exist')
    expect(entry.createdAt).toBe(now)
  })
})

describe('reconcileEntries — updating existing entries', () => {
  it('reuses the entryId + createdAt and unions the new sourceRef when a source refines an entry', () => {
    const [entry] = run(
      [{ matchEntryId: existingId, topic: 'Auth provider', answer: 'Cognito + Google', confidence: 0.9, supportedByNewSource: true }],
      [existing()],
    )
    expect(entry).toMatchObject({
      entryId: existingId,
      answer: 'Cognito + Google',
      createdAt: earlier,
      updatedAt: now,
      sourceRefs: [otherSource, sourceId],
    })
  })

  it('flips a previously-confirmed entry to needs_review when this source changes its answer', () => {
    const [entry] = run(
      [{ matchEntryId: existingId, topic: 'Auth provider', answer: 'Auth0', confidence: 0.9, supportedByNewSource: true }],
      [existing({ status: 'confirmed' })],
    )
    expect(entry.status).toBe('needs_review')
  })

  it('does not flip when the answer is unchanged (idempotent re-reconciliation)', () => {
    const [entry] = run(
      [{ matchEntryId: existingId, topic: 'Auth provider', answer: 'Cognito', confidence: 0.9, supportedByNewSource: true }],
      [existing({ status: 'confirmed' })],
    )
    expect(entry.status).toBe('confirmed')
  })

  it('leaves an untouched existing entry unchanged (echoed back, not this source, no updatedAt churn)', () => {
    const [entry] = run(
      [{ matchEntryId: existingId, topic: 'Auth provider', answer: 'Cognito', confidence: 0.9, supportedByNewSource: false }],
      [existing()],
    )
    expect(entry).toMatchObject({ updatedAt: earlier, sourceRefs: [otherSource] })
  })
})

describe('reconcileEntries — user-authored answers are never overwritten', () => {
  it('preserves a user answer/status/origin but still grows sourceRefs', () => {
    const [entry] = run(
      [{ matchEntryId: existingId, topic: 'Auth provider', answer: 'auto-guessed', confidence: 0.9, supportedByNewSource: true }],
      [existing({ origin: 'user', answer: 'Manually decided: Okta', status: 'confirmed' })],
    )
    expect(entry).toMatchObject({
      answer: 'Manually decided: Okta',
      origin: 'user',
      status: 'confirmed',
      sourceRefs: [otherSource, sourceId],
      updatedAt: now,
    })
  })

  it('does not overwrite a chat_prompted answer', () => {
    const [entry] = run(
      [{ matchEntryId: existingId, topic: 'Auth provider', answer: 'auto', confidence: 0.9, supportedByNewSource: false }],
      [existing({ origin: 'chat_prompted', answer: 'From chat: SSO required', status: 'needs_review' })],
    )
    expect(entry).toMatchObject({ answer: 'From chat: SSO required', origin: 'chat_prompted', status: 'needs_review' })
  })

  it('still applies auto reconciliation when a user entry has a null answer (nothing to protect)', () => {
    const [entry] = run(
      [{ matchEntryId: existingId, topic: 'Auth provider', answer: 'Cognito', confidence: 0.9, supportedByNewSource: true }],
      [existing({ origin: 'user', answer: null, status: 'open' })],
    )
    expect(entry).toMatchObject({ answer: 'Cognito', status: 'confirmed', origin: 'auto' })
  })
})

describe('reconcileEntries — output validity', () => {
  it('returns only the entries the model emitted (omitted existing entries are left untouched, never deleted)', () => {
    const result = run(
      [{ matchEntryId: null, topic: 'Only this', answer: 'x', confidence: 0.9, supportedByNewSource: true }],
      [existing(), existing({ entryId: '00000000-0000-0000-0000-0000000000e2', topic: 'Untouched' })],
    )
    expect(result).toHaveLength(1)
    expect(result[0].topic).toBe('Only this')
  })
})
