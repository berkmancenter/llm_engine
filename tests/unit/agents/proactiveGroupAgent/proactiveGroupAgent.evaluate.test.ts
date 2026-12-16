/* Covers proactiveGroupAgent.evaluate()'s gate: this agent is proactive
   (triggers.periodic.proactive, or a cron trigger), so the framework's own "no new messages"
   skip never applies to it — see agent.model/index.ts. Some of its goals (provoke_participation,
   play_commentary, poll_reveal, missing_perspective) trigger ON chat silence, so the gate
   must distinguish "nothing anywhere" from "chat quiet but a silence-compatible goal is
   eligible" from "chat has activity" — but only for a conversation with NO transcript channel
   (an async, chat-only community like Slack). A conversation WITH a transcript channel (a live,
   scheduled event) always declines (OK) on total dead air, silence-compatible goal or not: auto-stop's
   idle check doesn't start until scheduledEndTime, so it never actually bounds a live event's
   own silence the way the "silence-compatible goals get an exception" reasoning assumed. No LLM
   calls involved — evaluate() never reaches respond(). Goal loading (promptComposer/goals
   loader) is real, not mocked — it's pure and reads goal JSON files already on disk. */

import { AgentMessageActions } from '../../../../src/types/index.types.js'
import proactiveGroupAgent from '../../../../src/agents/proactiveGroupAgent/proactiveGroupAgent.js'
import resolveConversationType from '../../../../src/conversations/resolver.js'
import slackCommunityAssistant from '../../../../src/conversations/slackCommunityAssistant.js'

const AGENT_NAME = 'Proactive Group Agent'

function makeMessage(overrides: { fromAgent?: boolean; channels?: string[]; createdAt?: Date }) {
  const createdAt = overrides.createdAt ?? new Date()
  return {
    fromAgent: false,
    channels: ['chat'],
    createdAt,
    updatedAt: createdAt,
    ...overrides
  }
}

function makeAgent(
  overrides: {
    messages?: ReturnType<typeof makeMessage>[]
    goals?: string[]
    transcriptWindow?: number
    // Conversation-level channel NAMES (distinct from a message's own `channels` above) — whether
    // this conversation has a 'transcript' channel at all. Defaults to none: an async, chat-only
    // (Slack-style) conversation, which is what most of these cases below describe.
    channels?: string[]
  } = {}
) {
  return {
    name: AGENT_NAME,
    agentType: 'proactiveGroupAgent',
    _id: 'test-agent-id',
    agentConfig: { transcriptWindow: overrides.transcriptWindow ?? 10 },
    conversation: {
      goals: overrides.goals ?? ['provoke_participation'],
      behaviorPolicy: undefined,
      messages: overrides.messages ?? [],
      channels: (overrides.channels ?? []).map((name) => ({ name }))
    }
  }
}

describe('proactiveGroupAgent evaluate', () => {
  it('returns OK (no contribution) when chat and transcript are both quiet and no eligible goal is silence-compatible', async () => {
    const agent = makeAgent({ goals: ['synthesize_discussion'], messages: [] })

    const result = await proactiveGroupAgent.evaluate.call(agent, null)

    expect(result.action).toBe(AgentMessageActions.OK)
  })

  it('contributes when chat is quiet but a silence-compatible goal is eligible, for a conversation with no transcript channel', async () => {
    // The normal steady state for an async, chat-only conversation (e.g. a Slack community):
    // there's no transcript channel at all, so there's no live event to protect with the hard
    // floor below — this is exactly the case silence-compatible goals exist for.
    const agent = makeAgent({ goals: ['provoke_participation'], messages: [], channels: [] })

    const result = await proactiveGroupAgent.evaluate.call(agent, null)

    expect(result.action).toBe(AgentMessageActions.CONTRIBUTE)
  })

  it('returns OK (no contribution) when chat and transcript are both quiet on a live event, even with a silence-compatible goal eligible', async () => {
    // The actual regression: a conversation WITH a transcript channel is a live, scheduled
    // event — auto-stop doesn't start checking idle time until scheduledEndTime, so it provides
    // no backstop for the event's own live duration. Total dead air there must always decline,
    // not just when no silence-compatible goal happens to be configured.
    const agent = makeAgent({ goals: ['provoke_participation'], messages: [], channels: ['transcript'] })

    const result = await proactiveGroupAgent.evaluate.call(agent, null)

    expect(result.action).toBe(AgentMessageActions.OK)
  })

  it('contributes when chat has recent activity, regardless of goals', async () => {
    const now = new Date()
    const agent = makeAgent({
      goals: ['synthesize_discussion'], // not silence-compatible
      messages: [makeMessage({ channels: ['chat'], createdAt: new Date(now.getTime() - 30 * 1000) })]
    })

    const result = await proactiveGroupAgent.evaluate.call(agent, null)

    expect(result.action).toBe(AgentMessageActions.CONTRIBUTE)
  })

  it('returns OK (no contribution) when chat is quiet, transcript is active, but no silence-compatible goal is eligible', async () => {
    const now = new Date()
    const agent = makeAgent({
      goals: ['synthesize_discussion', 'structure_conversation'], // neither is silence-compatible
      channels: ['transcript'],
      messages: [makeMessage({ channels: ['transcript'], createdAt: new Date(now.getTime() - 30 * 1000) })]
    })

    const result = await proactiveGroupAgent.evaluate.call(agent, null)

    expect(result.action).toBe(AgentMessageActions.OK)
  })

  it('contributes when chat is quiet, transcript is active, and provoke_participation is eligible', async () => {
    const now = new Date()
    const agent = makeAgent({
      goals: ['provoke_participation'],
      channels: ['transcript'],
      messages: [makeMessage({ channels: ['transcript'], createdAt: new Date(now.getTime() - 30 * 1000) })]
    })

    const result = await proactiveGroupAgent.evaluate.call(agent, null)

    expect(result.action).toBe(AgentMessageActions.CONTRIBUTE)
  })

  it('contributes when chat is quiet, transcript is active, and missing_perspective is eligible', async () => {
    const now = new Date()
    const agent = makeAgent({
      goals: ['missing_perspective'],
      channels: ['transcript'],
      messages: [makeMessage({ channels: ['transcript'], createdAt: new Date(now.getTime() - 30 * 1000) })]
    })

    const result = await proactiveGroupAgent.evaluate.call(agent, null)

    expect(result.action).toBe(AgentMessageActions.CONTRIBUTE)
  })

  it('does not count a chat message from another agent as recent chat activity', async () => {
    const now = new Date()
    const agent = makeAgent({
      goals: ['synthesize_discussion'], // not silence-compatible, so this matters
      channels: ['transcript'],
      messages: [
        makeMessage({ channels: ['chat'], fromAgent: true, createdAt: new Date(now.getTime() - 30 * 1000) }),
        makeMessage({ channels: ['transcript'], fromAgent: false, createdAt: new Date(now.getTime() - 30 * 1000) })
      ]
    })

    const result = await proactiveGroupAgent.evaluate.call(agent, null)

    // chat is agent-only (not "recent chat activity"), transcript is active, no silence goal → OK
    expect(result.action).toBe(AgentMessageActions.OK)
  })

  it('respects a custom transcriptWindow from agentConfig', async () => {
    const now = new Date()
    const agent = makeAgent({
      goals: ['synthesize_discussion'], // not silence-compatible, so this isolates the window check
      transcriptWindow: 2, // 2 minutes
      channels: ['transcript'],
      messages: [makeMessage({ channels: ['transcript'], createdAt: new Date(now.getTime() - 5 * 60 * 1000) })]
    })

    const result = await proactiveGroupAgent.evaluate.call(agent, null)

    // transcript message is outside the 2-minute window → both channels quiet → OK
    expect(result.action).toBe(AgentMessageActions.OK)
  })
})

describe('proactiveGroupAgent evaluate as configured by slackCommunityAssistant', () => {
  const HOUR_MS = 60 * 60 * 1000

  // Merges the type's agentConfig defaults under the resolved instance config, the same way the
  // agent model's pre-validate hook does, so the test sees the window a real Slack agent gets.
  async function makeSlackAgent(messages: ReturnType<typeof makeMessage>[]) {
    const resolved = await resolveConversationType(
      { properties: { slackChannel: 'C123', slackWorkspace: 'T123', slackBotToken: 'xoxb-test' } },
      slackCommunityAssistant
    )
    const instance = resolved.agentTypes.find((a) => a.name === 'proactiveGroupAgent')!.properties as {
      agentConfig?: Record<string, unknown>
    }
    return {
      name: AGENT_NAME,
      agentType: 'proactiveGroupAgent',
      _id: 'test-agent-id',
      agentConfig: { ...proactiveGroupAgent.agentConfig, ...instance.agentConfig },
      // A real Slack conversation has no 'transcript' channel at all (see
      // slackCommunityAssistant.ts's own channels: [{ name: 'chat' }]).
      conversation: { goals: ['synthesize_discussion'], behaviorPolicy: undefined, messages, channels: [] }
    }
  }

  it('contributes on the daily tick when members chatted earlier that day', async () => {
    const agent = await makeSlackAgent([makeMessage({ channels: ['chat'], createdAt: new Date(Date.now() - 3 * HOUR_MS) })])

    const result = await proactiveGroupAgent.evaluate.call(agent, null)

    expect(result.action).toBe(AgentMessageActions.CONTRIBUTE)
  })

  it('still returns OK (no contribution) when the only chat is older than a day and no goal is silence-compatible', async () => {
    const agent = await makeSlackAgent([makeMessage({ channels: ['chat'], createdAt: new Date(Date.now() - 30 * HOUR_MS) })])

    const result = await proactiveGroupAgent.evaluate.call(agent, null)

    expect(result.action).toBe(AgentMessageActions.OK)
  })
})
