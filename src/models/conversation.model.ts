import mongoose, { HydratedDocument, Model } from 'mongoose'
import slugify from 'slugify'

import { toJSON, paginate, lock, hasPdf } from './plugins/index.js'
import { IConversation, Profile, Resource } from '../types/index.types.js'
import Message from './message.model.js'
// circular with this model (messageVisibility reads Conversation); only used inside methods, so safe
import { hiddenMessagesMatch } from '../utils/messageVisibility.js'
import transcriptSchema from './schemas/transcript.schema.js'
import announcementSchema from './schemas/announcement.schema.js'
import postEventAnalysisSchema from './schemas/postEventAnalysis.schema.js'

interface ConversationMethods {
  messageCount(): number
}

type ConversationModel = Model<IConversation, Record<string, never>, ConversationMethods>

/* Resources are embedded rather than standalone: they are never queried outside their
   conversation, have no independent lifecycle, and cascade-delete naturally with the parent. */
const resourceSchema = new mongoose.Schema<Resource>({
  source: { type: String, enum: ['speaker', 'ai'], required: true },
  category: { type: String, enum: ['required', 'referenced', 'suggested'], required: true },
  type: { type: String, enum: ['static', 'liveSheet', 'livePage', 'searchDomain'], default: 'static' },
  title: { type: String, required: true },
  authors: { type: [String] },
  year: { type: String },
  url: { type: String },
  fileName: { type: String, private: true },
  citation: { type: String },
  description: { type: String },
  summary: { type: String },
  relevanceReason: { type: String },
  participantVisible: { type: Boolean, default: true },
  addedAt: { type: Date, default: Date.now }
})
resourceSchema.plugin(toJSON)
/* hasPdf must run after toJSON so it can read fileName from doc after toJSON
   has already stripped it from ret. */
resourceSchema.plugin(hasPdf)

const profileSchema = new mongoose.Schema<Profile>(
  {
    name: {
      type: String,
      required: true
    },
    bio: {
      type: String,
      required: false
    },
    alternateName: {
      type: String,
      required: false
    }
  },
  {
    _id: false
  }
)

const conversationSchema = new mongoose.Schema<IConversation, ConversationModel>(
  {
    name: {
      type: String,
      required: true,
      trim: true
    },
    slug: {
      type: String,
      required: true,
      trim: true,
      index: true
    },
    description: {
      type: String,
      trim: true
    },
    moderators: { type: [profileSchema], default: [] },
    presenters: { type: [profileSchema], default: [] },
    conversationType: {
      type: String,
      trim: true,
      required: false
    },
    platforms: {
      type: [String],
      required: false,
      default: []
    },
    eventLinks: {
      type: mongoose.SchemaTypes.Mixed,
      required: false
    },
    locked: {
      type: Boolean,
      default: false,
      index: true
    },
    enableAgents: {
      type: Boolean,
      default: false,
      index: true
    },
    enableDMs: {
      type: [String],
      enum: ['users', 'agents'],
      default: [],
      index: true
    },
    active: {
      type: Boolean,
      default: false
    },
    /* Fail-closed default: an unsaved or bypassed-service-layer conversation is treated as
       Draft until conversation.service explicitly computes and sets the real value. */
    draft: {
      type: Boolean,
      default: true
    },
    /* Set only at creation (see createConversation); update never touches it, so this can't
       flip on or off mid-conversation — see IConversation.useRealNames. */
    useRealNames: {
      type: Boolean,
      default: false
    },
    /* When true, only users with a ConversationMembership record for this conversation may
       read messages, post, or join. Set only at creation from the body or the conversation
       type's default (see ConversationType.enforceMembership); update never touches it. */
    enforceMembership: {
      type: Boolean,
      default: false
    },
    /* Authors an admin has hidden in this conversation (hide-all). Kept on the conversation
       rather than ConversationMembership: a membership row only exists for enforceMembership
       conversations and is keyed by email, while this is keyed on the message `owner` id for any
       conversation, and the conversation is already read on every hidden-state lookup. `private`
       keeps the list out of every toJSON. */
    hiddenAuthors: {
      type: [mongoose.SchemaTypes.ObjectId],
      ref: 'BaseUser',
      default: [],
      private: true
    },
    /* Read key for this conversation's artifacts, the conversation-scoped twin of
       Topic.artifactPasscode. Minted on first artifact creation, so no existing
       conversation needed a migration. `private: true` keeps it out of every toJSON
       response; findByIdFull uses toObject instead, so it strips this for non-owners
       explicitly alongside the channel passcodes. */
    artifactPasscode: {
      type: String,
      private: true
    },
    owner: {
      type: mongoose.SchemaTypes.ObjectId,
      ref: 'BaseUser',
      required: true,
      private: false,
      index: true
    },
    topic: {
      type: mongoose.SchemaTypes.ObjectId,
      ref: 'Topic',
      // Optional so a draft created from an inbound invite with no matching Topic can be saved with a
      // blank topic for the organizer to fill in. Non-draft conversations still get one at creation.
      index: true
    },
    // How this conversation was created, when not the standard event-creation form. Deliberately
    // untyped (Mixed) rather than a fixed sub-schema, so a future creation path can store whatever
    // shape it needs without a migration; see the 'source.inviteUid' index below for the one shape
    // in use today.
    source: {
      type: mongoose.SchemaTypes.Mixed
    },
    scheduledTime: {
      type: Date
    },
    scheduledEndTime: {
      type: Date
    },
    // Minutes before scheduledTime that the preEvent window opens
    preEventMinutes: {
      type: Number
    },
    startTime: {
      type: Date
    },
    endTime: {
      type: Date
    },
    experimental: {
      type: Boolean,
      default: false
    },
    // Which analytics source holds this event's data, by name. A Matomo "segment"
    // is a saved filter that isolates this event's visits, e.g. { matomo: "<segment id>" }.
    analyticsRefs: {
      type: Map,
      of: String,
      default: undefined
    },
    transcript: transcriptSchema,
    adapters: [{ type: mongoose.SchemaTypes.ObjectId, ref: 'Adapter' }],
    followers: [{ type: mongoose.SchemaTypes.ObjectId, ref: 'Follower' }],
    agents: [{ type: mongoose.SchemaTypes.ObjectId, ref: 'Agent' }],
    channels: [{ type: mongoose.SchemaTypes.ObjectId, ref: 'Channel' }],
    experiments: [{ type: mongoose.SchemaTypes.ObjectId, ref: 'Experiments' }],
    autoStop: {
      type: Boolean,
      default: true
    },
    properties: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },
    features: {
      type: [mongoose.Schema.Types.Mixed],
      default: []
    },
    resources: {
      type: [resourceSchema],
      default: []
    },
    announcements: {
      type: [announcementSchema],
      default: []
    },
    postEventAnalysis: {
      type: postEventAnalysisSchema,
      default: undefined
    },
    goals: {
      type: [String],
      default: undefined
    },
    conversationContext: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined
    },
    behaviorPolicy: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined
    }
  },
  {
    timestamps: true
  }
)

// virtual to allow messages to be populated in when desired
conversationSchema.virtual('messages', {
  ref: 'Message',
  localField: '_id',
  foreignField: 'conversation',
  justOne: false,
  options: { sort: { createdAt: 1 } }
})

// count related messages when desired
// default to visible, no replies, and not admin-hidden (participant audience: a count is not per viewer,
// so it never includes what any non-admin could not see)
conversationSchema.method('messageCount', async function (query) {
  return Message.countDocuments({
    visible: true,
    parentMessage: null,
    ...query,
    ...(await hiddenMessagesMatch(this._id, 'participant')),
    conversation: this._id
  }).exec()
})

// add plugin that converts mongoose to json
conversationSchema.plugin(toJSON)
conversationSchema.plugin(paginate)
conversationSchema.plugin(lock)
// index timestamps
conversationSchema.index({ createdAt: 1 })
conversationSchema.index({ updatedAt: 1 })
// Explicit path index: source is Mixed, so it has no fixed sub-schema to hang a field-level
// index off of. Non-unique: most conversations have no invite UID at all, and a unique index
// would treat every missing value as a colliding duplicate. Dedup against webhook retries
// happens in createConversationFromInvite (a findOne before create), not via a DB constraint.
conversationSchema.index({ 'source.inviteUid': 1 })
// Same reasoning as source.inviteUid above, for the plain-email path's dedup key
// (createConversationFromEmail).
conversationSchema.index({ 'source.messageId': 1 })
conversationSchema.pre('validate', function (next) {
  this.slug = slugify(this.name)
  next()
})
conversationSchema.post('findOne', async (doc) => {
  if (doc?.enableAgents) await doc?.populate('agents')
})

export type ConversationDocument = HydratedDocument<IConversation> & ConversationMethods
const Conversation = mongoose.model<IConversation, ConversationModel>('Conversation', conversationSchema)
export default Conversation
