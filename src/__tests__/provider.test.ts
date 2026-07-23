import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockCreate = vi.hoisted(() => vi.fn())

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: mockCreate }
  },
}))

const { ClaudeProvider } = await import('../provider.js')

function claudeReturns(obj: unknown) {
  mockCreate.mockResolvedValue({ content: [{ type: 'text', text: JSON.stringify(obj) }] })
}

beforeEach(() => {
  mockCreate.mockReset()
})

const input = {
  contextName: 'Project Apollo',
  domain: 'work',
  existingLedger: [{ entryId: 'e1', topic: 'Auth', answer: 'Cognito' }],
  keptItems: [{ category: 'requirements', text: 'Must support SSO' }],
}

describe('ClaudeProvider.reconcile', () => {
  it('parses the model JSON into typed reconciled entries', async () => {
    claudeReturns({
      entries: [
        { matchEntryId: 'e1', topic: 'Auth', answer: 'Cognito + SSO', confidence: 0.8, supportedByNewSource: true },
        { matchEntryId: null, topic: 'Rollout', answer: null, confidence: 0.3, supportedByNewSource: true },
      ],
    })
    const result = await new ClaudeProvider('sk-test', 'claude-haiku-4-5-20251001').reconcile(input)

    expect(result.entries).toEqual([
      { matchEntryId: 'e1', topic: 'Auth', answer: 'Cognito + SSO', confidence: 0.8, supportedByNewSource: true },
      { matchEntryId: null, topic: 'Rollout', answer: null, confidence: 0.3, supportedByNewSource: true },
    ])
  })

  it('marks the instruction block with an ephemeral cache_control breakpoint (D-139)', async () => {
    claudeReturns({ entries: [] })
    await new ClaudeProvider('sk-test', 'claude-sonnet-4-6').reconcile(input)

    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-sonnet-4-6',
        system: [expect.objectContaining({ cache_control: { type: 'ephemeral' } })],
      }),
    )
  })

  it('defaults optional fields (missing confidence/supportedByNewSource, null-ish matchEntryId/answer)', async () => {
    claudeReturns({ entries: [{ topic: 'Sparse entry' }] })
    const result = await new ClaudeProvider('sk-test', 'claude-haiku-4-5-20251001').reconcile(input)

    expect(result.entries[0]).toEqual({
      matchEntryId: null,
      topic: 'Sparse entry',
      answer: null,
      confidence: 0.5,
      supportedByNewSource: true,
    })
  })

  it('throws on malformed model output (not JSON)', async () => {
    mockCreate.mockResolvedValue({ content: [{ type: 'text', text: 'not json at all' }] })
    await expect(
      new ClaudeProvider('sk-test', 'claude-haiku-4-5-20251001').reconcile(input),
    ).rejects.toBeInstanceOf(Error)
  })
})
