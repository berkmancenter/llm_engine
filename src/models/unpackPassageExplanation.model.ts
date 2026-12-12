import mongoose from 'mongoose'
import { toJSON } from './plugins/index.js'
import { IUnpackPassageExplanation, UNPACK_EXPLANATION_STATUSES, UNPACK_VISUAL_STATUSES } from '../types/index.types.js'

export const unpackRangeSchema = new mongoose.Schema(
  {
    startMessageId: { type: mongoose.SchemaTypes.ObjectId, ref: 'Message', required: true },
    startOffset: { type: Number, required: true },
    endMessageId: { type: mongoose.SchemaTypes.ObjectId, ref: 'Message', required: true },
    endOffset: { type: Number, required: true }
  },
  { _id: false }
)

const unpackPassageExplanationSchema = new mongoose.Schema<IUnpackPassageExplanation>(
  {
    conversation: { type: mongoose.SchemaTypes.ObjectId, ref: 'Conversation', required: true, index: true },
    passageKey: { type: String, required: true, unique: true },
    range: { type: unpackRangeSchema },
    chunkIds: { type: [mongoose.SchemaTypes.ObjectId], ref: 'Message', default: [] },
    quote: { type: String, default: '' },
    passage: { start: Date, end: Date },
    status: { type: String, enum: UNPACK_EXPLANATION_STATUSES, required: true },
    generatingSince: { type: Date },
    // The latest transcript moment the AI model saw; a row written right after the passage was spoken saw little
    contextUntil: { type: Date },
    whatTheyreSaying: { type: String },
    whyItMatters: { type: String },
    headline: { type: String },
    visual: {
      type: new mongoose.Schema({ description: String, altText: String }, { _id: false }),
      default: undefined
    },
    visualStatus: { type: String, enum: UNPACK_VISUAL_STATUSES },
    visualDrawingSince: { type: Date },
    visualFailedAt: { type: Date },
    visualImage: {
      type: new mongoose.Schema(
        // Base64 images run to megabytes, and most reads of this row are previews that never show one
        { data: { type: String, select: false }, mimeType: String, altText: String },
        { _id: false }
      ),
      default: undefined
    },
    visualCards: {
      type: [
        {
          message: { type: mongoose.SchemaTypes.ObjectId, ref: 'Message' },
          channel: { type: mongoose.SchemaTypes.ObjectId, ref: 'Channel' },
          _id: false
        }
      ],
      default: undefined
    }
  },
  { timestamps: true }
)

unpackPassageExplanationSchema.plugin(toJSON)

const UnpackPassageExplanation = mongoose.model<IUnpackPassageExplanation>(
  'UnpackPassageExplanation',
  unpackPassageExplanationSchema
)
export default UnpackPassageExplanation
