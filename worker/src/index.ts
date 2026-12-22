// Cloudflare Worker fetch handler for the OIML-CS certificates API.
//
// Routes:
//   GET  /healthz
//   GET  /v1/certificates            (list, filter, facets; Accept: application/ld+json, text/turtle)
//   GET  /v1/certificates/:id        (id or certificate number; JSON-LD, Turtle)
//   GET  /pdfs/*                     (R2 PDF streaming; owner-gated by default)
//   POST /mcp                        (JSON-RPC 2.0 MCP: tools/list, tools/call)
//   OPTIONS *                        (CORS preflight)

import { API_SCHEMA, detailJsonLd, listJsonLd, parseListQuery } from './core.ts'
import { buildCertificateLinks, type LinkOrigins } from './links.ts'
import { handleMcpMessage } from './mcp.ts'
import { handlePdfRequest, type PdfRightsMetadata, type R2Bucket } from './pdfs.ts'
import { type CertificateStore, type D1Database, d1Store } from './store.ts'
import { detailTurtle, listTurtle, negotiateFormat } from './turtle.ts'
import openapi from '../openapi.json' with { type: 'json' }
import mcpServerCard from '../mcp-server-card.json' with { type: 'json' }

export interface Env {
  DB?: D1Database
  PUBLIC_ORIGIN?: string
  PDFS?: R2Bucket
  PDF_PUBLIC_ACCESS?: string
  PDF_RIGHTS?: string
  PDF_LICENSE?: string
  CNML_ORIGIN?: string
  PUBLICATIONS_ORIGIN?: string
  VOCAB_ORIGIN?: string
  PAGES_ORIGIN?: string
}

export interface DispatchOptions {
  origin?: string
  pdfs?: R2Bucket
  pdfPublicAccess?: boolean
  pdfRights?: Partial<PdfRightsMetadata>
  cnmlOrigin?: string
  publicationsOrigin?: string
  vocabOrigin?: string
  pagesOrigin?: string
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
  'Access-Control-Expose-Headers':
    'ETag, Content-Range, Accept-Ranges, Content-Length, X-OIML-Rights, X-OIML-License, X-OIML-Distribution, X-Content-Type-Options',
}

function json(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
  headOnly = false,
): Response {
  return new Response(headOnly ? null : JSON.stringify(data) + '\n', {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...headers,
    },
  })
}

function text(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
  headOnly = false,
): Response {
  return new Response(headOnly ? null : body, {
    status,
    headers: {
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

function stripFrontDoorPrefix(pathname: string): string {
  if (pathname === '/certificates') return '/'
  if (pathname.startsWith('/certificates/')) {
    return pathname.slice('/certificates'.length)
  }
  return pathname
}

export async function dispatch(
  request: Request,
  store: CertificateStore,
  options: DispatchOptions = {},
): Promise<Response> {
  const url = new URL(request.url)
  const pathname = stripFrontDoorPrefix(url.pathname)
  const origin = (options.origin ?? url.origin).replace(/\/+$/, '')
  const linkOrigins: LinkOrigins = {
    origin,
    cnmlOrigin: options.cnmlOrigin,
    publicationsOrigin: options.publicationsOrigin,
    vocabOrigin: options.vocabOrigin,
  }
  const method = request.method.toUpperCase()

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS })
  }

  const headOnly = method === 'HEAD'

  try {
    if (pathname === '/api/certificates.json') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD')
      return new Response(null, {
        status: 301,
        headers: {
          Location: `${origin}/v1/certificates`,
          'Cache-Control': 'public, max-age=86400',
          ...CORS_HEADERS,
        },
      })
    }

    if (pathname === '/openapi.json') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD')
      return json(openapi, 200, { 'Cache-Control': 'public, max-age=300' }, headOnly)
    }

    if (pathname === '/.well-known/mcp') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD')
      return json(mcpServerCard, 200, { 'Cache-Control': 'public, max-age=300' }, headOnly)
    }

    if (pathname === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD')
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
          headOnly,
        )
      } catch {
        return json(
          { status: 'error', service: 'oiml-certificates', schema: API_SCHEMA, error: 'store_unavailable' },
          503,
          { 'Cache-Control': 'no-store' },
          headOnly,
        )
      }
    }

    if (pathname === '/v1/certificates') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD')
      const parsed = parseListQuery(url.searchParams)
      if (!parsed.ok) return json({ schema: API_SCHEMA, error: parsed.error }, 400, {}, headOnly)

      const result = await store.list(parsed.filters)
      const headers = {
        Vary: 'Accept',
        'Cache-Control': 'public, max-age=300',
      }
      const format = negotiateFormat(request.headers.get('accept'))
      if (format === 'turtle') {
        return text(listTurtle(result, origin, linkOrigins), 200, {
          ...headers,
          'Content-Type': 'text/turtle; charset=utf-8',
        }, headOnly)
      }
      if (format === 'jsonld') {
        return json(listJsonLd(result, origin, linkOrigins), 200, {
          ...headers,
          'Content-Type': 'application/ld+json; charset=utf-8',
        }, headOnly)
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
        headOnly,
      )
    }

    const detailMatch = /^\/v1\/certificates\/([^/]+)$/.exec(pathname)
    if (detailMatch) {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD')
      let idOrNum: string
      try {
        idOrNum = decodeURIComponent(detailMatch[1]!)
      } catch {
        return json({ schema: API_SCHEMA, error: 'invalid_id' }, 400, {}, headOnly)
      }
      const detail = await store.get(idOrNum)
      if (!detail) {
        return json({ schema: API_SCHEMA, error: 'not_found', id: idOrNum }, 404, {}, headOnly)
      }
      const headers = {
        Vary: 'Accept',
        'Cache-Control': 'public, max-age=300',
      }
      const format = negotiateFormat(request.headers.get('accept'))
      if (format === 'turtle') {
        return text(detailTurtle(detail, origin, linkOrigins), 200, {
          ...headers,
          'Content-Type': 'text/turtle; charset=utf-8',
        }, headOnly)
      }
      if (format === 'jsonld') {
        return json(detailJsonLd(detail, origin, linkOrigins), 200, {
          ...headers,
          'Content-Type': 'application/ld+json; charset=utf-8',
        }, headOnly)
      }
      return json(
        {
          schema: API_SCHEMA,
          certificate: {
            ...detail,
            links: buildCertificateLinks(detail, linkOrigins),
          },
        },
        200,
        headers,
        headOnly,
      )
    }

    if (pathname === '/pdfs' || pathname.startsWith('/pdfs/')) {
      const pdfReq =
        pathname === url.pathname
          ? request
          : new Request(new URL(pathname + url.search, url.origin), request)
      return handlePdfRequest(pdfReq, {
        bucket: options.pdfs,
        publicAccess: options.pdfPublicAccess,
        rights: options.pdfRights,
        corsHeaders: CORS_HEADERS,
      })
    }

    if (pathname === '/mcp') {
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

    if ((method === 'GET' || method === 'HEAD') && options.pagesOrigin) {
      const first = pathname.split('/').filter(Boolean)[0] ?? ''
      const apiFirst = ['v1', 'pdfs', 'mcp', 'healthz', 'api', 'openapi.json', '.well-known']
      if (!apiFirst.includes(first)) {
        const upstreamUrl = new URL(`${pathname}${url.search}`, options.pagesOrigin)
        const headers = new Headers()
        const accept = request.headers.get('accept')
        if (accept) headers.set('accept', accept)
        const upstream = await fetch(upstreamUrl.toString(), {
          method: method === 'HEAD' ? 'HEAD' : 'GET',
          headers,
          redirect: 'manual',
        })
        const outHeaders = new Headers(upstream.headers)
        outHeaders.delete('content-encoding')
        outHeaders.delete('content-length')
        return new Response(method === 'HEAD' ? null : upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: outHeaders,
        })
      }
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
    const pdfRights: Partial<PdfRightsMetadata> = {}
    if (env.PDF_RIGHTS) pdfRights.rights = env.PDF_RIGHTS
    if (env.PDF_LICENSE) pdfRights.license = env.PDF_LICENSE
    const pdfPublicAccess = env.PDF_PUBLIC_ACCESS === 'true'

    const rawUrl = new URL(request.url)
    const pathname = stripFrontDoorPrefix(rawUrl.pathname)
    if (pathname === '/pdfs' || pathname.startsWith('/pdfs/')) {
      const pdfReq =
        pathname === rawUrl.pathname
          ? request
          : new Request(new URL(pathname + rawUrl.search, rawUrl.origin), request)
      return handlePdfRequest(pdfReq, {
        bucket: env.PDFS,
        publicAccess: pdfPublicAccess,
        rights: pdfRights,
        corsHeaders: CORS_HEADERS,
      })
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
    return dispatch(request, d1Store(env.DB), {
      origin: env.PUBLIC_ORIGIN,
      pdfs: env.PDFS,
      pdfPublicAccess,
      pdfRights,
      cnmlOrigin: env.CNML_ORIGIN,
      publicationsOrigin: env.PUBLICATIONS_ORIGIN,
      vocabOrigin: env.VOCAB_ORIGIN,
      pagesOrigin: env.PAGES_ORIGIN,
    })
  },
}
