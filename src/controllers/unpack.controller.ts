import httpStatus from 'http-status'
import catchAsync from '../utils/catchAsync.js'
import parseChannelParams from '../utils/channelParams.js'
import { unpackService } from '../services/index.js'

const previewPassage = catchAsync(async (req, res) => {
  const { transcriptPasscode, ...selection } = req.body
  const preview = await unpackService.previewPassage(req.params.conversationId, req.user, selection, transcriptPasscode)
  res.status(httpStatus.OK).send(preview)
})

const sendPassage = catchAsync(async (req, res) => {
  const { destination, transcriptPasscode, ...selection } = req.body
  const result = await unpackService.sendPassage(
    req.params.conversationId,
    req.user,
    selection,
    destination,
    transcriptPasscode
  )
  res.status(httpStatus.ACCEPTED).send(result)
})

const sharePassage = catchAsync(async (req, res) => {
  const { messageId, transcriptPasscode, chatPasscode } = req.body
  const result = await unpackService.sharePassage(req.params.conversationId, req.user, messageId, {
    transcriptPasscode,
    chatPasscode
  })
  res.status(httpStatus.ACCEPTED).send(result)
})

const listAskedPassages = catchAsync(async (req, res) => {
  const result = await unpackService.listAskedPassages(req.params.conversationId, parseChannelParams(req.query.channel))
  res.status(httpStatus.OK).send(result)
})

export { previewPassage, sendPassage, sharePassage, listAskedPassages }
