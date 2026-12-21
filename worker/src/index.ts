// Cloudflare Worker fetch handler for the OIML-CS certificates API.
//
// Routes:
//   GET  /healthz
//   GET  /v1/certificates            (list, filter, facets; Accept: application/ld+json)
//   GET  /v1/certificates/:id        (id or certificate number; JSON-LD)
//   POST /mcp                        (JSON-RPC 2.0 MCP: tools/list, tools/call)
//   OPTIONS *                        (CORS preflight)

import { API_SCHEMA, detailJsonLd, listJsonLd, parseListQuery, wantsJsonLd } from './core.ts'
import { handleMcpMessage } from './mcp.ts'
import { type CertificateStore, type D1Database, d1Store } from './store.ts'
import openapi from '../openapi.json' with { type: 'json' }
import mcpServerCard from '../mcp-server-card.json' with { type: 'json' }

export interface Env {
  DB?: D1Database
  PUBLIC_ORIGIN?: string
}

export interface DispatchOptions {
  origin?: string
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
}

function json(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data) + '\n', {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...headers,
    },
  })
}

function methodNotAllowed(allow: string): Response {
  return json(
    { schema: API_SCHEMA, error: 'method_not_allowed' },
    405,
    { Allow: allow },
  )
}

export async function dispatch(
  request: Request,
  store: CertificateStore,
  options: DispatchOptions = {},
): Promise<Response> {
  const url = new URL(request.url)
  const origin = (options.origin ?? url.origin).replace(/\/+$/, '')
  const method = request.method.toUpperCase()

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS })
  }

  try {
    if (url.pathname === '/openapi.json') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD')
      return json(openapi, 200, { 'Cache-Control': 'public, max-age=300' })
    }

    if (url.pathname === '/.well-known/mcp') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD')
      return json(mcpServerCard, 200, { 'Cache-Control': 'public, max-age=300' })
    }

    if (url.pathname === '/healthz') {
      if (method !== 'GET') return methodNotAllowed('GET')
      try {
        const health = await store.health()
        return json(
          {
            status: health.ok ? 'ok' : 'degraded',
            service: 'oiml-certificates',
            schema: API_SCHEMA,
            certificates: health.certificates,
          },
          health.ok ? 200 : 503,
          { 'Cache-Control': 'no-store' },
        )
      } catch {
        return json(
          { status: 'error', service: 'oiml-certificates', schema: API_SCHEMA, error: 'store_unavailable' },
          503,
          { 'Cache-Control': 'no-store' },
        )
      }
    }

    if (url.pathname === '/v1/certificates') {
      if (method !== 'GET') return methodNotAllowed('GET')
      const parsed = parseListQuery(url.searchParams)
      if (!parsed.ok) return json({ schema: API_SCHEMA, error: parsed.error }, 400)

      const result = await store.list(parsed.filters)
      const headers = {
        Vary: 'Accept',
        'Cache-Control': 'public, max-age=300',
      }
      if (wantsJsonLd(request.headers.get('accept'))) {
        return json(listJsonLd(result, origin), 200, {
          ...headers,
          'Content-Type': 'application/ld+json; charset=utf-8',
        })
      }
      return json(
        {
          schema: API_SCHEMA,
          total: result.total,
          limit: result.limit,
          offset: result.offset,
          facets: result.facets,
          certificates: result.certificates,
        },
        200,
        headers,
      )
    }

    const detailMatch = /^\/v1\/certificates\/([^/]+)$/.exec(url.pathname)
    if (detailMatch) {
      if (method !== 'GET') return methodNotAllowed('GET')
      let idOrNum: string
      try {
        idOrNum = decodeURIComponent(detailMatch[1]!)
      } catch {
        return json({ schema: API_SCHEMA, error: 'invalid_id' }, 400)
      }
      const detail = await store.get(idOrNum)
      if (!detail) {
        return json({ schema: API_SCHEMA, error: 'not_found', id: idOrNum }, 404)
      }
      const headers = {
        Vary: 'Accept',
        'Cache-Control': 'public, max-age=300',
      }
      if (wantsJsonLd(request.headers.get('accept'))) {
        return json(detailJsonLd(detail, origin), 200, {
          ...headers,
          'Content-Type': 'application/ld+json; charset=utf-8',
        })
      }
      return json({ schema: API_SCHEMA, certificate: detail }, 200, headers)
    }

    if (url.pathname === '/mcp') {
      if (method !== 'POST') return methodNotAllowed('POST')
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return json(
          { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
          400,
        )
      }
      if (Array.isArray(body)) {
        if (body.length === 0) {
          return json(
            { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
            200,
          )
        }
        const responses = []
        for (const message of body) {
          const response = await handleMcpMessage(message, store)
          if (response !== null) responses.push(response)
        }
        if (responses.length === 0) {
          return new Response(null, { status: 202, headers: CORS_HEADERS })
        }
        return json(responses, 200, { 'Cache-Control': 'no-store' })
      }
      const response = await handleMcpMessage(body, store)
      if (response === null) {
        return new Response(null, { status: 202, headers: CORS_HEADERS })
      }
      return json(response, 200, { 'Cache-Control': 'no-store' })
    }

    return json({ schema: API_SCHEMA, error: 'not_found' }, 404)
  } catch (error) {
    console.error('certificates worker error:', error)
    return json({ schema: API_SCHEMA, error: 'internal_error' }, 500)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method.toUpperCase() === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS })
    }
    if (!env.DB) {
      return json(
        {
          schema: API_SCHEMA,
          error: 'database_unavailable',
          message: 'Bind a D1 database to DB (see worker/README.md).',
        },
        503,
      )
    }
    return dispatch(request, d1Store(env.DB), { origin: env.PUBLIC_ORIGIN })
  },
}
