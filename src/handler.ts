import { randomUUID } from 'node:crypto'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi'
import type { SQSHandler } from 'aws-lambda'
import type { Tier } from '@heediq/shared'
import { LedgerJobMessageSchema, buildWsEvent, createLogger } from '@heediq/shared'
import { loadConfig } from './config.js'
import { loadContext, loadExistingLedger, loadKeptItems } from './loader.js'
import { ClaudeProvider } from './provider.js'
import { reconcileEntries } from './reconcile.js'
import { persistEntries } from './writer.js'
import { pushToOrg } from './wsPush.js'

const MODELS: Record<Tier, string> = {
  free: 'claude-haiku-4-5-20251001',
  paid: 'claude-sonnet-4-6',
}

const logger = createLogger('heediq-ledger')

// Config and clients are initialised once per cold start — not per invocation.
let cachedDynamodb: DynamoDBDocumentClient | undefined
let cachedApiGwManagement: ApiGatewayManagementApiClient | undefined
let cachedApiKey: string | undefined
let cachedContextsTable: string | undefined
let cachedExtractedItemsTable: string | undefined
let cachedDecisionLedgerTable: string | undefined
let cachedWsConnectionsTable: string | undefined

async function getClients(tier: Tier) {
  if (!cachedDynamodb || !cachedApiGwManagement || !cachedApiKey) {
    const config = await loadConfig()
    cachedDynamodb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: config.awsRegion }))
    cachedApiGwManagement = new ApiGatewayManagementApiClient({
      endpoint: config.wsManagementEndpoint,
    })
    cachedApiKey = config.claudeApiKey
    cachedContextsTable = config.contextsTable
    cachedExtractedItemsTable = config.extractedItemsTable
    cachedDecisionLedgerTable = config.decisionLedgerTable
    cachedWsConnectionsTable = config.wsConnectionsTable
  }
  return {
    dynamodb: cachedDynamodb,
    apiGwManagement: cachedApiGwManagement,
    provider: new ClaudeProvider(cachedApiKey, MODELS[tier]),
    contextsTable: cachedContextsTable!,
    extractedItemsTable: cachedExtractedItemsTable!,
    decisionLedgerTable: cachedDecisionLedgerTable!,
    wsConnectionsTable: cachedWsConnectionsTable!,
  }
}

export const handler: SQSHandler = async (event) => {
  // LedgerStack wires batchSize=1; iterate defensively in case that ever changes.
  for (const record of event.Records) {
    const msg = LedgerJobMessageSchema.parse(JSON.parse(record.body))
    const clients = await getClients(msg.tier)
    const { dynamodb, apiGwManagement, provider } = clients

    logger.info('Ledger reconciliation started', {
      jobId: msg.jobId,
      contextId: msg.contextId,
      sourceId: msg.sourceId,
      tier: msg.tier,
    })

    try {
      const [context, existingEntries, keptItems] = await Promise.all([
        loadContext(msg.contextId, msg.orgId, clients.contextsTable, dynamodb),
        loadExistingLedger(msg.contextId, clients.decisionLedgerTable, dynamodb),
        loadKeptItems(msg.sourceId, msg.orgId, clients.extractedItemsTable, dynamodb),
      ])

      const result = await provider.reconcile({
        contextName: context.name,
        domain: context.domain,
        existingLedger: existingEntries.map((e) => ({
          entryId: e.entryId,
          topic: e.topic,
          answer: e.answer,
        })),
        keptItems,
      })

      const entries = reconcileEntries({
        contextId: msg.contextId,
        sourceId: msg.sourceId,
        modelEntries: result.entries,
        existingEntries,
        now: new Date().toISOString(),
        newEntryId: randomUUID,
      })

      await persistEntries(entries, dynamodb, clients.decisionLedgerTable)

      await pushToOrg(
        msg.orgId,
        buildWsEvent({
          scope: { kind: 'org', orgId: msg.orgId },
          type: 'ledger_ready',
          payload: {
            contextId: msg.contextId,
            sourceId: msg.sourceId,
            entryCount: entries.length,
          },
        }),
        dynamodb,
        clients.wsConnectionsTable,
        apiGwManagement,
      )

      logger.info('Ledger reconciliation done', {
        jobId: msg.jobId,
        contextId: msg.contextId,
        sourceId: msg.sourceId,
        entryCount: entries.length,
      })
    } catch (err) {
      // Log IDs only — never ledger topics/answers (D-093 PII rule). Rethrow so SQS retries and,
      // after maxReceiveCount, routes to the DLQ; there is no ledger_failed WS event (D-148 defines
      // only ledger_ready — a stalled reconciliation just leaves the ledger at its prior state).
      logger.error('Ledger reconciliation failed', {
        jobId: msg.jobId,
        contextId: msg.contextId,
        sourceId: msg.sourceId,
        error: (err as Error).message,
      })
      throw err
    }
  }
}
