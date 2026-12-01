import { jest } from '@jest/globals'
import request from 'supertest'
import httpStatus from 'http-status'
import mongoose from 'mongoose'
import app from '../../src/app.js'
import setupIntTest from '../utils/setupIntTest.js'
import Conversation from '../../src/models/conversation.model.js'
import ArtifactVersion from '../../src/models/artifact.model/version.js'
import { DOCUMENT_ARTIFACT } from '../../src/models/artifact.model/documentArtifact.js'
import { CONCEPT_GRAPH_ARTIFACT } from '../../src/models/artifact.model/conceptGraphArtifact.js'
import websocketGateway from '../../src/websockets/websocketGateway.js'
import { insertUsers, userOne, participant } from '../fixtures/user.fixture.js'
import { userOneAccessToken, participantAccessToken } from '../fixtures/token.fixture.js'
import { newPublicTopic, insertTopics } from '../fixtures/topic.fixture.js'

/*
 * The one place a topic's passcode reaches below the topic: a series viewer may read the concept graphs of that
 * topic's own events, by id. Everything else stays as artifacts.test.ts and artifact.service.test.ts pin it.
 */
setupIntTest()

const broadcastSpy = jest.spyOn(websocketGateway, 'broadcastArtifactVersion')

beforeAll(async () => {
  await ArtifactVersion.syncIndexes()
})
afterAll(() => {
  broadcastSpy.mockRestore()
})

const eventPayload = {
  concepts: [
    { id: 'c-a', label: 'Alpha', provenance: { conversationId: 'x', messageId: 'm-secret-1', pseudonym: 'Bold Aardvark' } },
    { id: 'c-b', label: 'Beta' }
  ],
  contributions: [
    { id: 'k1', kind: 'relates to', concepts: ['c-a', 'c-b'], provenance: { conversationId: 'x', messageId: 'm-secret-2' } }
  ],
  originPrompts: [{ id: 'p1', text: 'What matters?', provenance: { messageId: 'm-secret-3' } }],
  /* An event graph is folded to the cap like the series: its records pass the same validation and reach every reader. */
  foldedConcepts: [
    {
      id: 'f1',
      label: 'Gamma',
      foldedInto: 'c-a',
      gloss: 'A narrower case.',
      conversationIds: ['x'],
      contributions: ['k1'],
      forced: true
    }
  ]
}
const seriesPayload = { concepts: [{ id: 'c-a', label: 'Alpha' }], contributions: [], originPrompts: [] }

let topic
let otherTopic
let conversation
let otherConversation
let topicPasscode: string
let seriesId: string
let eventId: string
let eventPasscode: string
let documentId: string
let otherEventId: string
let otherTopicPasscode: string

const post = async (body) => {
  const res = await request(app)
    .post('/v1/artifacts')
    .set('Authorization', `Bearer ${userOneAccessToken}`)
    .send(body)
    .expect(httpStatus.CREATED)
  return res.body
}

beforeEach(async () => {
  broadcastSpy.mockReset()
  broadcastSpy.mockResolvedValue(undefined)
  await insertUsers([userOne, participant])
  topic = newPublicTopic()
  topic.owner = userOne._id
  otherTopic = { ...newPublicTopic(), _id: new mongoose.Types.ObjectId(), name: 'other', slug: 'other', owner: userOne._id }
  await insertTopics([topic, otherTopic])
  conversation = await Conversation.create({ name: 'Session one', slug: 's1', owner: userOne._id, topic: topic._id })
  otherConversation = await Conversation.create({ name: 'Elsewhere', slug: 's2', owner: userOne._id, topic: otherTopic._id })

  const series = await post({
    type: CONCEPT_GRAPH_ARTIFACT,
    topicId: topic._id.toString(),
    title: 'Series',
    payload: seriesPayload
  })
  seriesId = series.id
  topicPasscode = series.artifactPasscode
  const event = await post({
    type: CONCEPT_GRAPH_ARTIFACT,
    conversationId: conversation._id.toString(),
    title: 'Event',
    payload: eventPayload
  })
  eventId = event.id
  eventPasscode = event.artifactPasscode
  const doc = await post({
    type: DOCUMENT_ARTIFACT,
    conversationId: conversation._id.toString(),
    title: 'Notes',
    payload: { body: 'Private notes of the event.' }
  })
  documentId = doc.id
  const other = await post({
    type: CONCEPT_GRAPH_ARTIFACT,
    conversationId: otherConversation._id.toString(),
    title: 'Other event',
    payload: eventPayload
  })
  otherEventId = other.id
  const otherSeries = await post({
    type: CONCEPT_GRAPH_ARTIFACT,
    topicId: otherTopic._id.toString(),
    title: 'Other series',
    payload: seriesPayload
  })
  otherTopicPasscode = otherSeries.artifactPasscode
})

const read = (path: string, passcode?: string, token = participantAccessToken) =>
  request(app)
    .get(`/v1/artifacts/${path}`)
    .query(passcode ? { artifactPasscode: passcode } : {})
    .set('Authorization', `Bearer ${token}`)

describe('reading an event concept graph with the series passcode', () => {
  it('opens the event graph of a conversation in the topic, without message pointers', async () => {
    const res = await read(eventId, topicPasscode).expect(httpStatus.OK)

    expect(res.body.type).toBe(CONCEPT_GRAPH_ARTIFACT)
    expect(res.body.scope).toBe('conversation')
    const { payload } = res.body.currentVersion
    expect(payload.concepts.map((c) => c.label)).toEqual(['Alpha', 'Beta'])
    expect(payload.concepts[0].provenance).toEqual({ conversationId: 'x' })
    expect(payload.foldedConcepts).toEqual([
      expect.objectContaining({ label: 'Gamma', foldedInto: 'c-a', contributions: ['k1'], forced: true })
    ])
    expect(JSON.stringify(res.body)).not.toMatch(/messageId|pseudonym|m-secret/)
  })

  it('opens its version history and a numbered version the same way', async () => {
    await request(app)
      .post(`/v1/artifacts/${eventId}/versions`)
      .set('Authorization', `Bearer ${userOneAccessToken}`)
      .send({ payload: eventPayload })
      .expect(httpStatus.CREATED)

    const list = await read(`${eventId}/versions`, topicPasscode).expect(httpStatus.OK)
    expect(list.body.results).toHaveLength(2)
    const one = await read(`${eventId}/versions/1`, topicPasscode).expect(httpStatus.OK)
    expect(one.body.payload.concepts).toHaveLength(2)
    expect(JSON.stringify([list.body, one.body])).not.toMatch(/messageId|pseudonym|m-secret/)
  })

  it('still gives the event passcode holder and the owner the full graph', async () => {
    const withEventKey = await read(eventId, eventPasscode).expect(httpStatus.OK)
    expect(withEventKey.body.currentVersion.payload.concepts[0].provenance.messageId).toBe('m-secret-1')
    const owner = await read(eventId, undefined, userOneAccessToken).expect(httpStatus.OK)
    expect(owner.body.currentVersion.payload.concepts[0].provenance.messageId).toBe('m-secret-1')
  })

  it('is refused with no passcode or a wrong one, and still needs a signed-in user', async () => {
    await read(eventId).expect(httpStatus.FORBIDDEN)
    await read(eventId, 'wrong-code').expect(httpStatus.FORBIDDEN)
    // sign-in is still required, as for the series graph itself
    await request(app)
      .get(`/v1/artifacts/${eventId}`)
      .query({ artifactPasscode: topicPasscode })
      .expect(httpStatus.UNAUTHORIZED)
  })

  it('does not open another artifact type of the same conversation', async () => {
    await read(documentId, topicPasscode).expect(httpStatus.FORBIDDEN)
    await read(`${documentId}/versions`, topicPasscode).expect(httpStatus.FORBIDDEN)
    await read(`${documentId}/versions/1`, topicPasscode).expect(httpStatus.FORBIDDEN)
  })

  it('does not open an event graph of a conversation in another topic', async () => {
    await read(otherEventId, topicPasscode).expect(httpStatus.FORBIDDEN)
    // and that other topic's own key opens it, but not this topic's
    await read(otherEventId, otherTopicPasscode).expect(httpStatus.OK)
    await read(eventId, otherTopicPasscode).expect(httpStatus.FORBIDDEN)
  })

  it('stops opening an event graph once its conversation has left the topic', async () => {
    await Conversation.updateOne({ _id: conversation._id }, { $set: { topic: otherTopic._id } })
    await read(eventId, topicPasscode).expect(httpStatus.FORBIDDEN)
  })

  it('answers an unknown id exactly as it answers a refusal', async () => {
    const unknown = await read(new mongoose.Types.ObjectId().toString(), topicPasscode).expect(httpStatus.FORBIDDEN)
    const refused = await read(documentId, topicPasscode).expect(httpStatus.FORBIDDEN)
    expect(unknown.body.message).toBe(refused.body.message)
  })

  it("does not widen listings: a conversation list still needs that conversation's own passcode", async () => {
    await request(app)
      .get('/v1/artifacts')
      .query({ conversationId: conversation._id.toString(), artifactPasscode: topicPasscode })
      .set('Authorization', `Bearer ${participantAccessToken}`)
      .expect(httpStatus.FORBIDDEN)
    const topicList = await request(app)
      .get('/v1/artifacts')
      .query({ topicId: topic._id.toString(), artifactPasscode: topicPasscode })
      .set('Authorization', `Bearer ${participantAccessToken}`)
      .expect(httpStatus.OK)
    expect(topicList.body.map((a) => a.id)).toEqual([seriesId])
  })

  it('never lets the passcode write', async () => {
    await request(app)
      .post(`/v1/artifacts/${eventId}/versions`)
      .query({ artifactPasscode: topicPasscode })
      .set('Authorization', `Bearer ${participantAccessToken}`)
      .send({ payload: eventPayload })
      .expect(httpStatus.FORBIDDEN)
  })
})
