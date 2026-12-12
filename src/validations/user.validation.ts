import Joi from 'joi'
import { password, objectId } from './custom.validation.js'
import { assignableRoles } from '../config/roles.js'

const createUser = {
  body: Joi.object().keys({
    username: Joi.string(),
    password: Joi.string().custom(password),
    pseudonym: Joi.string().required(),
    token: Joi.string().required()
  })
}
const updateUser = {
  body: Joi.object().keys({
    userId: Joi.string().required(),
    username: Joi.string(),
    password: Joi.string().custom(password),
    email: Joi.string()
  })
}
const registerRealName = {
  body: Joi.object().keys({
    conversationId: Joi.string().custom(objectId).required(),
    realName: Joi.string().trim().min(1).required()
  })
}
const addPseudonym = {
  body: Joi.object().keys({
    pseudonym: Joi.string().required(),
    token: Joi.string().required()
  })
}
const updateUserRole = {
  params: Joi.object().keys({
    targetUserId: Joi.string().custom(objectId).required()
  }),
  body: Joi.object().keys({
    role: Joi.string()
      .valid(...assignableRoles)
      .required()
  })
}
const getUsers = {
  query: Joi.object().keys({
    name: Joi.string(),
    role: Joi.string(),
    sortBy: Joi.string(),
    limit: Joi.number().integer(),
    page: Joi.number().integer()
  })
}
const getUser = {
  params: Joi.object().keys({
    userId: Joi.string().custom(objectId)
  })
}
const deleteUser = {
  params: Joi.object().keys({
    userId: Joi.string().custom(objectId)
  })
}

const getPreferences = {
  params: Joi.object().keys({
    userId: Joi.string().custom(objectId)
  })
}

const updatePreferences = {
  params: Joi.object().keys({
    userId: Joi.string().custom(objectId)
  }),
  body: Joi.object().keys({
    visualResponse: Joi.boolean(),
    // Removed preference that older clients still send with every save; dropped so the rest of the save goes through
    jargonClarification: Joi.any().strip()
  })
}

const userValidation = {
  createUser,
  updateUser,
  updateUserRole,
  getUsers,
  getUser,
  deleteUser,
  addPseudonym,
  registerRealName,
  getPreferences,
  updatePreferences
}
export default userValidation
