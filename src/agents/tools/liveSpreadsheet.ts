import { tool, type StructuredToolInterface } from '@langchain/core/tools'
import { z } from 'zod'
import Papa from 'papaparse'
import fetchUrlSafely from '../../utils/fetchUrlSafely.js'
import logger from '../../config/logger.js'
import Conversation from '../../models/conversation.model.js'
import type { Resource } from '../../types/index.types.js'

// Defense against an unexpectedly huge sheet flooding the model's context — same reasoning as
// the other tools' per-result caps, just sized for a whole-sheet dump instead of a handful of results.
const MAX_ROWS = 500
const MAX_CONTEXT_CHARS = 16_000
const CSV_CONTENT_TYPE = /text\/csv/i

function buildExportUrl(spreadsheetId: string, gid?: string): string {
  const params = new URLSearchParams({ format: 'csv' })
  if (gid) params.set('gid', gid)
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/export?${params.toString()}`
}

/**
 * Pulls a spreadsheet id (and tab gid, if present) out of whatever Google Sheets URL an admin
 * pasted — the normal share/edit link or the CSV export link itself both work, so there's one
 * field to fill in rather than two.
 */
export function parseGoogleSheetUrl(url: string): { spreadsheetId: string; gid?: string } | null {
  const match = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/)
  if (!match) return null
  const gidMatch = url.match(/[?#&]gid=(\d+)/)
  return { spreadsheetId: match[1], gid: gidMatch?.[1] }
}

/**
 * Case-insensitive substring match against every cell in a row. Lets the model search a sheet
 * for a specific date, event, or name instead of relying on getting the whole thing in one dump
 * — important once a sheet is big enough that the dump would otherwise truncate before reaching
 * the row that actually answers the question.
 */
function filterRows(rows: Record<string, string>[], query?: string): Record<string, string>[] {
  if (!query) return rows
  const needle = query.toLowerCase()
  return rows.filter((row) =>
    Object.values(row).some((value) => typeof value === 'string' && value.toLowerCase().includes(needle))
  )
}

/**
 * Truncates by whole rows, never mid-row, and — unlike a raw character slice — says how many
 * rows were left out instead of silently dropping them. A blind character cutoff was the actual
 * cause of a sheet appearing to "stop" partway through with no sign anything was missing; this
 * makes the gap visible to the model so it knows to retry with `query` rather than trust a dump
 * that quietly ended. The omitted count is computed against the full non-empty row total, not
 * just the post-MAX_ROWS subset — a sheet with more rows than MAX_ROWS would otherwise be able to
 * report "0 omitted" simply because every row it bothered to look at happened to fit.
 */
function formatRows(rows: Record<string, string>[]): string {
  const nonEmptyRows = rows.filter((row) =>
    Object.values(row).some((value) => typeof value === 'string' && value.trim() !== '')
  )

  if (nonEmptyRows.length === 0) return ''

  const lines = nonEmptyRows.slice(0, MAX_ROWS).map((row) =>
    Object.entries(row)
      .filter(([, value]) => typeof value === 'string' && value.trim() !== '')
      .map(([key, value]) => `${key}: ${value}`)
      .join(' | ')
  )

  let text = ''
  let shown = 0
  for (const line of lines) {
    const next = text ? `${text}\n${line}` : line
    if (next.length > MAX_CONTEXT_CHARS) break
    text = next
    shown++
  }

  const omitted = nonEmptyRows.length - shown
  return omitted > 0
    ? `${text}\n…(${omitted} more row${omitted === 1 ? '' : 's'} omitted — call again with \`query\` to find a specific row)`
    : text
}

/**
 * Reads a Google Sheet shared "anyone with the link can view" via its public CSV export — a
 * plain HTTP fetch of the same export Google serves to any browser, so no API key or service
 * account is needed. Fetched fresh on every call (no cache) so it stays live. Never throws: a
 * missing, unshared, unreachable, or unparseable sheet URL just means an empty result, so the
 * caller can treat this as "nothing to show" rather than a hard error.
 */
export async function getSpreadsheetContext(sheetUrl: string, query?: string): Promise<string> {
  const parsed = parseGoogleSheetUrl(sheetUrl)
  if (!parsed) {
    logger.warn(`liveSpreadsheet: could not parse a spreadsheet id from ${sheetUrl}`)
    return ''
  }

  const csv = await fetchUrlSafely(buildExportUrl(parsed.spreadsheetId, parsed.gid), CSV_CONTENT_TYPE)
  if (!csv) {
    logger.warn(`liveSpreadsheet: could not fetch spreadsheet ${parsed.spreadsheetId}`)
    return ''
  }

  const parsedCsv = Papa.parse<Record<string, string>>(csv, { header: true, skipEmptyLines: true, dynamicTyping: false })
  if (!parsedCsv.meta?.fields?.length) {
    logger.warn(`liveSpreadsheet: spreadsheet ${parsed.spreadsheetId} has no header row`)
    return ''
  }

  // A row with more columns than the header (an unescaped comma in an unquoted cell) silently
  // overflows into Papa's own __parsed_extra key rather than erroring — whichever mapped column
  // it spilled from is truncated. Same hazard member.service.ts's CSV import guards against; drop
  // those rows rather than show the model a value that may be wrong.
  const truncationRiskRows = new Set(
    (parsedCsv.errors ?? []).filter((e) => e.code === 'TooManyFields' && typeof e.row === 'number').map((e) => e.row)
  )
  const safeRows =
    truncationRiskRows.size > 0 ? parsedCsv.data.filter((_, index) => !truncationRiskRows.has(index)) : parsedCsv.data

  return formatRows(filterRows(safeRows, query))
}

async function findLiveSheets(conversationId: string): Promise<Resource[]> {
  try {
    const conversation = await Conversation.findById(conversationId)
      .select('resources.type resources.title resources.url resources.description')
      .lean()
    return (conversation?.resources ?? []).filter((r) => r.type === 'liveSheet' && r.url)
  } catch (err) {
    logger.warn(`liveSpreadsheet: failed to look up liveSheet resources for conversation ${conversationId}: ${err}`)
    return []
  }
}

/**
 * `read_spreadsheet`: an on-demand lookup of this conversation's `liveSheet`-type resources,
 * fetched fresh on each call — not a static Resource snapshot, and not embedded into RAG. With no
 * `query`, returns the full current sheet (capped — see formatRows); pass `query` to filter to
 * matching rows instead, which is both cheaper and more reliable once a sheet is big enough that
 * the full dump would truncate before reaching the row that answers the question. Takes an
 * optional `title` to disambiguate when more than one sheet is configured; with exactly one, it's
 * ignored. Resolves to no tool at all when this conversation has no `liveSheet` resources.
 */
export default async function createLiveSpreadsheetTools(conversationId: string): Promise<StructuredToolInterface[]> {
  const sheets = await findLiveSheets(conversationId)
  if (sheets.length === 0) return []

  const readSpreadsheetTool = tool(
    async ({ title, query }: { title?: string; query?: string }) => {
      const sheet = (title && sheets.find((s) => s.title === title)) || sheets[0]
      const content = await getSpreadsheetContext(sheet.url!, query)
      if (content) return content
      return query ? `No rows in "${sheet.title}" match "${query}".` : `No data found in "${sheet.title}".`
    },
    {
      name: 'read_spreadsheet',
      description:
        'Look up the current contents of a live spreadsheet (e.g. an event ' +
        'schedule or roster) — the live, authoritative source for whatever that sheet tracks; check it ' +
        'before web_search or event_history for anything it covers. With no `query`, returns the full ' +
        'current sheet (a large sheet may be cut off, with a note saying how many rows were omitted). ' +
        'Pass `query` — a specific date, event name, or other keyword — to get just the matching rows ' +
        'instead; prefer this whenever the question is about something specific rather than "what\'s ' +
        'everything on here."',
      schema: z.object({
        title: z
          .string()
          .optional()
          .describe('Which spreadsheet to read, by title — only needed when more than one is available.'),
        query: z
          .string()
          .optional()
          .describe(
            'Text to filter rows by — a row matches if any cell contains it (case-insensitive). Use this ' +
              'for a specific date or event rather than fetching the whole sheet, especially for a large sheet.'
          )
      })
    }
  )

  return [readSpreadsheetTool]
}

/**
 * System prompt guidance for read_spreadsheet, listing each configured sheet by title so the
 * model knows what's available and what to pass. Returns null when this conversation has no
 * `liveSheet` resources.
 */
export async function buildLiveSpreadsheetToolPrompt(conversationId?: string): Promise<string | null> {
  if (!conversationId) return null
  const sheets = await findLiveSheets(conversationId)
  if (sheets.length === 0) return null

  const list = sheets.map((s) => `"${s.title}"${s.description ? `: ${s.description}` : ''}`).join(', ')
  return `**Live spreadsheets:**
Use \`read_spreadsheet\` first for anything covered by: ${list}. Pass \`query\` (e.g. a date or event name) to get just the matching rows — prefer this for a specific question or a large sheet, since the full dump can get cut off. Prefer this tool over web_search or event_history for anything it covers; only fall back to those if it doesn't have what's asked.`
}
