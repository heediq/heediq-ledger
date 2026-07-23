import { QueryCommand, DeleteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi'
import { createLogger, type WsEventEnvelope } from '@heediq/shared'

const logger = createLogger('heediq-ledger')

// heediq-ledger is a separate Lambda/repo from heediq-api and can't import its internal
// src/lib/wsPush.ts (D-109) — this mirrors that module's pushToOrg, the only scope ledger events
// use, kept deliberately duplicated rather than shared (see repo README "Gotchas").
//
// Org scope (not user): the D-148 ledger job carries `orgId`, not the reviewer's userId, so
// `ledger_ready` fans out to the org's connections and the frontend filters by contextId. The
// payload is only `{ contextId, sourceId, entryCount }` — opaque UUIDs + a count, no ledger
// content — so a member without access to a personal Context simply ignores an event they can't act
// on (no D-021 content exposure).
function isAwsError(err: unknown): err is { name: string } {
  return typeof err === 'object' && err !== null && 'name' in err
}

export async function pushToOrg(
  orgId: string,
  envelope: WsEventEnvelope,
  dynamodb: DynamoDBDocumentClient,
  wsConnectionsTable: string,
  apiGwManagement: ApiGatewayManagementApiClient,
): Promise<void> {
  const res = await dynamodb.send(
    new QueryCommand({
      TableName: wsConnectionsTable,
      IndexName: 'by-org',
      KeyConditionExpression: 'orgId = :v',
      ExpressionAttributeValues: { ':v': orgId },
    }),
  )
  const connectionIds = (res.Items ?? []).map((item) => item['connectionId'] as string)
  const body = Buffer.from(JSON.stringify(envelope))

  await Promise.all(
    connectionIds.map(async (connectionId) => {
      try {
        await apiGwManagement.send(
          new PostToConnectionCommand({ ConnectionId: connectionId, Data: body }),
        )
      } catch (err: unknown) {
        if (isAwsError(err) && err.name === 'GoneException') {
          await dynamodb.send(
            new DeleteCommand({ TableName: wsConnectionsTable, Key: { connectionId } }),
          )
          logger.info('Removed stale WS connection', { connectionId })
          return
        }
        logger.error('Failed to push WS event to connection', {
          connectionId,
          type: envelope.type,
          error: err instanceof Error ? err.message : String(err),
        })
        throw err
      }
    }),
  )
}
