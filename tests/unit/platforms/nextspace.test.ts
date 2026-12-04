import nextspace from '../../../src/platforms/nextspace.js'
import config from '../../../src/config/config.js'

/* A conversation only needs an id and its channels to build links, so these fixtures
   stay minimal rather than standing up a real document. */
const conversationWith = (channels: { name: string; passcode?: string | null }[], scheduledTime?: Date) => ({
  _id: '65f0000000000000000000aa',
  conversationType: 'eventAssistant',
  channels,
  scheduledTime
})

/* Mirrors the channel set eventAssistant declares, so a link that leaks one it shouldn't
   carry (moderator into the participant URL) fails here rather than in production. */
const allChannels = [
  { name: 'transcript', passcode: 'tttttttt' },
  { name: 'chat', passcode: 'cccccccc' },
  { name: 'moderator', passcode: 'mmmmmmmm' },
  { name: 'participant', passcode: 'pppppppp' },
  { name: 'image-gen', passcode: 'iiiiiiii' },
  { name: 'pregame', passcode: 'gggggggg' }
]

describe('platforms/nextspace', () => {
  describe('eventLinks', () => {
    it('points the participant link at the participant path with the conversation id', () => {
      const links = nextspace.eventLinks(conversationWith(allChannels))

      expect(links.participant.url).toContain(`${config.nextspaceUrl}/assistant/?`)
      expect(links.participant.url).toContain('conversationId=65f0000000000000000000aa')
      expect(links.participant.label).toBe('Participant link')
    })

    it('carries the transcript, chat, and pregame channels on the participant link', () => {
      const links = nextspace.eventLinks(conversationWith(allChannels))

      expect(links.participant.url).toContain('channel=transcript%2Ctttttttt')
      expect(links.participant.url).toContain('channel=chat%2Ccccccccc')
      expect(links.participant.url).toContain('channel=pregame%2Cgggggggg')
    })

    it('never exposes the moderator channel on the participant or presentation link', () => {
      const links = nextspace.eventLinks(conversationWith(allChannels))

      expect(links.participant.url).not.toContain('moderator')
      expect(links.presentation.url).not.toContain('moderator')
    })

    it('omits a channel whose passcode is missing rather than emitting a bare name', () => {
      const links = nextspace.eventLinks(
        conversationWith([
          { name: 'transcript', passcode: 'tttttttt' },
          { name: 'chat', passcode: null }
        ])
      )

      expect(links.participant.url).toContain('channel=transcript%2Ctttttttt')
      expect(links.participant.url).not.toContain('chat')
    })

    it('still builds a usable participant link when the conversation has no channels at all', () => {
      const links = nextspace.eventLinks(conversationWith([]))

      expect(links.participant.url).toBe(`${config.nextspaceUrl}/assistant/?conversationId=65f0000000000000000000aa`)
    })

    it('carries the moderator channel and the transcript alongside it, labeled private', () => {
      const links = nextspace.eventLinks(conversationWith(allChannels))

      expect(links.moderator.url).toContain(`${config.nextspaceUrl}/moderator/?`)
      expect(links.moderator.url).toContain('channel=moderator%2Cmmmmmmmm')
      expect(links.moderator.url).toContain('channel=transcript%2Ctttttttt')
      expect(links.moderator.label).toBe('Moderator link')
      expect(links.moderator.description).toBe('keep this one private')
    })

    it('omits the moderator key entirely without a moderator passcode', () => {
      const links = nextspace.eventLinks(conversationWith([{ name: 'transcript', passcode: 'tttttttt' }]))

      expect(links.moderator).toBeUndefined()
      expect('moderator' in links).toBe(false)
    })

    it('carries exactly the participant link query on the presentation link, so it opens the same room', () => {
      const links = nextspace.eventLinks(conversationWith(allChannels))

      expect(links.presentation.url.split('?')[1]).toBe(links.participant.url.split('?')[1])
    })

    it('is unaffected by scheduledTime: still returns links for a join-now conversation', () => {
      const links = nextspace.eventLinks(conversationWith(allChannels, undefined))

      expect(links.participant.url).toBeTruthy()
    })

    it("uses NextSpace's own hardcoded routing paths, not a configurable one", () => {
      const links = nextspace.eventLinks(conversationWith(allChannels))

      expect(links.participant.url).toContain(`${config.nextspaceUrl}/assistant/?`)
      expect(links.moderator.url).toContain(`${config.nextspaceUrl}/moderator/?`)
      expect(links.presentation.url).toContain(`${config.nextspaceUrl}/present/?`)
    })
  })

  describe('buildEventLinks', () => {
    it('returns undefined without a scheduledTime (join-now)', () => {
      expect(nextspace.buildEventLinks(conversationWith(allChannels, undefined))).toBeUndefined()
    })

    it('returns the same shape as eventLinks when scheduledTime is set', () => {
      const conversation = conversationWith(allChannels, new Date('2026-06-01T12:00:00Z'))

      expect(nextspace.buildEventLinks(conversation)).toEqual(nextspace.eventLinks(conversation))
    })
  })

  describe('eventPageUrl', () => {
    it('deep links through login into the admin view for the conversation type', () => {
      const url = nextspace.eventPageUrl(conversationWith(allChannels))

      expect(url).toBe(`${config.adminAppHost}/login?redirectTo=/admin/eventAssistant/view/65f0000000000000000000aa`)
    })
  })
})
