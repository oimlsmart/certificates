import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker, { dispatch } from '../src/index.ts'
import { memoryStore } from '../src/store.ts'
import { makeRow, sampleRows } from './fixtures.ts'

const ORIGIN = 'https://certificates.oimlsmart.org'

function call(path: string, init?: RequestInit): Promise<Response> {
  const request = new Request(`https://api.test${path}`, init)
  return dispatch(request, memoryStore(sampleRows()), { origin: ORIGIN })
}

async function body(response: Response): Promise<any> {
  return JSON.parse(await response.text())
}

test('GET /healthz reports ok and the certificate count', async () => {
  const response = await call('/healthz')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.deepEqual(await body(response), {
    status: 'ok',
    service: 'oiml-certificates',
    schema: 'oiml-certificates-api/2',
    certificates: 5,
  })
})

test('GET /v1/certificates returns facets and typed summary rows', async () => {
  const response = await call('/v1/certificates')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('vary'), 'Accept')
  const payload = await body(response)
  assert.equal(payload.schema, 'oiml-certificates-api/2')
  assert.equal(payload.total, 5)
  assert.equal(payload.limit, 50)
  assert.equal(payload.offset, 0)
  assert.equal(payload.certificates.length, 5)
  assert.equal(payload.facets.recommendation[0].value, 'R60')
  assert.equal(payload.facets.recommendation[0].count, 2)

  const first = payload.certificates.find((cert: any) => cert.id === 1)
  assert.deepEqual(first, {
    id: 1,
    num: 'R060/2000-GB1-2005.02 Rev. 1',
    recommendation: 'R60',
    name: 'LP600 (Class D0.5)',
    applicant: 'A&D Instruments Ltd.',
    year: '2005',
    status: 'Valid',
    issuer: 'GB1',
    idStatus: 1,
    downloadStatus: 'exists',
    hasDigitalized: true,
    hasStructured: true,
    reconciliation: 'conflict',
    url: '/v1/certificates/1',
  })
})

test('GET /v1/certificates filters by every query parameter', async () => {
  const byRecommendation = await body(await call('/v1/certificates?recommendation=R060'))
  assert.equal(byRecommendation.total, 2)
  assert.deepEqual(
    byRecommendation.certificates.map((cert: any) => cert.id),
    [1, 2],
  )

  const byIa = await body(await call('/v1/certificates?ia=nl1'))
  assert.deepEqual(byIa.certificates.map((cert: any) => cert.id), [2])
  const byIssuer = await body(await call('/v1/certificates?issuer=nl1'))
  assert.deepEqual(byIssuer.certificates.map((cert: any) => cert.id), [2])

  const byApplicant = await body(await call('/v1/certificates?applicant=elster'))
  assert.deepEqual(byApplicant.certificates.map((cert: any) => cert.id), [5])

  const byYear = await body(await call('/v1/certificates?year=2018'))
  assert.deepEqual(byYear.certificates.map((cert: any) => cert.id), [3])

  const byStatus = await body(await call('/v1/certificates?status=suspended'))
  assert.deepEqual(byStatus.certificates.map((cert: any) => cert.id), [3])

  const byQ = await body(await call('/v1/certificates?q=industrial'))
  assert.deepEqual(byQ.certificates.map((cert: any) => cert.id), [1])
  assert.equal(byQ.total, 1)
  assert.equal(byQ.facets.recommendation.length, 1)
  assert.equal(byQ.facets.recommendation[0].value, 'R60')
})

test('GET /v1/certificates paginates while facets cover the filtered set', async () => {
  const response = await call('/v1/certificates?limit=2&offset=1')
  const payload = await body(response)
  assert.equal(payload.total, 5)
  assert.equal(payload.limit, 2)
  assert.equal(payload.offset, 1)
  assert.equal(payload.certificates.length, 2)
  assert.equal(payload.facets.status[0].value, 'Valid')
  assert.equal(payload.facets.status[0].count, 4)
})

test('GET /v1/certificates rejects invalid paging parameters', async () => {
  const badLimit = await call('/v1/certificates?limit=0')
  assert.equal(badLimit.status, 400)
  assert.deepEqual(await body(badLimit), {
    schema: 'oiml-certificates-api/2',
    error: 'invalid_limit',
  })
  const badOffset = await call('/v1/certificates?offset=nope')
  assert.equal(badOffset.status, 400)
  assert.deepEqual(await body(badOffset), {
    schema: 'oiml-certificates-api/2',
    error: 'invalid_offset',
  })
})

test('GET /v1/certificates negotiates JSON-LD via Accept', async () => {
  const response = await call('/v1/certificates?limit=1', {
    headers: { Accept: 'application/ld+json' },
  })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/ld+json; charset=utf-8')
  assert.equal(response.headers.get('vary'), 'Accept')
  const payload = await body(response)
  assert.equal(payload['@context'], 'https://schema.org')
  assert.equal(payload['@type'], 'ItemList')
  assert.equal(payload.totalItems, 5)
  assert.equal(payload.numberOfItems, 1)
  assert.equal(payload.itemListElement[0].position, 1)
  assert.equal(payload.itemListElement[0].item.identifier, 'R060/2000-GB1-2005.02 Rev. 1')

  const offsetResponse = await call('/v1/certificates?limit=1&offset=2', {
    headers: { Accept: 'application/ld+json' },
  })
  const offsetPayload = await body(offsetResponse)
  assert.equal(offsetPayload.itemListElement[0].position, 3)

  const declined = await call('/v1/certificates', {
    headers: { Accept: 'application/json, application/ld+json;q=0' },
  })
  assert.equal(declined.headers.get('content-type'), 'application/json; charset=utf-8')
})

test('GET /v1/certificates/:id returns manifest plus document and digitalized body', async () => {
  const response = await call('/v1/certificates/1')
  assert.equal(response.status, 200)
  const payload = await body(response)
  assert.equal(payload.schema, 'oiml-certificates-api/2')
  assert.equal(payload.certificate.id, 1)
  assert.equal(payload.certificate.num, 'R060/2000-GB1-2005.02 Rev. 1')
  assert.equal(payload.certificate.reconciliation, 'conflict')
  assert.equal(payload.certificate.reconciliationDetail.overall, 'conflict')
  assert.equal(payload.certificate.document.certified_type.type_designations[0], 'LP600')
  assert.equal(payload.certificate.digitalized.certId, 1)
  assert.ok(payload.certificate.digitalized.body.includes('Bending beam'))
  assert.equal(payload.certificate.registerView, 'https://www.oiml.org/en/oiml-cs/certificat_view?certificate=R060/2000-GB1-2005.02 Rev. 1')
})

test('GET /v1/certificates/:id also resolves a certificate number', async () => {
  const num = 'R60/2017-A-NL1-23.36 Rev. 0'
  const response = await call(`/v1/certificates/${encodeURIComponent(num)}`)
  assert.equal(response.status, 200)
  const payload = await body(response)
  assert.equal(payload.certificate.id, 2)
  assert.equal(payload.certificate.num, num)
  assert.equal(payload.certificate.digitalized.year, '2017')
})

test('GET /v1/certificates/:id resolves duplicate numbers to the lowest id', async () => {
  const store = memoryStore([
    makeRow({ id: 9, num: 'R60/duplicate', name: 'Later' }),
    makeRow({ id: 7, num: 'R60/duplicate', name: 'Earlier' }),
  ])
  const response = await dispatch(
    new Request('https://api.test/v1/certificates/R60%2Fduplicate'),
    store,
    { origin: ORIGIN },
  )
  assert.equal(response.status, 200)
  const payload = await body(response)
  assert.equal(payload.certificate.id, 7)
  assert.equal(payload.certificate.name, 'Earlier')
})

test('GET /v1/certificates/:id returns null digitalized/document when absent', async () => {
  const payload = await body(await call('/v1/certificates/4'))
  assert.equal(payload.certificate.id, 4)
  assert.equal(payload.certificate.digitalized, null)
  assert.equal(payload.certificate.document, null)
  assert.equal(payload.certificate.hasDigitalized, false)
})

test('GET /v1/certificates/:id returns 404 JSON for unknown ids and numbers', async () => {
  const byId = await call('/v1/certificates/9999')
  assert.equal(byId.status, 404)
  assert.deepEqual(await body(byId), {
    schema: 'oiml-certificates-api/2',
    error: 'not_found',
    id: '9999',
  })

  const byNum = await call('/v1/certificates/R99%2Fnope')
  assert.equal(byNum.status, 404)
  assert.equal((await body(byNum)).id, 'R99/nope')
})

test('GET /v1/certificates/:id negotiates JSON-LD', async () => {
  const response = await call('/v1/certificates/1', {
    headers: { Accept: 'application/ld+json' },
  })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/ld+json; charset=utf-8')
  const payload = await body(response)
  assert.equal(payload['@context'], 'https://schema.org')
  assert.equal(payload['@type'], 'CreativeWork')
  assert.equal(payload['@id'], `${ORIGIN}/v1/certificates/1`)
  assert.equal(payload.identifier, 'R060/2000-GB1-2005.02 Rev. 1')
  assert.deepEqual(payload.sameAs, [
    'https://www.oiml.org/en/oiml-cs/certificat_view?certificate=R060/2000-GB1-2005.02%20Rev.%201',
    'https://oimlsmart.org/cnml/verify/?certificate=R060%2F2000-GB1-2005.02%20Rev.%201',
  ])
  assert.equal(
    payload.isBasedOn,
    `${ORIGIN}/pdfs/certificates/R60/2000/r060-2000-gb1-2005-02-rev1.pdf`,
  )
})

test('unknown paths and wrong methods return JSON errors', async () => {
  const missing = await call('/v1/nope')
  assert.equal(missing.status, 404)
  assert.deepEqual(await body(missing), {
    schema: 'oiml-certificates-api/2',
    error: 'not_found',
  })

  const postList = await call('/v1/certificates', { method: 'POST' })
  assert.equal(postList.status, 405)
  assert.equal(postList.headers.get('allow'), 'GET, HEAD')

  const postHealth = await call('/healthz', { method: 'POST' })
  assert.equal(postHealth.status, 405)
  assert.equal(postHealth.headers.get('allow'), 'GET, HEAD')

  const getDetailPost = await call('/v1/certificates/1', { method: 'POST' })
  assert.equal(getDetailPost.status, 405)
  assert.equal(getDetailPost.headers.get('allow'), 'GET, HEAD')

  // HEAD is supported on GET routes with empty body (RFC 9110 §9.3.2)
  for (const path of ['/healthz', '/v1/certificates', '/v1/certificates/1']) {
    const headRes = await call(path, { method: 'HEAD' })
    assert.equal(headRes.status, 200, `HEAD ${path} should return 200`)
    assert.equal(await headRes.text(), '')
  }

  // Front-door /certificates/* prefix routes to the same endpoints
  const prefixedHealth = await call('/certificates/healthz')
  assert.equal(prefixedHealth.status, 200)
  assert.equal((await body(prefixedHealth)).status, 'ok')

  const prefixedList = await call('/certificates/v1/certificates?limit=1')
  assert.equal(prefixedList.status, 200)
  assert.equal((await body(prefixedList)).certificates.length, 1)

  // Retired static JSON snapshot redirects 301 to /v1/certificates
  const legacyJson = await call('/certificates/api/certificates.json')
  assert.equal(legacyJson.status, 301)
  assert.equal(legacyJson.headers.get('location'), `${ORIGIN}/v1/certificates`)

  const getMcp = await call('/mcp')
  assert.equal(getMcp.status, 405)
  assert.equal(getMcp.headers.get('allow'), 'POST')
})

test('OPTIONS requests return a CORS preflight', async () => {
  const response = await call('/v1/certificates', { method: 'OPTIONS' })
  assert.equal(response.status, 204)
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.ok(response.headers.get('access-control-allow-methods')?.includes('POST'))
  assert.equal(await response.text(), '')
})

test('healthz reports 503 when the store fails', async () => {
  const failingStore = {
    async list() {
      throw new Error('unused')
    },
    async get() {
      throw new Error('unused')
    },
    async health() {
      throw new Error('db down')
    },
  }
  const response = await dispatch(
    new Request('https://api.test/healthz'),
    failingStore,
    { origin: ORIGIN },
  )
  assert.equal(response.status, 503)
  const payload = await body(response)
  assert.equal(payload.status, 'error')
  assert.equal(payload.error, 'store_unavailable')
})

test('default fetch handler requires the D1 binding', async () => {
  const response = await worker.fetch(new Request('https://api.test/healthz'), {})
  assert.equal(response.status, 503)
  const payload = await body(response)
  assert.equal(payload.error, 'database_unavailable')
})

test('custom domain root falls back to the static site while API routes remain worker', async () => {
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input))
    return new Response('<html><title>Certificates</title></html>', { status: 200, headers: { 'content-type': 'text/html' } })
  }) as typeof fetch
  try {
    const store = memoryStore(sampleRows())
    const res = await dispatch(
      new Request('https://certificates.oimlsmart.org/'),
      store,
      { origin: 'https://certificates.oimlsmart.org', pagesOrigin: 'https://certificates-3zu.pages.dev' },
    )
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') || '', /text\/html/)
    assert.equal(calls[0], 'https://certificates-3zu.pages.dev/')
    const missingApi = await dispatch(
      new Request('https://certificates.oimlsmart.org/v1/nope'),
      store,
      { pagesOrigin: 'https://certificates-3zu.pages.dev' },
    )
    assert.equal(missingApi.status, 404)
    assert.equal((await missingApi.json()).schema, 'oiml-certificates-api/2')
  } finally {
    globalThis.fetch = original
  }
})
