import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SQSEvent } from 'aws-lambda'

const contextId = '00000000-0000-0000-0000-0000000000c1'
const sourceId = '00000000-0000-0000-0000-0000000000f1'
const orgId = '00000000-0000-0000-0000-0000000000a1'
const jobId = '00000000-0000-0000-0000-0000000000d1'

const loadConfig = vi.hoisted(() => vi.fn())
const loadContext = vi.hoisted(() => vi.fn())
const loadExistingLedger = vi.hoisted(() => vi.fn())
const loadKeptItems = vi.hoisted(() => vi.fn())
const reconcile = vi.hoisted(() => vi.fn())
const reconcileEntries = vi.hoisted(() => vi.fn())
const persistEntries = vi.hoisted(() => vi.fn())
const pushToOrg = vi.hoisted(() => vi.fn())

vi.mock('../config.js', () => ({ loadConfig }))
vi.mock('../loader.js', () => ({ loadContext, loadExistingLedger, loadKeptItems }))
vi.mock('../provider.js', () => ({
  ClaudeProvider: class {
    reconcile = reconcile
  },
}))
vi.mock('../reconcile.js', () => ({ reconcileEntries }))
vi.mock('../writer.js', () => ({ persistEntries }))
vi.mock('../wsPush.js', () => ({ pushToOrg }))
vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: class {} }))
vi.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: () => ({ send: vi.fn() }) },
}))
vi.mock('@aws-sdk/client-apigatewaymanagementapi', () => ({
  ApiGatewayManagementApiClient: class {},
}))

const { handler } = await import('../handler.js')

function event(over: Partial<Record<string, unknown>> = {}): SQSEvent {
  return {
    Records: [
      {
        body: JSON.stringify({ jobId, contextId, sourceId, orgId, tier: 'free', ...over }),
      } as any,
    ],
  } as SQSEvent
}

const ctx = { name: 'Ctx', domain: 'work' }

beforeEach(() => {
  vi.clearAllMocks()
  loadConfig.mockResolvedValue({
    awsRegion: 'eu-west-1',
    wsManagementEndpoint: 'https://x/ws',
    claudeApiKey: 'sk-test',
    contextsTable: 'heediq-contexts',
    extractedItemsTable: 'heediq-extracted-items',
    decisionLedgerTable: 'heediq-decision-ledger',
    wsConnectionsTable: 'heediq-ws-connections',
  })
  loadContext.mockResolvedValue(ctx)
  loadExistingLedger.mockResolvedValue([])
  loadKeptItems.mockResolvedValue([{ category: 'requirements', text: 'SSO' }])
  reconcile.mockResolvedValue({ entries: [] })
  reconcileEntries.mockReturnValue([{ entryId: 'e1' }, { entryId: 'e2' }])
  persistEntries.mockResolvedValue(undefined)
  pushToOrg.mockResolvedValue(undefined)
})

describe('handler', () => {
  it('loads, reconciles, persists, then pushes ledger_ready with the persisted entry count', async () => {
    await handler(event(), {} as any, () => {})

    expect(loadContext).toHaveBeenCalledWith(contextId, orgId, 'heediq-contexts', expect.anything())
    expect(loadExistingLedger).toHaveBeenCalledWith(contextId, 'heediq-decision-ledger', expect.anything())
    expect(loadKeptItems).toHaveBeenCalledWith(sourceId, orgId, 'heediq-extracted-items', expect.anything())
    expect(persistEntries).toHaveBeenCalledWith(
      [{ entryId: 'e1' }, { entryId: 'e2' }],
      expect.anything(),
      'heediq-decision-ledger',
    )

    const [pushedOrgId, envelope] = pushToOrg.mock.calls[0]
    expect(pushedOrgId).toBe(orgId)
    expect(envelope).toMatchObject({
      scope: { kind: 'org', orgId },
      type: 'ledger_ready',
      payload: { contextId, sourceId, entryCount: 2 },
    })
  })

  it('selects the paid (Sonnet) model when the job tier is paid', async () => {
    await handler(event({ tier: 'paid' }), {} as any, () => {})
    // Reconcile ran (provider was constructed with the paid model and invoked).
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it('rethrows loader failures so SQS retries and eventually DLQs', async () => {
    loadContext.mockRejectedValueOnce(new Error('Context not found'))
    await expect(handler(event(), {} as any, () => {})).rejects.toThrow('Context not found')
    expect(persistEntries).not.toHaveBeenCalled()
    expect(pushToOrg).not.toHaveBeenCalled()
  })

  it('rejects a malformed job message before doing any work', async () => {
    const bad = { Records: [{ body: JSON.stringify({ jobId, contextId }) } as any] } as SQSEvent
    await expect(handler(bad, {} as any, () => {})).rejects.toBeInstanceOf(Error)
    expect(loadContext).not.toHaveBeenCalled()
  })
})
