import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatReport, parseArgs, verifyService } from '../scripts/verify-service.mjs'

type MockOptions = {
  healthzStatus?: number
  listTurtleContentType?: string
  mcpTools?: string[]
  mcpCallError?: boolean
  pdfMode?: 'public-200' | 'public-206' | 'restricted-403' | 'missing-headers' | 'unexpected-500'
}

function makeMockFetch(opts: MockOptions = {}) {
  const {
    healthzStatus = 200,
    listTurtleContentType = 'text/turtle; charset=utf-8',
    mcpTools = ['search_certificates', 'get_certificate'],
    mcpCallError = false,
    pdfMode = 'public-200',
  } = opts

  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString())
    const headers = new Headers(init?.headers)
    const accept = headers.get('accept') || ''

    if (url.pathname === '/') {
      return new Response('<!doctype html><html><title>OIML-CS Certificates</title></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    }

    if (url.pathname === '/healthz') {
      if (healthzStatus !== 200) {
        return new Response(JSON.stringify({ status: 'error', error: 'store_unavailable' }), {
          status: healthzStatus,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })
      }
      return new Response(
        JSON.stringify({ status: 'ok', service: 'oiml-certificates', certificates: 6555 }),
        { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
      )
    }

    if (url.pathname === '/v1/certificates') {
      if (accept.includes('application/ld+json')) {
        return new Response(
          JSON.stringify({
            '@context': 'https://schema.org',
            '@type': 'ItemList',
            totalItems: 6555,
            numberOfItems: 1,
            itemListElement: [],
          }),
          { status: 200, headers: { 'content-type': 'application/ld+json; charset=utf-8' } },
        )
      }
      if (accept.includes('text/turtle')) {
        return new Response(
          '@prefix schema: <https://schema.org/> .\n<https://certificates.oimlsmart.org/v1/certificates/1> a schema:CreativeWork .\n',
          { status: 200, headers: { 'content-type': listTurtleContentType } },
        )
      }
      return new Response(
        JSON.stringify({
          schema: 'oiml-certificates-api/2',
          total: 6555,
          facets: { recommendation: [{ value: 'R60', count: 1638 }] },
          certificates: [{ id: 1332, num: 'R060/2000-GB1-2005.02 Rev. 1' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
      )
    }

    if (url.pathname === '/v1/certificates/1332') {
      if (accept.includes('application/ld+json')) {
        return new Response(
          JSON.stringify({
            '@context': 'https://schema.org',
            '@type': 'CreativeWork',
            '@id': 'https://certificates.oimlsmart.org/v1/certificates/1332',
            sameAs: 'https://www.oiml.org/en/oiml-cs/certificat_view?certificate=R060/2000-GB1-2005.02',
            isBasedOn: 'https://certificates.oimlsmart.org/pdfs/certificates/R60/2000/sample.pdf',
          }),
          { status: 200, headers: { 'content-type': 'application/ld+json; charset=utf-8' } },
        )
      }
      if (accept.includes('text/turtle')) {
        return new Response(
          '@prefix schema: <https://schema.org/> .\n<https://certificates.oimlsmart.org/v1/certificates/1332> a schema:CreativeWork .\n',
          { status: 200, headers: { 'content-type': 'text/turtle; charset=utf-8' } },
        )
      }
      return new Response(
        JSON.stringify({
          schema: 'oiml-certificates-api/2',
          certificate: {
            id: 1332,
            num: 'R060/2000-GB1-2005.02 Rev. 1',
            localPath: 'certificates/R60/2000/sample.pdf',
            registerView: 'https://www.oiml.org/en/oiml-cs/certificat_view?certificate=R060/2000-GB1-2005.02',
            links: {
              cnml: {
                verify: 'https://oimlsmart.org/cnml/verify/?certificate=R060%2F2000-GB1-2005.02%20Rev.%201',
                status: 'https://oimlsmart.org/cnml/api/status/R060%2F2000-GB1-2005.02%20Rev.%201.json',
              },
              recommendation: { id: 'R60', url: 'https://oimlsmart.org/publications/pub/r60/' },
              vocabulary: [
                { term: 'oiml-certificate', url: 'https://oimlsmart.org/vocab/terms/oiml-certificate' },
              ],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
      )
    }

    if (url.pathname === '/mcp' && init?.method === 'POST') {
      const rpc = JSON.parse(String(init.body || '{}'))
      if (rpc.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'oiml-certificates', version: '0.1.0' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
        )
      }
      if (rpc.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { tools: mcpTools.map((name) => ({ name })) },
          }),
          { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
        )
      }
      if (rpc.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: mcpCallError
              ? { isError: true, content: [{ type: 'text', text: '{"error":"broken"}' }] }
              : {
                  content: [{ type: 'text', text: '{}' }],
                  structuredContent: { certificates: [{ id: 1332 }] },
                },
          }),
          { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
        )
      }
    }

    if (url.pathname === '/publications/pub/r60/' || url.pathname.startsWith('/vocab/terms/')) {
      return new Response('<html>cross-link</html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    }

    if (url.pathname.startsWith('/cnml/api/status/')) {
      return new Response(
        JSON.stringify({ schema: 'cnml-cert-status/1', certificateId: 'R060/2000-GB1-2005.02 Rev. 1', status: 'valid' }),
        { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
      )
    }

    if (url.pathname.startsWith('/pdfs/')) {
      if (pdfMode === 'public-200' || pdfMode === 'public-206') {
        return new Response('%PDF-1.4', {
          status: pdfMode === 'public-206' ? 206 : 200,
          headers: {
            'content-type': 'application/pdf',
            etag: '"abc123"',
            'cache-control': 'public, max-age=86400',
            'accept-ranges': 'bytes',
          },
        })
      }
      if (pdfMode === 'missing-headers') {
        return new Response('%PDF-1.4', {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        })
      }
      if (pdfMode === 'restricted-403') {
        return new Response(JSON.stringify({ error: 'pdf_distribution_restricted' }), {
          status: 403,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })
      }
      return new Response('boom', { status: 500 })
    }

    return new Response('not found', { status: 404 })
  }
}

test('parseArgs parses origin, pdf-key, json, and help flags', () => {
  assert.deepEqual(
    parseArgs(['--origin', 'http://localhost:8787', '--pdf-key=R60/2000/a.pdf', '--json']),
    { help: false, json: true, origin: 'http://localhost:8787', pdfKey: 'R60/2000/a.pdf' },
  )
  assert.throws(() => parseArgs(['--origin']), /missing value/)
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/)
})

test('verifyService passes all checks with public PDF (200 and 206)', async () => {
  for (const pdfMode of ['public-200', 'public-206'] as const) {
    const result = await verifyService({
      origin: 'https://certificates.oimlsmart.org/',
      fetchImpl: makeMockFetch({ pdfMode }),
    })
    assert.equal(result.ok, true)
    assert.equal(result.origin, 'https://certificates.oimlsmart.org')
    assert.equal(result.checks.length, 14)
    assert.ok(result.checks.every((c) => c.ok))
    assert.match(formatReport(result), /Verify https:\/\/certificates\.oimlsmart\.org: PASS/)
  }
})

test('verifyService passes when PDF endpoint is owner-gated 403', async () => {
  const result = await verifyService({
    origin: 'https://certificates.oimlsmart.org',
    fetchImpl: makeMockFetch({ pdfMode: 'restricted-403' }),
    pdfKey: '/pdfs/R60/2000/sample.pdf',
  })
  assert.equal(result.ok, true)
  const pdfCheck = result.checks.find((c) => c.name === 'pdf')
  assert.equal(pdfCheck?.status, 403)
  assert.equal(pdfCheck?.ok, true)
})

test('verifyService detects 503 healthz, missing Turtle content-type, broken MCP, and bad PDF', async () => {
  const badHealth = await verifyService({
    origin: 'https://certificates.oimlsmart.org',
    fetchImpl: makeMockFetch({ healthzStatus: 503 }),
  })
  assert.equal(badHealth.ok, false)
  assert.equal(badHealth.checks.find((c) => c.name === 'healthz')?.ok, false)

  const badTurtle = await verifyService({
    origin: 'https://certificates.oimlsmart.org',
    fetchImpl: makeMockFetch({ listTurtleContentType: 'text/plain' }),
  })
  assert.equal(badTurtle.ok, false)
  assert.equal(badTurtle.checks.find((c) => c.name === 'list_turtle')?.ok, false)

  const badMcp = await verifyService({
    origin: 'https://certificates.oimlsmart.org',
    fetchImpl: makeMockFetch({ mcpTools: ['search_certificates'], mcpCallError: true }),
  })
  assert.equal(badMcp.ok, false)
  assert.equal(badMcp.checks.find((c) => c.name === 'mcp_tools_list')?.ok, false)
  assert.equal(badMcp.checks.find((c) => c.name === 'mcp_tools_call')?.ok, false)

  const badPdfHeaders = await verifyService({
    origin: 'https://certificates.oimlsmart.org',
    fetchImpl: makeMockFetch({ pdfMode: 'missing-headers' }),
  })
  assert.equal(badPdfHeaders.ok, false)
  assert.equal(badPdfHeaders.checks.find((c) => c.name === 'pdf')?.ok, false)
})

test('verifyService handles fetch rejection gracefully without throwing', async () => {
  const result = await verifyService({
    origin: 'http://127.0.0.1:8787',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  assert.equal(result.ok, false)
  assert.ok(result.checks.every((c) => !c.ok))
  assert.equal(result.checks[0]?.detail, 'ECONNREFUSED')
})
