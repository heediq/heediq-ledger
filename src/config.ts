import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager'

export interface Config {
  readonly contextsTable: string
  readonly extractedItemsTable: string
  readonly decisionLedgerTable: string
  readonly wsConnectionsTable: string
  readonly wsManagementEndpoint: string
  readonly claudeApiKey: string
  readonly awsRegion: string
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required env var: ${name}`)
  return value
}

export async function loadConfig(): Promise<Config> {
  const awsRegion = process.env['AWS_REGION'] ?? 'eu-west-1'
  const claudeSecretName = requireEnv('CLAUDE_SECRET_NAME')

  // Claude API key fetched from Secrets Manager at cold start — never in env vars or logs (D-038)
  const sm = new SecretsManagerClient({ region: awsRegion })
  const secret = await sm.send(new GetSecretValueCommand({ SecretId: claudeSecretName }))
  const claudeApiKey = secret.SecretString ?? ''
  if (!claudeApiKey) throw new Error('Claude API key secret is empty')

  return {
    contextsTable: requireEnv('CONTEXTS_TABLE_NAME'),
    extractedItemsTable: requireEnv('EXTRACTED_ITEMS_TABLE_NAME'),
    decisionLedgerTable: requireEnv('DECISION_LEDGER_TABLE_NAME'),
    // heediq-ledger can't import heediq-api's src/lib/wsPush.ts (separate Lambda/repo) — it carries
    // its own PostToConnection call and therefore needs the connections table name directly.
    wsConnectionsTable: requireEnv('WS_CONNECTIONS_TABLE_NAME'),
    wsManagementEndpoint: requireEnv('WS_MANAGEMENT_ENDPOINT'),
    claudeApiKey,
    awsRegion,
  }
}
