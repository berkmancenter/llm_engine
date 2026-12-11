import { jest } from '@jest/globals'
import postmark from 'postmark'
import emailService from '../../../src/services/email.service.js'
import EmailSendError from '../../../src/utils/EmailSendError.js'
import SuppressedRecipientError from '../../../src/utils/SuppressedRecipientError.js'
import config from '../../../src/config/config.js'
import logger from '../../../src/config/logger.js'

describe('email.service', () => {
  let sendEmailSpy

  const sentMessage = () => sendEmailSpy.mock.calls[0][0]

  beforeEach(() => {
    sendEmailSpy = jest.spyOn(emailService.client, 'sendEmail').mockResolvedValue({ ErrorCode: 0, Message: 'OK' } as never)
  })

  afterEach(() => {
    sendEmailSpy.mockRestore()
  })

  describe('every message', () => {
    /* Tracking is off deliberately, not just unset: link tracking rewrites every URL
       through Postmark's redirector, and several messages carry passcodes or tokens in
       their URLs (password reset, archive topic, moderator links). Nothing consumes the
       tracking data; the per-message Tag covers delivery searchability. */
    it('sends on the transactional stream with link and open tracking off', async () => {
      await emailService.sendEmailAsync('someone@example.com', 'Subject', 'text', '<p>html</p>')

      const msg = sentMessage()
      expect(msg.MessageStream).toBe('outbound')
      expect(msg.TrackOpens).toBe(false)
      expect(msg.TrackLinks).toBe('None')
    })

    it('sends from the configured address with the given subject and bodies', async () => {
      await emailService.sendEmailAsync('someone@example.com', 'Subject', 'text', '<p>html</p>')

      const msg = sentMessage()
      expect(msg.From).toBe(config.email.from)
      expect(msg.To).toBe('someone@example.com')
      expect(msg.Subject).toBe('Subject')
      expect(msg.TextBody).toBe('text')
      expect(msg.HtmlBody).toBe('<p>html</p>')
    })
  })

  describe('suppressed recipients', () => {
    let errorSpy

    beforeEach(() => {
      errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined as never)
    })

    afterEach(() => {
      errorSpy.mockRestore()
    })

    it('throws SuppressedRecipientError and logs, when Postmark reports the address inactive', async () => {
      sendEmailSpy.mockRejectedValue(new postmark.Errors.InactiveRecipientsError('inactive recipient', 406, 422))

      await expect(emailService.sendEmailAsync('bounced@example.com', 'Subject', 'text', '<p>html</p>')).rejects.toThrow(
        SuppressedRecipientError
      )
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('suppression'))
    })

    /* The address must reach callers only through the error's `recipient` field. The log
       line and the error message both end up in app logs (auth.service logs err.message),
       and recipient addresses stay out of those. */
    it('keeps the address out of the log line and the error message', async () => {
      sendEmailSpy.mockRejectedValue(new postmark.Errors.InactiveRecipientsError('inactive recipient', 406, 422))

      await expect(
        emailService.sendEmailAsync('bounced@example.com', 'Subject', 'text', '<p>html</p>', 'password-reset')
      ).rejects.toMatchObject({ message: expect.not.stringContaining('bounced@example.com') })
      expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('bounced@example.com'))
    })

    it('names the message tag in the log line, so the affected flow is identifiable without the address', async () => {
      sendEmailSpy.mockRejectedValue(new postmark.Errors.InactiveRecipientsError('inactive recipient', 406, 422))

      await expect(
        emailService.sendEmailAsync('bounced@example.com', 'Subject', 'text', '<p>html</p>', 'password-reset')
      ).rejects.toThrow(SuppressedRecipientError)
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('password-reset'))
    })

    it('names the suppressed address on the error so callers can surface it', async () => {
      sendEmailSpy.mockRejectedValue(new postmark.Errors.InactiveRecipientsError('inactive recipient', 406, 422))

      await expect(
        emailService.sendEmailAsync('bounced@example.com', 'Subject', 'text', '<p>html</p>')
      ).rejects.toMatchObject({ recipient: 'bounced@example.com' })
    })

    /* Postmark's own error messages can echo the recipient, e.g. a 422 rejecting a
       malformed To field quotes the address. Wrapping keeps that text out of app logs
       and out of err.message, which callers log. */
    it('wraps any other Postmark error in EmailSendError, carrying only codes in the message', async () => {
      const validationError = new postmark.Errors.ApiInputError(
        "Error parsing 'To': Illegal email address 'bounced@example.com'",
        300,
        422
      )
      sendEmailSpy.mockRejectedValue(validationError)

      const send = emailService.sendEmailAsync('bounced@example.com', 'Subject', 'text', '<p>html</p>', 'password-reset')
      await expect(send).rejects.toThrow(EmailSendError)
      await expect(send).rejects.toMatchObject({
        message: expect.not.stringContaining('bounced@example.com'),
        recipient: 'bounced@example.com',
        code: 300,
        statusCode: 422
      })
    })

    /* The address must survive nothing a logger walks. logger.ts expands `cause` into the
       logged string, and Sentry's linkedErrors integration chains on it too, so attaching
       the raw Postmark error would put the address back in the logs by a side door. This
       renders the error the way logger.ts renders it and checks it comes out clean. */
    it('exposes nothing that expands to the address when a logger renders the error', async () => {
      sendEmailSpy.mockRejectedValue(
        new postmark.Errors.ApiInputError("Error parsing 'To': Illegal email address 'bounced@example.com'", 300, 422)
      )

      const thrown = await emailService
        .sendEmailAsync('bounced@example.com', 'Subject', 'text', '<p>html</p>', 'password-reset')
        .catch((error) => error)

      const asLoggerRendersIt = `${thrown.message} \n ${thrown.stack}${thrown.cause ? `\nCaused by: ${thrown.cause}` : ''}`
      expect(asLoggerRendersIt).not.toContain('bounced@example.com')
    })

    it('logs the failure with its codes and tag, never the address or the raw Postmark text', async () => {
      sendEmailSpy.mockRejectedValue(
        new postmark.Errors.ApiInputError("Error parsing 'To': Illegal email address 'bounced@example.com'", 300, 422)
      )

      await expect(
        emailService.sendEmailAsync('bounced@example.com', 'Subject', 'text', '<p>html</p>', 'password-reset')
      ).rejects.toThrow(EmailSendError)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logged = errorSpy.mock.calls[0][0]
      expect(logged).toContain('ApiInputError')
      expect(logged).toContain('300')
      expect(logged).toContain('422')
      expect(logged).toContain('password-reset')
      expect(logged).not.toContain('bounced@example.com')
    })

    it('rethrows a non-Postmark error unchanged', async () => {
      const networkError = new Error('socket hang up')
      sendEmailSpy.mockRejectedValue(networkError)

      await expect(emailService.sendEmailAsync('someone@example.com', 'Subject', 'text', '<p>html</p>')).rejects.toBe(
        networkError
      )
      expect(errorSpy).not.toHaveBeenCalled()
    })
  })

  describe('sendEmail (callback form)', () => {
    it('invokes the callback with the send result on success', async () => {
      const callback = jest.fn()

      emailService.sendEmail('someone@example.com', 'Subject', 'text', '<p>html</p>', callback)
      await new Promise(process.nextTick)

      expect(callback).toHaveBeenCalledWith(null, { ErrorCode: 0, Message: 'OK' })
    })

    it('invokes the callback with the error on failure', async () => {
      const sendError = new Error('send failed')
      sendEmailSpy.mockRejectedValue(sendError)
      const callback = jest.fn()

      emailService.sendEmail('someone@example.com', 'Subject', 'text', '<p>html</p>', callback)
      await new Promise(process.nextTick)

      expect(callback).toHaveBeenCalledWith(sendError)
    })
  })

  describe('sendPasswordResetEmailAsync', () => {
    it('links to the reset page with the token in the query string', async () => {
      await emailService.sendPasswordResetEmailAsync('user@example.com', 'reset-token-123')

      const msg = sentMessage()
      expect(msg.To).toBe('user@example.com')
      const expectedUrl = `${config.adminAppHost}/reset-password?token=reset-token-123`
      expect(msg.TextBody).toContain(expectedUrl)
      expect(msg.HtmlBody).toContain(expectedUrl)
    })

    it('is tagged password-reset with tracking off, so the token link is never rewritten', async () => {
      await emailService.sendPasswordResetEmailAsync('user@example.com', 'reset-token-123')

      const msg = sentMessage()
      expect(msg.Tag).toBe('password-reset')
      expect(msg.TrackLinks).toBe('None')
      expect(msg.TrackOpens).toBe(false)
    })
  })

  describe('sendPasswordResetEmail', () => {
    it('sends the same reset link as the async form and reports back through the callback', async () => {
      const callback = jest.fn()

      emailService.sendPasswordResetEmail('user@example.com', 'reset-token-123', callback)
      await new Promise(process.nextTick)

      const msg = sentMessage()
      expect(msg.To).toBe('user@example.com')
      expect(msg.Tag).toBe('password-reset')
      expect(msg.TrackLinks).toBe('None')
      expect(msg.TextBody).toContain(`${config.adminAppHost}/reset-password?token=reset-token-123`)
      expect(callback).toHaveBeenCalledWith(null, { ErrorCode: 0, Message: 'OK' })
    })
  })

  describe('sendArchiveTopicEmail', () => {
    const topic = { _id: 'topic-123', name: 'My Channel' }

    it('links to the archive page with the token in the query string', async () => {
      await emailService.sendArchiveTopicEmail('owner@example.com', topic, 'archive-token-456')

      const msg = sentMessage()
      expect(msg.To).toBe('owner@example.com')
      const expectedUrl = `${config.adminAppHost}/archive-topic?topicId=topic-123&token=archive-token-456`
      expect(msg.TextBody).toContain(expectedUrl)
      expect(msg.HtmlBody).toContain(expectedUrl)
    })

    it('is tagged archive-topic with tracking off, so the token link is never rewritten', async () => {
      await emailService.sendArchiveTopicEmail('owner@example.com', topic, 'archive-token-456')

      const msg = sentMessage()
      expect(msg.Tag).toBe('archive-topic')
      expect(msg.TrackLinks).toBe('None')
      expect(msg.TrackOpens).toBe(false)
    })
  })

  describe('sendSignupInviteEmail', () => {
    it('sends to the given address with a signup link', async () => {
      await emailService.sendSignupInviteEmail('newcomer@cyber.harvard.edu')

      expect(sendEmailSpy).toHaveBeenCalledTimes(1)
      const msg = sentMessage()
      expect(msg.To).toBe('newcomer@cyber.harvard.edu')
      expect(msg.From).toBe(config.email.from)
      expect(msg.Subject).toEqual(expect.any(String))
      expect(msg.TextBody).toContain(`${config.adminAppHost}/signup`)
      expect(msg.HtmlBody).toContain(`${config.adminAppHost}/signup`)
    })

    it('is tagged signup-invite', async () => {
      await emailService.sendSignupInviteEmail('newcomer@cyber.harvard.edu')

      expect(sentMessage().Tag).toBe('signup-invite')
    })

    /* An allowlisted sender with no account can reach this email from either the calendar-invite
       path or the plain-email path (see emailSetup.service.ts's resolveOrganizer, shared by both),
       so the wording can't assume a calendar invite prompted it. */
    it('uses wording that fits both an invite and a plain email, not calendar-invite-specific language', async () => {
      await emailService.sendSignupInviteEmail('newcomer@cyber.harvard.edu')

      const msg = sentMessage()
      expect(msg.TextBody).not.toMatch(/calendar invite/i)
      expect(msg.TextBody).not.toMatch(/resend the invite/i)
      expect(msg.HtmlBody).not.toMatch(/calendar invite/i)
      expect(msg.HtmlBody).not.toMatch(/resend the invite/i)
    })
  })

  describe('eventPageUrl', () => {
    it('deep links through login into the admin view for the conversation type', () => {
      const url = emailService.eventPageUrl({ _id: 'conv-123', conversationType: 'eventAssistant' })

      expect(url).toBe(`${config.adminAppHost}/login?redirectTo=/admin/eventAssistant/view/conv-123`)
    })

    it('prefers a plain id over _id when both are present', () => {
      const url = emailService.eventPageUrl({
        _id: { toString: () => 'should-not-be-used' },
        id: 'conv-456',
        conversationType: 'eventAssistant'
      })

      expect(url).toContain('/view/conv-456')
    })
  })

  describe('sendEventCreatedEmail', () => {
    const conversation = { _id: 'conv-123', conversationType: 'eventAssistant' }

    it('sends to the given address with a link to the created event', async () => {
      await emailService.sendEventCreatedEmail('organizer@cyber.harvard.edu', conversation)

      expect(sendEmailSpy).toHaveBeenCalledTimes(1)
      const msg = sentMessage()
      expect(msg.To).toBe('organizer@cyber.harvard.edu')
      expect(msg.From).toBe(config.email.from)
      expect(msg.Subject).toEqual(expect.any(String))
      const expectedUrl = `${config.adminAppHost}/login?redirectTo=/admin/eventAssistant/view/conv-123`
      expect(msg.TextBody).toContain(expectedUrl)
      expect(msg.HtmlBody).toContain(expectedUrl)
    })

    it('is tagged event-created', async () => {
      await emailService.sendEventCreatedEmail('organizer@cyber.harvard.edu', conversation)

      expect(sentMessage().Tag).toBe('event-created')
    })

    it('reminds the organizer to confirm the event details', async () => {
      await emailService.sendEventCreatedEmail('organizer@cyber.harvard.edu', conversation)

      const msg = sentMessage()
      expect(msg.TextBody).toMatch(/confirm/i)
      expect(msg.HtmlBody).toMatch(/confirm/i)
    })

    it('tells the organizer the link is where to edit details and find moderator and participant links', async () => {
      await emailService.sendEventCreatedEmail('organizer@cyber.harvard.edu', conversation)

      const msg = sentMessage()
      expect(msg.TextBody).toMatch(/moderator/i)
      expect(msg.TextBody).toMatch(/participant/i)
      expect(msg.HtmlBody).toMatch(/moderator/i)
      expect(msg.HtmlBody).toMatch(/participant/i)
    })

    it('includes only one link', async () => {
      await emailService.sendEventCreatedEmail('organizer@cyber.harvard.edu', conversation)

      expect(sentMessage().HtmlBody.match(/href="/g)).toHaveLength(1)
    })

    it('uses an action-needed subject and names what is missing, when required fields are absent', async () => {
      await emailService.sendEventCreatedEmail('organizer@example.com', conversation, ['a Zoom meeting link', 'a series'])

      const msg = sentMessage()
      expect(msg.Subject).toMatch(/action needed/i)
      expect(msg.Subject).not.toBe('Your event is ready')
      expect(msg.TextBody).toContain('a Zoom meeting link')
      expect(msg.TextBody).toContain('a series')
      expect(msg.HtmlBody).toContain('a Zoom meeting link')
      expect(msg.HtmlBody).toContain('a series')
    })

    it('still links to where the organizer can add the missing details', async () => {
      await emailService.sendEventCreatedEmail('organizer@example.com', conversation, ['a Zoom meeting link'])

      const msg = sentMessage()
      const expectedUrl = `${config.adminAppHost}/login?redirectTo=/admin/eventAssistant/view/conv-123`
      expect(msg.TextBody).toContain(expectedUrl)
      expect(msg.HtmlBody).toContain(expectedUrl)
      expect(msg.HtmlBody.match(/href="/g)).toHaveLength(1)
    })

    it('uses the ready-to-run subject when nothing is missing', async () => {
      await emailService.sendEventCreatedEmail('organizer@example.com', conversation, [])

      expect(sentMessage().Subject).toBe('Your event is ready')
    })

    it('defaults to calendar-invite wording when no source is given', async () => {
      await emailService.sendEventCreatedEmail('organizer@example.com', conversation, [])

      expect(sentMessage().TextBody).toMatch(/calendar invite/i)
    })

    it('uses email wording instead of calendar-invite wording for source "email"', async () => {
      await emailService.sendEventCreatedEmail('organizer@example.com', conversation, [], 'email')

      const msg = sentMessage()
      expect(msg.TextBody).toMatch(/turned your email into an event/i)
      expect(msg.TextBody).not.toMatch(/calendar invite/i)
    })
  })

  describe('sendEventCreationFailedEmail', () => {
    it('sends to the given address and includes the reference ID when one is given', async () => {
      await emailService.sendEventCreationFailedEmail('organizer@cyber.harvard.edu', 'UID-ABC-123')

      expect(sendEmailSpy).toHaveBeenCalledTimes(1)
      const msg = sentMessage()
      expect(msg.To).toBe('organizer@cyber.harvard.edu')
      expect(msg.From).toBe(config.email.from)
      expect(msg.Subject).toEqual(expect.any(String))
      expect(msg.TextBody).toContain('UID-ABC-123')
      expect(msg.HtmlBody).toContain('UID-ABC-123')
      expect(msg.TextBody).not.toMatch(/at \w+\.\w+ \(/)
    })

    it('is tagged event-creation-failed', async () => {
      await emailService.sendEventCreationFailedEmail('organizer@cyber.harvard.edu', 'UID-ABC-123')

      expect(sentMessage().Tag).toBe('event-creation-failed')
    })

    it('omits the reference line when no reference ID is given', async () => {
      await emailService.sendEventCreationFailedEmail('organizer@cyber.harvard.edu')

      expect(sendEmailSpy).toHaveBeenCalledTimes(1)
      const msg = sentMessage()
      expect(msg.TextBody).not.toContain('undefined')
      expect(msg.HtmlBody).not.toContain('undefined')
    })
  })

  describe('sendOnDemandEventEmail', () => {
    const conversation = { _id: 'conv-123', conversationType: 'eventAssistant' }
    // What sendOnDemandEventEmail computes internally from `conversation` via eventPageUrl — not a
    // caller-supplied value, so tests assert against the same real config it would use.
    const eventPageUrl = `${config.adminAppHost}/login?redirectTo=/admin/eventAssistant/view/conv-123`
    const links = {
      moderator: {
        url: 'https://app.example.com/moderator/?conversationId=conv-123&channel=moderator%2Cabc',
        label: 'Moderator link',
        description: 'keep this one private'
      },
      participant: {
        url: 'https://app.example.com/assistant/?conversationId=conv-123&channel=chat%2Cxyz',
        label: 'Participant link',
        description: 'share with anyone joining'
      },
      presentation: {
        url: 'https://app.example.com/present/?conversationId=conv-123&channel=chat%2Cxyz',
        label: 'Presentation link',
        description: 'open on the shared screen'
      }
    }

    it('sends to the given address', async () => {
      await emailService.sendOnDemandEventEmail('organizer@cyber.harvard.edu', conversation, links)

      expect(sendEmailSpy).toHaveBeenCalledTimes(1)
      const msg = sentMessage()
      expect(msg.To).toBe('organizer@cyber.harvard.edu')
      expect(msg.From).toBe(config.email.from)
    })

    it('is tagged on-demand-event with tracking off, so the passcode links are never rewritten', async () => {
      await emailService.sendOnDemandEventEmail('organizer@cyber.harvard.edu', conversation, links)

      const msg = sentMessage()
      expect(msg.Tag).toBe('on-demand-event')
      expect(msg.TrackLinks).toBe('None')
      expect(msg.TrackOpens).toBe(false)
    })

    it('uses the instant-join subject and says Berkie is joining now, when no scheduledTime is given', async () => {
      await emailService.sendOnDemandEventEmail('organizer@cyber.harvard.edu', conversation, links)

      const msg = sentMessage()
      expect(msg.Subject).toBe('Berkie is joining your Zoom meeting')
      expect(msg.TextBody).toMatch(/joining.*now/i)
    })

    it('uses the scheduled subject and states the join time, when scheduledTime is given', async () => {
      const scheduledTime = new Date('2026-09-01T17:00:00Z')

      await emailService.sendOnDemandEventEmail('organizer@cyber.harvard.edu', { ...conversation, scheduledTime }, links)

      const msg = sentMessage()
      expect(msg.Subject).toBe('Berkie will join your Zoom meeting')
      expect(msg.TextBody).toContain(scheduledTime.toISOString())
      expect(msg.HtmlBody).toContain(scheduledTime.toISOString())
    })

    it('leads with the moderator link labeled private, and the participant link', async () => {
      await emailService.sendOnDemandEventEmail('organizer@cyber.harvard.edu', conversation, links)

      const msg = sentMessage()
      expect(msg.TextBody).toContain(links.moderator.url)
      expect(msg.TextBody).toContain(links.participant.url)
      expect(msg.TextBody).toMatch(/private/i)
      expect(msg.HtmlBody).toContain(links.moderator.url)
      expect(msg.HtmlBody).toContain(links.participant.url)
    })

    it('uses the shortUrl instead of the long url for a link that has one', async () => {
      const withShortUrl = { participant: { ...links.participant, shortUrl: 'https://brk.mn/spring-report' } }
      await emailService.sendOnDemandEventEmail('organizer@cyber.harvard.edu', conversation, withShortUrl)

      const msg = sentMessage()
      expect(msg.TextBody).toContain('https://brk.mn/spring-report')
      expect(msg.TextBody).not.toContain(links.participant.url)
      expect(msg.HtmlBody).toContain(`<a href="https://brk.mn/spring-report">https://brk.mn/spring-report</a>`)
    })

    it('omits the moderator link entirely when it is absent from the given links', async () => {
      const withoutModerator = { participant: links.participant, presentation: links.presentation }
      await emailService.sendOnDemandEventEmail('organizer@cyber.harvard.edu', conversation, withoutModerator)

      // 2 link hrefs (participant, presentation) + 1 for the event page link.
      expect(sentMessage().HtmlBody.match(/href="/g)).toHaveLength(3)
    })

    it('lists the presentation link after the participant link, labeled for the shared screen', async () => {
      await emailService.sendOnDemandEventEmail('organizer@cyber.harvard.edu', conversation, links)

      const msg = sentMessage()
      expect(msg.TextBody).toMatch(/Presentation link \(.*screen.*\): /i)
      expect(msg.HtmlBody).toContain(`<a href="${links.presentation.url}">`)
      expect(msg.TextBody.indexOf(links.presentation.url)).toBeGreaterThan(msg.TextBody.indexOf(links.participant.url))
      expect(msg.TextBody.indexOf(links.presentation.url)).toBeLessThan(msg.TextBody.indexOf(eventPageUrl))
    })

    it('includes the event page link last, labeled as where to edit the event', async () => {
      await emailService.sendOnDemandEventEmail('organizer@cyber.harvard.edu', conversation, links)

      const msg = sentMessage()
      expect(msg.TextBody).toContain(eventPageUrl)
      expect(msg.TextBody).toMatch(/edit/i)
      const [moderatorIndex, participantIndex, eventPageIndex] = [
        msg.TextBody.indexOf(links.moderator.url),
        msg.TextBody.indexOf(links.participant.url),
        msg.TextBody.indexOf(eventPageUrl)
      ]
      expect(eventPageIndex).toBeGreaterThan(moderatorIndex)
      expect(eventPageIndex).toBeGreaterThan(participantIndex)
    })
  })

  describe('sendOnDemandEventFailedEmail', () => {
    it('sends to the given address', async () => {
      await emailService.sendOnDemandEventFailedEmail('organizer@cyber.harvard.edu', 'noZoomLink')

      expect(sendEmailSpy).toHaveBeenCalledTimes(1)
      const msg = sentMessage()
      expect(msg.To).toBe('organizer@cyber.harvard.edu')
      expect(msg.From).toBe(config.email.from)
    })

    it('is tagged on-demand-event-failed', async () => {
      await emailService.sendOnDemandEventFailedEmail('organizer@cyber.harvard.edu', 'noZoomLink')

      expect(sentMessage().Tag).toBe('on-demand-event-failed')
    })

    it('tells the sender no Zoom link was found, for reason noZoomLink', async () => {
      await emailService.sendOnDemandEventFailedEmail('organizer@cyber.harvard.edu', 'noZoomLink')

      const msg = sentMessage()
      expect(msg.TextBody).toMatch(/zoom link/i)
      expect(msg.TextBody).not.toMatch(/invalid/i)
    })

    it('tells the sender the Zoom link was not valid, for reason invalidZoomLink', async () => {
      await emailService.sendOnDemandEventFailedEmail('organizer@cyber.harvard.edu', 'invalidZoomLink')

      const msg = sentMessage()
      expect(msg.TextBody).toMatch(/zoom link/i)
      expect(msg.TextBody).toMatch(/valid/i)
    })

    it('includes no error internals in the body', async () => {
      await emailService.sendOnDemandEventFailedEmail('organizer@cyber.harvard.edu', 'noZoomLink')

      const msg = sentMessage()
      expect(msg.TextBody).not.toMatch(/at \w+\.\w+ \(/)
      expect(msg.HtmlBody).not.toMatch(/at \w+\.\w+ \(/)
    })

    it('tells the sender to state a time, not to resend a Zoom link, for reason relayOrganizerNeedsScheduledTime', async () => {
      await emailService.sendOnDemandEventFailedEmail('organizer@cyber.harvard.edu', 'relayOrganizerNeedsScheduledTime')

      const msg = sentMessage()
      expect(msg.TextBody).toMatch(/date or time/i)
      expect(msg.TextBody).not.toMatch(/zoom link/i)
    })

    it('tells the sender their stated time has passed, not that none was found, for reason relayOrganizerTimeUnusable', async () => {
      await emailService.sendOnDemandEventFailedEmail('organizer@cyber.harvard.edu', 'relayOrganizerTimeUnusable')

      const msg = sentMessage()
      expect(msg.TextBody).toMatch(/already passed/i)
      expect(msg.TextBody).not.toMatch(/zoom link/i)
    })
  })

  describe('buildMemberInviteEmail', () => {
    const token = 'abc.def.ghi'

    it('links to the invite path with the token in the query string, in both text and html', () => {
      const msg = emailService.buildMemberInviteEmail('Jane Doe', 'Community Room', token)

      const expectedUrl = `${config.adminAppHost}${config.invitePath}?token=${token}`
      expect(msg.subject).toEqual(expect.any(String))
      expect(msg.text).toContain(expectedUrl)
      expect(msg.html).toContain(expectedUrl)
      expect(msg.text).not.toContain(`#token=`)
      expect(msg.html).not.toContain(`#token=`)
    })

    it('greets the person by name and names the room', () => {
      const msg = emailService.buildMemberInviteEmail('Jane Doe', 'Community Room', token)

      expect(msg.text).toContain('Jane Doe')
      expect(msg.html).toContain('Jane Doe')
      expect(msg.text).toContain('Community Room')
      expect(msg.subject).toContain('Community Room')
    })

    it('HTML-escapes names and room names so a CSV value cannot inject markup', () => {
      const msg = emailService.buildMemberInviteEmail('<b>Jane</b> & "Doe"', 'Room <script>', token)

      expect(msg.html).not.toContain('<b>Jane</b>')
      expect(msg.html).not.toContain('<script>')
      expect(msg.html).toContain('&lt;b&gt;Jane&lt;/b&gt;')
      // The plain-text body needs no escaping and keeps the value as-is.
      expect(msg.text).toContain('<b>Jane</b> & "Doe"')
    })

    it('tells the person the link is personal and how long it lasts', () => {
      const msg = emailService.buildMemberInviteEmail('Jane Doe', 'Community Room', token)

      expect(msg.text).toContain(`${config.jwt.inviteExpirationDays} days`)
      expect(msg.text).toMatch(/link is (just )?for you|personal|do not forward|don't forward/i)
    })
  })

  describe('sendMemberInviteBatch', () => {
    let batchSpy

    beforeEach(() => {
      batchSpy = jest
        .spyOn(emailService.client, 'sendEmailBatch')
        .mockResolvedValue([{ ErrorCode: 0, Message: 'OK' }] as never)
    })

    afterEach(() => {
      batchSpy.mockRestore()
    })

    it('sends via the Postmark batch API with tracking off and the member-invite tag', async () => {
      await emailService.sendMemberInviteBatch([
        { membershipId: 'm1', to: 'jane@example.com', name: 'Jane Doe', roomName: 'Community Room', token: 'tok' }
      ])

      expect(batchSpy).toHaveBeenCalledTimes(1)
      const [messages] = batchSpy.mock.calls[0]
      expect(messages).toHaveLength(1)
      expect(messages[0].To).toBe('jane@example.com')
      expect(messages[0].Tag).toBe('member-invite')
      expect(messages[0].TrackOpens).toBe(false)
      expect(messages[0].TrackLinks).toBe('None')
      expect(messages[0].MessageStream).toBe('outbound')
    })

    it('returns success:true for ErrorCode 0 and success:false with error for non-zero', async () => {
      batchSpy.mockResolvedValue([
        { ErrorCode: 0, Message: 'OK' },
        { ErrorCode: 406, Message: 'Inactive recipient' }
      ] as never)

      const results = await emailService.sendMemberInviteBatch([
        { membershipId: 'm1', to: 'ok@example.com', name: 'Alice', roomName: 'Room', token: 't1' },
        { membershipId: 'm2', to: 'bad@example.com', name: 'Bob', roomName: 'Room', token: 't2' }
      ])

      expect(results[0]).toEqual({ membershipId: 'm1', success: true })
      expect(results[1]).toEqual({ membershipId: 'm2', success: false, error: 'Inactive recipient' })
    })

    it('splits recipients into Postmark-sized chunks of 500 and returns results in the original order', async () => {
      const invites = Array.from({ length: 501 }, (_, i) => ({
        membershipId: `m${i}`,
        to: `person${i}@example.com`,
        name: `Person ${i}`,
        roomName: 'Room',
        token: `t${i}`
      }))
      batchSpy.mockImplementation(async (messages: postmark.Message[]) =>
        messages.map((m) =>
          m.To === 'person500@example.com'
            ? { ErrorCode: 406, Message: 'Inactive recipient' }
            : { ErrorCode: 0, Message: 'OK' }
        )
      )

      const results = await emailService.sendMemberInviteBatch(invites)

      expect(batchSpy).toHaveBeenCalledTimes(2)
      expect(batchSpy.mock.calls[0][0]).toHaveLength(500)
      expect(batchSpy.mock.calls[1][0]).toHaveLength(1)
      expect(results).toHaveLength(501)
      expect(results[0]).toEqual({ membershipId: 'm0', success: true })
      expect(results[500]).toEqual({ membershipId: 'm500', success: false, error: 'Inactive recipient' })
    })

    describe('when a whole chunk fails', () => {
      const invites = Array.from({ length: 501 }, (_, i) => ({
        membershipId: `m${i}`,
        to: `person${i}@example.com`,
        name: `Person ${i}`,
        roomName: 'Room',
        token: `t${i}`
      }))
      let errorSpy

      beforeEach(() => {
        errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined as never)
      })

      afterEach(() => {
        errorSpy.mockRestore()
      })

      it('keeps the results of chunks that already sent and marks only the failed chunk', async () => {
        batchSpy
          .mockResolvedValueOnce(Array.from({ length: 500 }, () => ({ ErrorCode: 0, Message: 'OK' })) as never)
          .mockRejectedValueOnce(new postmark.Errors.ServiceUnavailablerError('Service unavailable', 0, 503) as never)

        const results = await emailService.sendMemberInviteBatch(invites)

        expect(results).toHaveLength(501)
        expect(results[0]).toEqual({ membershipId: 'm0', success: true })
        expect(results[499]).toEqual({ membershipId: 'm499', success: true })
        expect(results[500]).toMatchObject({ membershipId: 'm500', success: false, retryable: true })
      })

      it('marks a failure that a retry would not fix as not retryable', async () => {
        batchSpy.mockRejectedValue(new postmark.Errors.InvalidAPIKeyError('Bad token', 10, 401) as never)

        const results = await emailService.sendMemberInviteBatch(invites.slice(0, 1))

        expect(results).toEqual([expect.objectContaining({ membershipId: 'm0', success: false, retryable: false })])
      })

      it('logs the failure without any recipient address', async () => {
        batchSpy.mockRejectedValue(new postmark.Errors.ServiceUnavailablerError('person0@example.com', 0, 503) as never)

        await emailService.sendMemberInviteBatch(invites.slice(0, 1))

        expect(errorSpy).toHaveBeenCalledTimes(1)
        expect(errorSpy.mock.calls[0][0]).not.toContain('@example.com')
      })
    })

    it('places the token in the query string of the invite URL, not the fragment', async () => {
      await emailService.sendMemberInviteBatch([
        { membershipId: 'm1', to: 'jane@example.com', name: 'Jane', roomName: 'Room', token: 'mytoken' }
      ])

      const [messages] = batchSpy.mock.calls[0]
      expect(messages[0].TextBody).toContain('?token=mytoken')
      expect(messages[0].TextBody).not.toContain('#')
      expect(messages[0].HtmlBody).toContain('?token=mytoken')
      expect(messages[0].HtmlBody).not.toContain('#token=')
    })
  })
})
