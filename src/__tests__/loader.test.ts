import { describe, it, expect, vi, beforeEach } from 'vitest'
import { loadContext, loadExistingLedger, loadKeptItems } from '../loader.js'

const contextId = '00000000-0000-0000-0000-0000000000c1'
const orgId = '00000000-0000-0000-0000-0000000000a1'
const otherOrg = '00000000-0000-0000-0000-0000000000a2'
const sourceId = '00000000-0000-0000-0000-0000000000f1'
const userId = '00000000-0000-0000-0000-0000000000b1'
const now = '2026-07-23T12:00:00.000Z'

function makeContext(over: Record<string, unknown> = {}) {
  return {
    contextId,
    orgId,
    userId,
    name: 'Project Apollo',
    domain: 'work',
    visibility: 'org',
    status: 'active',
    createdAt: now,
    updatedAt: now,
    ...over,
  }
}

function makeLedgerEntry(over: Record<string, unknown> = {}) {
  return {
    entryId: '00000000-0000-0000-0000-0000000000e1',
    contextId,
    topic: 'Auth provider',
    answer: 'Cognito',
    status: 'confirmed',
    confidence: 0.9,
    origin: 'auto',
    sourceRefs: [sourceId],
    createdAt: now,
    updatedAt: now,
    ...over,
  }
}

function makeDynamoMock() {
  return { send: vi.fn() } as any
}

beforeEach(() => vi.clearAllMocks())

describe('loadContext', () => {
  it('returns the context when the job org owns it', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send.mockResolvedValueOnce({ Item: makeContext() })

    const context = await loadContext(contextId, orgId, 'heediq-contexts', dynamodb)

    expect(context.contextId).toBe(contextId)
    expect(dynamodb.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ TableName: 'heediq-contexts', Key: { contextId } }),
      }),
    )
  })

  it('throws when the context does not exist', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send.mockResolvedValueOnce({})
    await expect(loadContext(contextId, orgId, 'heediq-contexts', dynamodb)).rejects.toThrow('not found')
  })

  it('throws when the context belongs to another org (D-021 isolation guard)', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send.mockResolvedValueOnce({ Item: makeContext({ orgId: otherOrg }) })
    await expect(loadContext(contextId, orgId, 'heediq-contexts', dynamodb)).rejects.toThrow('not owned by org')
  })
})

describe('loadExistingLedger', () => {
  it('queries by contextId and parses every entry', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send.mockResolvedValueOnce({ Items: [makeLedgerEntry(), makeLedgerEntry({ entryId: '00000000-0000-0000-0000-0000000000e2', topic: 'DB' })] })

    const entries = await loadExistingLedger(contextId, 'heediq-decision-ledger', dynamodb)

    expect(entries).toHaveLength(2)
    expect(dynamodb.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          TableName: 'heediq-decision-ledger',
          KeyConditionExpression: 'contextId = :cid',
          ExpressionAttributeValues: { ':cid': contextId },
        }),
      }),
    )
  })

  it('follows pagination until LastEvaluatedKey is exhausted', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send
      .mockResolvedValueOnce({ Items: [makeLedgerEntry()], LastEvaluatedKey: { contextId, entryId: 'x' } })
      .mockResolvedValueOnce({ Items: [makeLedgerEntry({ entryId: '00000000-0000-0000-0000-0000000000e2' })] })

    const entries = await loadExistingLedger(contextId, 'heediq-decision-ledger', dynamodb)

    expect(entries).toHaveLength(2)
    expect(dynamodb.send).toHaveBeenCalledTimes(2)
  })

  it('returns an empty list when the ledger has no entries', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send.mockResolvedValueOnce({ Items: [] })
    expect(await loadExistingLedger(contextId, 'heediq-decision-ledger', dynamodb)).toEqual([])
  })
})

describe('loadKeptItems', () => {
  it('queries by sourceId, filters to kept, and returns category+text only', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send.mockResolvedValueOnce({
      Items: [{ category: 'requirements', text: 'Must support SSO', orgId, status: 'kept' }],
    })

    const items = await loadKeptItems(sourceId, orgId, 'heediq-extracted-items', dynamodb)

    expect(items).toEqual([{ category: 'requirements', text: 'Must support SSO' }])
    expect(dynamodb.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          TableName: 'heediq-extracted-items',
          KeyConditionExpression: 'sourceId = :sid',
          FilterExpression: '#status = :kept',
          ExpressionAttributeValues: { ':sid': sourceId, ':kept': 'kept' },
        }),
      }),
    )
  })

  it('throws when an item carries a foreign orgId (defensive isolation)', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send.mockResolvedValueOnce({
      Items: [{ category: 'requirements', text: 'x', orgId: otherOrg, status: 'kept' }],
    })
    await expect(loadKeptItems(sourceId, orgId, 'heediq-extracted-items', dynamodb)).rejects.toThrow('not owned by org')
  })

  it('skips items missing category or text', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send.mockResolvedValueOnce({
      Items: [{ category: 'requirements', orgId, status: 'kept' }, { category: 'decisions', text: 'ok', orgId, status: 'kept' }],
    })
    const items = await loadKeptItems(sourceId, orgId, 'heediq-extracted-items', dynamodb)
    expect(items).toEqual([{ category: 'decisions', text: 'ok' }])
  })
})
