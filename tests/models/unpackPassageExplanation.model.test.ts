import mongoose from 'mongoose'
import setupIntTest from '../utils/setupIntTest.js'
import UnpackPassageExplanation from '../../src/models/unpackPassageExplanation.model.js'

setupIntTest()

const generating = () => ({
  conversation: new mongoose.Types.ObjectId(),
  passageKey: `${new mongoose.Types.ObjectId()}:0-${new mongoose.Types.ObjectId()}:12`,
  chunkIds: [new mongoose.Types.ObjectId()],
  quote: 'Missing it eats the error budget.',
  status: 'generating',
  generatingSince: new Date()
})

describe('UnpackPassageExplanation model', () => {
  beforeAll(async () => {
    await UnpackPassageExplanation.syncIndexes()
  })

  it('saves a passage that is still being explained, before any AI output exists', async () => {
    const saved = await UnpackPassageExplanation.create(generating())

    expect(saved.status).toBe('generating')
    expect(saved.whatTheyreSaying).toBeUndefined()
  })

  it('keeps one explanation per passage, so two requests at once cannot both call the AI model', async () => {
    const first = generating()
    await UnpackPassageExplanation.create(first)

    await expect(UnpackPassageExplanation.create({ ...generating(), passageKey: first.passageKey })).rejects.toThrow(
      /duplicate key/
    )
  })

  it.each(['conversation', 'passageKey', 'status'])('requires %s', async (field) => {
    const explanation = generating()
    delete explanation[field]

    await expect(UnpackPassageExplanation.create(explanation)).rejects.toThrow(mongoose.Error.ValidationError)
  })

  it('stores a ready explanation with no visual', async () => {
    const saved = await UnpackPassageExplanation.create({
      ...generating(),
      status: 'ready',
      whatTheyreSaying: 'Missing the target uses up the budget for mistakes.',
      whyItMatters: 'It explains why feature work stops.',
      headline: "What the speaker meant by 'error budget'",
      visual: null
    })

    expect(saved.visual).toBeNull()
  })
  it('leaves the base64 image out of reads unless it is asked for', async () => {
    const { _id } = await UnpackPassageExplanation.create({
      ...generating(),
      visualStatus: 'drawn',
      visualImage: { data: 'ZHJhd24taW1hZ2U=', mimeType: 'image/png', altText: 'A falling line.' }
    })

    const plain = await UnpackPassageExplanation.findById(_id)
    const withImage = await UnpackPassageExplanation.findById(_id).select('+visualImage.data')

    expect(plain!.visualImage).toMatchObject({ mimeType: 'image/png', altText: 'A falling line.' })
    expect(plain!.visualImage!.data).toBeUndefined()
    expect(withImage!.visualImage!.data).toBe('ZHJhd24taW1hZ2U=')
  })
})
