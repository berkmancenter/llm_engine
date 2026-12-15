import path from 'path'
import fs from 'fs'
import rag from './rag.js'
import logger from '../../config/logger.js'
import config from '../../config/config.js'
import { Resource } from '../../types/index.types.js'

export const BACKGROUND_DOCS_BASE = path.join(config.ragDocumentsPath, 'background')

export const conversationCollectionName = (conversationId: string) => `background-${conversationId}`

const resourceFilePath = (conversationId: string, fileName: string) =>
  path.join(BACKGROUND_DOCS_BASE, conversationId, fileName)

export function buildFullCitation(resource: Resource) {
  return resource.citation || [resource.title, resource.authors?.join(', '), resource.year].filter(Boolean).join(', ')
}

async function loadPdfIntoCollection(collectionName: string, filePath: string, citation: string, shortCitation: string) {
  const metadataFn = (doc) => ({
    ...doc,
    metadata: {
      pdf: path.basename(filePath),
      pageNumber: doc.metadata.loc?.pageNumber,
      lineFrom: doc.metadata.loc?.lines?.from,
      lineTo: doc.metadata.loc?.lines?.to,
      citation,
      shortCitation
    }
  })
  await rag.addPDFToVectorStore(collectionName, filePath, metadataFn)
}

async function loadPdfIntoChroma(conversationId: string, resource: Resource) {
  if (!resource.fileName?.endsWith('.pdf')) return

  const filePath = resourceFilePath(conversationId, resource.fileName)
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (!fs.existsSync(filePath)) {
    logger.warn(`backgroundCollection: file ${filePath} does not exist, skipping loading resource ${resource.title}`)
    return
  }
  const citation = buildFullCitation(resource)
  await loadPdfIntoCollection(conversationCollectionName(conversationId), filePath, citation, resource.title)
  logger.info(`backgroundCollection: loaded PDF "${resource.title}" into ${conversationCollectionName(conversationId)}`)
}

async function loadUrlContentIntoChroma(conversationId: string, resource: Resource) {
  if (!resource.fileName || resource.fileName.endsWith('.pdf')) return

  const filePath = resourceFilePath(conversationId, resource.fileName)
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (!fs.existsSync(filePath)) {
    logger.warn(`backgroundCollection: file ${filePath} does not exist, skipping loading resource ${resource.title}`)
    return
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const text = fs.readFileSync(filePath, 'utf-8')
  const citation = buildFullCitation(resource)
  const metadataFn = (doc) => ({
    ...doc,
    metadata: { url: resource.fileName, citation, shortCitation: resource.title }
  })
  await rag.addTextsToVectorStore(conversationCollectionName(conversationId), [text], { metadataFn })
  logger.info(
    `backgroundCollection: loaded URL content "${resource.title}" into ${conversationCollectionName(conversationId)}`
  )
}

async function loadBackgroundCollection(conversationId: string, resources: Resource[]) {
  const collectionName = conversationCollectionName(conversationId)
  try {
    await rag.deleteCollection(collectionName)
  } catch {
    // no existing collection
  }
  logger.info(`backgroundCollection: rebuilding collection for ${conversationId}`)
  for (const resource of resources) {
    if (resource.fileName?.endsWith('.pdf')) {
      await loadPdfIntoChroma(conversationId, resource)
    } else if (resource.fileName) {
      await loadUrlContentIntoChroma(conversationId, resource)
    }
  }
}

const deleteBackgroundCollection = async (conversationId: string) => {
  await rag.deleteCollection(conversationCollectionName(conversationId))
}

export default {
  loadPdfIntoChroma,
  loadUrlContentIntoChroma,
  loadBackgroundCollection,
  deleteBackgroundCollection,
  loadPdfIntoCollection
}
