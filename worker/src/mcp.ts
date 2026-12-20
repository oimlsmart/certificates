// Minimal MCP (Model Context Protocol) JSON-RPC 2.0 handler for the
// certificates API: initialize, tools/list, tools/call, ping.
//
// Transport: POST /mcp with a single JSON-RPC message or a batch array.
// Notifications (no id, e.g. notifications/initialized) return null and the
// HTTP layer answers 202 Accepted.

import { API_SCHEMA, parseListQuery, type ParsedFilters } from './core.ts'
import type { CertificateStore, ListResult } from './store.ts'

export const MCP_PROTOCOL_VERSION = '2025-06-18'
export const MCP_SERVER_INFO = { name: 'oiml-certificates', version: '0.1.0' }

export const MCP_TOOLS = [
  {
    name: 'search_certificates',
    description:
      'Search the OIML-CS certificate corpus. Filters: q (free text over number, model, applicant, issuer, and digitalized text), recommendation (e.g. R60 or R060), issuer/ia (e.g. NL1), applicant, year, status, limit, offset. Returns typed rows plus facet counts.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Free-text query; every whitespace-separated token must match.' },
        recommendation: { type: 'string', description: 'OIML Recommendation, e.g. R60 or R060.' },
        issuer: { type: 'string', description: 'Issuer/IA code, e.g. NL1.' },
        ia: { type: 'string', description: 'Alias for issuer.' },
        applicant: { type: 'string', description: 'Case-insensitive applicant/manufacturer substring.' },
        year: { type: 'string', description: 'Register issuing year, e.g. 2005.' },
        status: { type: 'string', description: 'Register status, e.g. Valid.', enum: ['Valid', 'Suspended', 'Withdrawn'] },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_certificate',
    description:
      'Fetch one certificate by numeric id or certificate number. Returns manifest fields, the structured document (when present), and the digitalized metadata/body (when present).',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: ['integer', 'string'],
          description: 'Certificate id (integer) or certificate number (string), e.g. 1332 or R060/2000-GB1-2005.02 Rev. 1.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
] as const

export interface McpContent {
  type: 'text'
  text: string
}

export interface McpToolResult {
  content: McpContent[]
  structuredContent?: unknown
  isError?: boolean
}

export interface JsonRpcError {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: JsonRpcError
}

function toolResult(payload: unknown, isError = false): McpToolResult {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const result: McpToolResult = { content: [{ type: 'text', text }] }
  if (isError) result.isError = true
  else if (typeof payload !== 'string') result.structuredContent = payload
  return result
}

export function filtersFromToolArgs(args: Record<string, unknown>): ParsedFilters {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'invalid_arguments' }
  }
  const params = new URLSearchParams()
  for (const key of ['q', 'recommendation', 'issuer', 'applicant', 'year', 'status', 'limit', 'offset']) {
    const value = args[key]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string' && typeof value !== 'number') {
      return { ok: false, error: `invalid_${key}` }
    }
    params.set(key, String(value))
  }
  if ((args.issuer === undefined || args.issuer === null) && args.ia !== undefined && args.ia !== null) {
    if (typeof args.ia !== 'string') return { ok: false, error: 'invalid_ia' }
    params.set('issuer', args.ia)
  }
  return parseListQuery(params)
}

function listPayload(result: ListResult): Record<string, unknown> {
  return {
    schema: API_SCHEMA,
    total: result.total,
    limit: result.limit,
    offset: result.offset,
    facets: result.facets,
    certificates: result.certificates,
  }
}

async function callSearch(
  store: CertificateStore,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const parsed = filtersFromToolArgs(args)
  if (!parsed.ok) return toolResult({ error: parsed.error }, true)
  const result = await store.list(parsed.filters)
  return toolResult(listPayload(result))
}

async function callGet(
  store: CertificateStore,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const id = args.id
  if (typeof id !== 'string' && typeof id !== 'number') {
    return toolResult({ error: 'invalid_id' }, true)
  }
  const detail = await store.get(String(id))
  if (!detail) return toolResult({ error: 'not_found', id: String(id) }, true)
  return toolResult({ schema: API_SCHEMA, certificate: detail })
}

function errorResponse(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

/**
 * Handle one JSON-RPC message. Returns null for notifications (no response
 * should be sent), otherwise a JSON-RPC response object.
 */
export async function handleMcpMessage(
  message: unknown,
  store: CertificateStore,
): Promise<JsonRpcResponse | null> {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return errorResponse(null, -32600, 'Invalid Request')
  }
  const msg = message as Record<string, unknown>
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined
  const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null

  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return errorResponse(id, -32600, 'Invalid Request')
  }

  const params =
    msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
      ? (msg.params as Record<string, unknown>)
      : {}

  const ok = (result: unknown): JsonRpcResponse | null =>
    hasId ? { jsonrpc: '2.0', id, result } : null
  const fail = (code: number, text: string): JsonRpcResponse | null =>
    hasId ? errorResponse(id, code, text) : null

  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion:
          typeof params.protocolVersion === 'string' ? params.protocolVersion : MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: MCP_SERVER_INFO,
        instructions:
          'OIML-CS certificate corpus: use search_certificates to find certificates and get_certificate to read one.',
      })
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: MCP_TOOLS })
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : ''
      const rawArgs = params.arguments
      if (
        rawArgs !== undefined &&
        rawArgs !== null &&
        (typeof rawArgs !== 'object' || Array.isArray(rawArgs))
      ) {
        return fail(-32602, 'Invalid params: arguments must be an object')
      }
      const args =
        rawArgs && typeof rawArgs === 'object'
          ? (rawArgs as Record<string, unknown>)
          : {}
      if (name === 'search_certificates') return ok(await callSearch(store, args))
      if (name === 'get_certificate') return ok(await callGet(store, args))
      return fail(-32602, `Unknown tool: ${name || '(missing)'}`)
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`)
  }
}
