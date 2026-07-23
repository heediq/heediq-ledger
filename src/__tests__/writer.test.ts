import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { DecisionLedgerEntry } from '@heediq/shared'
import { persistEntries } from '../writer.js'

const contextId = '00000000-0000-0000-0000-0000000000c1'
const now = '2026-07-23T12:00:00.000Z'

function entry(n: number): DecisionLedgerEntry {
  return {
    entryId: `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`,
    contextId,
    topic: `Topic ${n}`,
    answer: 'x',
    status: 'confirmed',
    confidence: 0.9,
    origin: 'auto',
    sourceRefs: [],
    createdAt: now,
    updatedAt: now,
  }
}

function makeDynamoMock() {
  return { send: vi.fn().mockResolvedValue({}) } as any
}

beforeEach(() => vi.clearAllMocks())

describe('persistEntries', () => {
  it('writes all entries in a single BatchWrite when under the 25-item limit', async () => {
    const dynamodb = makeDynamoMock()
    await persistEntries([entry(1), entry(2)], dynamodb, 'heediq-decision-ledger')

    expect(dynamodb.send).toHaveBeenCalledTimes(1)
    expect(dynamodb.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          RequestItems: {
            'heediq-decision-ledger': [
              { PutRequest: { Item: expect.objectContaining({ topic: 'Topic 1' }) } },
              { PutRequest: { Item: expect.objectContaining({ topic: 'Topic 2' }) } },
            ],
          },
        }),
      }),
    )
  })

  it('chunks into batches of 25 (26 entries → 2 BatchWrite calls)', async () => {
    const dynamodb = makeDynamoMock()
    const entries = Array.from({ length: 26 }, (_, i) => entry(i + 1))
    await persistEntries(entries, dynamodb, 'heediq-decision-ledger')
    expect(dynamodb.send).toHaveBeenCalledTimes(2)
  })

  it('does nothing when there are no entries', async () => {
    const dynamodb = makeDynamoMock()
    await persistEntries([], dynamodb, 'heediq-decision-ledger')
    expect(dynamodb.send).not.toHaveBeenCalled()
  })
})
