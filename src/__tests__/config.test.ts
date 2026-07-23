import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockSend = vi.hoisted(() => vi.fn())

vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: vi.fn().mockImplementation(() => ({ send: mockSend })),
  GetSecretValueCommand: vi.fn((input) => input),
}))

const { loadConfig } = await import('../config.js')

const REQUIRED_ENV = {
  CONTEXTS_TABLE_NAME: 'heediq-contexts',
  EXTRACTED_ITEMS_TABLE_NAME: 'heediq-extracted-items',
  DECISION_LEDGER_TABLE_NAME: 'heediq-decision-ledger',
  WS_CONNECTIONS_TABLE_NAME: 'heediq-ws-connections',
  WS_MANAGEMENT_ENDPOINT: 'https://abc123.execute-api.eu-west-1.amazonaws.com/ws',
  CLAUDE_SECRET_NAME: 'heediq-ledger/claude-api-key',
}

beforeEach(() => {
  mockSend.mockReset()
  mockSend.mockResolvedValue({ SecretString: 'sk-test-key' })
  for (const [key, value] of Object.entries(REQUIRED_ENV)) process.env[key] = value
  delete process.env['AWS_REGION']
})

describe('loadConfig', () => {
  it('reads every table/endpoint from env and the Claude key from Secrets Manager', async () => {
    const config = await loadConfig()

    expect(config).toEqual({
      contextsTable: 'heediq-contexts',
      extractedItemsTable: 'heediq-extracted-items',
      decisionLedgerTable: 'heediq-decision-ledger',
      wsConnectionsTable: 'heediq-ws-connections',
      wsManagementEndpoint: 'https://abc123.execute-api.eu-west-1.amazonaws.com/ws',
      claudeApiKey: 'sk-test-key',
      awsRegion: 'eu-west-1',
    })
  })

  it('defaults awsRegion to eu-west-1 when unset', async () => {
    const config = await loadConfig()
    expect(config.awsRegion).toBe('eu-west-1')
  })

  it('throws when a required table env var is missing', async () => {
    delete process.env['DECISION_LEDGER_TABLE_NAME']
    await expect(loadConfig()).rejects.toThrow('DECISION_LEDGER_TABLE_NAME')
  })

  it('throws when the Claude secret is empty', async () => {
    mockSend.mockResolvedValue({ SecretString: '' })
    await expect(loadConfig()).rejects.toThrow('Claude API key secret is empty')
  })
})
