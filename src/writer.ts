import { DynamoDBDocumentClient, BatchWriteCommand } from '@aws-sdk/lib-dynamodb'
import type { DecisionLedgerEntry } from '@heediq/shared'

const BATCH_SIZE = 25 // DynamoDB BatchWriteItem hard limit

// Persists reconciled ledger entries (D-148). PK=contextId, SK=entryId, so a Put upserts: updated
// entries overwrite in place by their reused entryId, new entries insert. Entries omitted by
// reconciliation are left untouched (reconcile.ts never emits deletes).
export async function persistEntries(
  entries: DecisionLedgerEntry[],
  dynamodb: DynamoDBDocumentClient,
  decisionLedgerTable: string,
): Promise<void> {
  for (let i = 0; i < entries.length; i += BATCH_SIZE) {
    const chunk = entries.slice(i, i + BATCH_SIZE)
    await dynamodb.send(
      new BatchWriteCommand({
        RequestItems: {
          [decisionLedgerTable]: chunk.map((entry) => ({ PutRequest: { Item: entry } })),
        },
      }),
    )
  }
}
