import { describe, it, expect, vi, beforeEach } from 'vitest'
import { buildWsEvent } from '@heediq/shared'
import { pushToOrg } from '../wsPush.js'

const orgId = '00000000-0000-0000-0000-0000000000a1'
const uuid = '00000000-0000-0000-0000-000000000002'

const envelope = buildWsEvent({
  scope: { kind: 'org', orgId },
  type: 'ledger_ready',
  payload: { contextId: uuid, sourceId: uuid, entryCount: 3 },
})

function makeDynamoMock() {
  return { send: vi.fn() } as any
}

function makeApiGwMock() {
  return { send: vi.fn() } as any
}

beforeEach(() => vi.clearAllMocks())

describe('pushToOrg', () => {
  it('queries the by-org GSI and posts to every connection found', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send.mockResolvedValueOnce({ Items: [{ connectionId: 'c1' }, { connectionId: 'c2' }] })
    const apiGw = makeApiGwMock()
    apiGw.send.mockResolvedValue({})

    await pushToOrg(orgId, envelope, dynamodb, 'heediq-ws-connections', apiGw)

    expect(dynamodb.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ IndexName: 'by-org', TableName: 'heediq-ws-connections' }),
      }),
    )
    expect(apiGw.send).toHaveBeenCalledTimes(2)
  })

  it('deletes the connection row on GoneException instead of throwing', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send
      .mockResolvedValueOnce({ Items: [{ connectionId: 'stale' }] })
      .mockResolvedValueOnce({}) // the DeleteCommand
    const apiGw = makeApiGwMock()
    const gone = Object.assign(new Error('gone'), { name: 'GoneException' })
    apiGw.send.mockRejectedValueOnce(gone)

    await expect(
      pushToOrg(orgId, envelope, dynamodb, 'heediq-ws-connections', apiGw),
    ).resolves.toBeUndefined()

    expect(dynamodb.send).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ Key: { connectionId: 'stale' } }) }),
    )
  })

  it('propagates non-GoneException push errors', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send.mockResolvedValueOnce({ Items: [{ connectionId: 'c1' }] })
    const apiGw = makeApiGwMock()
    apiGw.send.mockRejectedValueOnce(new Error('boom'))

    await expect(
      pushToOrg(orgId, envelope, dynamodb, 'heediq-ws-connections', apiGw),
    ).rejects.toThrow('boom')
  })

  it('does nothing when no connections are found', async () => {
    const dynamodb = makeDynamoMock()
    dynamodb.send.mockResolvedValueOnce({ Items: [] })
    const apiGw = makeApiGwMock()

    await pushToOrg(orgId, envelope, dynamodb, 'heediq-ws-connections', apiGw)

    expect(apiGw.send).not.toHaveBeenCalled()
  })
})
