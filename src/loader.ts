import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import {
  ContextSchema,
  DecisionLedgerEntrySchema,
  type Context,
  type DecisionLedgerEntry,
} from '@heediq/shared'

// One kept ExtractedItem (D-135) feeding this reconciliation — category + text is all the model
// needs; provenance rides through `sourceRefs` on the ledger entries the worker writes.
export interface KeptItem {
  category: string
  text: string
}

// Loads the Context and asserts it belongs to the job's org. The `heediq-decision-ledger` table
// carries no `orgId` (its contract is context-scoped), so cross-org isolation runs through this
// ownership chain — verify the caller's org owns the contextId before touching the ledger (D-021,
// mirrors the foundation table README's note).
export async function loadContext(
  contextId: string,
  orgId: string,
  contextsTable: string,
  dynamodb: DynamoDBDocumentClient,
): Promise<Context> {
  const result = await dynamodb.send(
    new GetCommand({ TableName: contextsTable, Key: { contextId } }),
  )
  if (!result.Item) throw new Error(`Context not found: ${contextId}`)
  const context = ContextSchema.parse(result.Item)
  if (context.orgId !== orgId) {
    throw new Error(`Context ${contextId} is not owned by org ${orgId}`)
  }
  return context
}

// Loads the Context's current Decision Ledger (D-136). PK=contextId, so a single Query returns every
// entry regardless of status; reconciliation merges/dedups the new source's items against these.
export async function loadExistingLedger(
  contextId: string,
  decisionLedgerTable: string,
  dynamodb: DynamoDBDocumentClient,
): Promise<DecisionLedgerEntry[]> {
  const entries: DecisionLedgerEntry[] = []
  let lastKey: Record<string, unknown> | undefined

  do {
    const result = await dynamodb.send(
      new QueryCommand({
        TableName: decisionLedgerTable,
        KeyConditionExpression: 'contextId = :cid',
        ExpressionAttributeValues: { ':cid': contextId },
        ExclusiveStartKey: lastKey,
      }),
    )
    for (const item of result.Items ?? []) {
      entries.push(DecisionLedgerEntrySchema.parse(item))
    }
    lastKey = result.LastEvaluatedKey
  } while (lastKey)

  return entries
}

// Loads this source's `kept` items (D-135). extracted-items is PK=sourceId, so a direct Query by
// sourceId returns them; the `kept` filter drops discarded/proposed items the reviewer didn't keep.
// `orgId` is checked defensively — the enqueue already scoped to the source, but the ledger writes
// derive from these, so a mismatched org here would be a bug worth failing loudly on.
export async function loadKeptItems(
  sourceId: string,
  orgId: string,
  extractedItemsTable: string,
  dynamodb: DynamoDBDocumentClient,
): Promise<KeptItem[]> {
  const items: KeptItem[] = []
  let lastKey: Record<string, unknown> | undefined

  do {
    const result = await dynamodb.send(
      new QueryCommand({
        TableName: extractedItemsTable,
        KeyConditionExpression: 'sourceId = :sid',
        FilterExpression: '#status = :kept',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':sid': sourceId, ':kept': 'kept' },
        ExclusiveStartKey: lastKey,
      }),
    )
    for (const item of result.Items ?? []) {
      if (item['orgId'] !== undefined && item['orgId'] !== orgId) {
        throw new Error(`Extracted item on source ${sourceId} is not owned by org ${orgId}`)
      }
      const category = item['category']
      const text = item['text']
      if (typeof category === 'string' && typeof text === 'string') {
        items.push({ category, text })
      }
    }
    lastKey = result.LastEvaluatedKey
  } while (lastKey)

  return items
}
