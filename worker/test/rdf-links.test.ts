import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker, { dispatch } from '../src/index.ts'
import { toDetail } from '../src/core.ts'
import { buildCertificateLinks } from '../src/links.ts'
import { detailTurtle, escapeTurtleString, listTurtle, negotiateFormat } from '../src/turtle.ts'
import { memoryStore } from '../src/store.ts'
import { makeRow, sampleRows } from './fixtures.ts'

const ORIGIN = 'https://certificates.oimlsmart.org'

function call(
  path: string,
  init?: RequestInit,
  options?: {
    origin?: string
    cnmlOrigin?: string
    publicationsOrigin?: string
    vocabOrigin?: string
  },
): Promise<Response> {
  const request = new Request(`https://api.test${path}`, init)
  return dispatch(request, memoryStore(sampleRows()), {
    origin: ORIGIN,
    ...options,
  })
}

test('negotiateFormat parses Accept headers with q-weights and specificity', () => {
  assert.equal(negotiateFormat('text/turtle'), 'turtle')
  assert.equal(negotiateFormat('TEXT/TURTLE; charset=utf-8'), 'turtle')
  assert.equal(negotiateFormat('application/ld+json'), 'jsonld')
  assert.equal(negotiateFormat('application/json'), 'json')
  assert.equal(negotiateFormat('*/*'), 'json')
  assert.equal(negotiateFormat(''), 'json')
  assert.equal(negotiateFormat(null), 'json')
  assert.equal(negotiateFormat(undefined), 'json')

  // q-weight ordering
  assert.equal(negotiateFormat('text/turtle;q=0.9, application/ld+json;q=0.5'), 'turtle')
  assert.equal(negotiateFormat('text/turtle;q=0.5, application/ld+json;q=0.9'), 'jsonld')
  assert.equal(negotiateFormat('application/json;q=0.8, text/turtle;q=0.9'), 'turtle')

  // q=0 exclusion
  assert.equal(negotiateFormat('text/turtle;q=0'), 'json')
  assert.equal(negotiateFormat('text/turtle;q=0, application/ld+json;q=0.8'), 'jsonld')
  assert.equal(negotiateFormat('application/ld+json;q=0, text/turtle;q=0.4'), 'turtle')

  // Specificity tie-breaking over wildcards
  assert.equal(negotiateFormat('*/*, text/turtle'), 'turtle')
  assert.equal(negotiateFormat('*/*;q=1, application/ld+json;q=1'), 'jsonld')
  assert.equal(negotiateFormat('text/*;q=0.8, application/ld+json;q=0.8'), 'jsonld')
})

test('buildCertificateLinks builds canonical CNML, recommendation, vocab, and PDF links', () => {
  const rows = sampleRows()
  const detailWithPdf = toDetail(rows[0]!)
  const linksWithPdf = buildCertificateLinks(detailWithPdf, { origin: ORIGIN })

  assert.equal(linksWithPdf.self, `${ORIGIN}/v1/certificates/1`)
  assert.equal(
    linksWithPdf.pdf,
    `${ORIGIN}/pdfs/certificates/R60/2000/r060-2000-gb1-2005-02-rev1.pdf`,
  )
  assert.equal(
    linksWithPdf.registerView,
    'https://www.oiml.org/en/oiml-cs/certificat_view?certificate=R060/2000-GB1-2005.02%20Rev.%201',
  )
  assert.equal(
    linksWithPdf.cnml.verify,
    'https://cnml.oimlsmart.org/verify?certificate=R060%2F2000-GB1-2005.02%20Rev.%201',
  )
  assert.equal(
    linksWithPdf.cnml.status,
    'https://cnml.oimlsmart.org/v1/status?certificate=R060%2F2000-GB1-2005.02%20Rev.%201',
  )
  assert.deepEqual(linksWithPdf.recommendation, {
    id: 'R60',
    url: 'https://oimlsmart.org/publications/r/R60',
  })
  assert.ok(linksWithPdf.vocabulary.some((v) => v.term === 'oiml-certificate'))
  assert.ok(linksWithPdf.vocabulary.some((v) => v.term === 'issuing-authority'))
  assert.ok(linksWithPdf.vocabulary.some((v) => v.term === 'conformity-status'))
  assert.ok(
    linksWithPdf.vocabulary.every((v) =>
      v.url.startsWith('https://oimlsmart.org/vocab/terms/'),
    ),
  )

  const detailWithoutPdf = toDetail(rows[3]!)
  const linksWithoutPdf = buildCertificateLinks(detailWithoutPdf, { origin: ORIGIN })
  assert.equal(linksWithoutPdf.pdf, null)
})

test('GET /v1/certificates negotiates text/turtle with ItemList and item triples', async () => {
  const response = await call('/v1/certificates?limit=2', {
    headers: { Accept: 'text/turtle' },
  })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/turtle; charset=utf-8')
  assert.equal(response.headers.get('vary'), 'Accept')

  const body = await response.text()
  assert.ok(body.includes('@prefix schema: <https://schema.org/> .'))
  assert.ok(body.includes('@prefix dcterms: <http://purl.org/dc/terms/> .'))
  assert.ok(body.includes('@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .'))
  assert.ok(body.includes('@prefix oiml: <https://oimlsmart.org/vocab/terms/> .'))
  assert.ok(body.includes('@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .'))
  assert.ok(body.includes(`<${ORIGIN}/v1/certificates>`))
  assert.ok(body.includes('a schema:ItemList'))
  assert.ok(body.includes('schema:numberOfItems 2'))
  assert.ok(body.includes('oiml:totalItems 5'))
  assert.ok(body.includes('schema:itemListElement'))
  assert.ok(body.includes(`<${ORIGIN}/v1/certificates/1>`))
  assert.ok(body.includes('a schema:CreativeWork'))
  assert.ok(body.includes('dcterms:conformsTo <https://oimlsmart.org/publications/r/R60>'))
})

test('GET /v1/certificates/:id negotiates text/turtle with full cross-links and escapes literals', async () => {
  const response = await call('/v1/certificates/1', {
    headers: { Accept: 'text/turtle;q=0.9, application/ld+json;q=0.5' },
  })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/turtle; charset=utf-8')
  assert.equal(response.headers.get('vary'), 'Accept')

  const body = await response.text()
  assert.ok(body.includes(`<${ORIGIN}/v1/certificates/1>`))
  assert.ok(body.includes('schema:identifier "R060/2000-GB1-2005.02 Rev. 1"'))
  assert.ok(body.includes('schema:name "LP600 (Class D0.5)"'))
  assert.ok(body.includes('schema:sameAs'))
  assert.ok(
    body.includes(
      '<https://cnml.oimlsmart.org/verify?certificate=R060%2F2000-GB1-2005.02%20Rev.%201>',
    ),
  )
  assert.ok(
    body.includes(
      'oiml:cnmlStatus <https://cnml.oimlsmart.org/v1/status?certificate=R060%2F2000-GB1-2005.02%20Rev.%201>',
    ),
  )
  assert.ok(body.includes('dcterms:conformsTo <https://oimlsmart.org/publications/r/R60>'))
  assert.ok(
    body.includes('schema:about <https://oimlsmart.org/vocab/terms/oiml-certificate>'),
  )
  assert.ok(
    body.includes(
      `schema:isBasedOn <${ORIGIN}/pdfs/certificates/R60/2000/r060-2000-gb1-2005-02-rev1.pdf>`,
    ),
  )
  assert.ok(body.includes('schema:encoding [ a schema:MediaObject'))

  // Literal escaping
  assert.equal(escapeTurtleString('a\\b"c\nd\re\tf'), 'a\\\\b\\"c\\nd\\re\\tf')
  const tricky = toDetail(
    makeRow({
      id: 99,
      num: 'R60/2026-A-GB1-99',
      name: 'Load "Cell"\nLine2\\Slash\tTab',
      applicant: 'Acme "Scales" Ltd.',
    }),
  )
  const ttl = detailTurtle(tricky, ORIGIN)
  assert.ok(ttl.includes('schema:name "Load \\"Cell\\"\\nLine2\\\\Slash\\tTab"'))
  assert.ok(ttl.includes('schema:name "Acme \\"Scales\\" Ltd."'))
  const listTtl = listTurtle({ total: 1, offset: 0, certificates: [tricky] }, ORIGIN)
  assert.ok(listTtl.includes('schema:position 1'))
})

test('GET /v1/certificates/:id JSON and JSON-LD responses include cross-links and PDF link', async () => {
  const jsonRes = await call('/v1/certificates/1')
  assert.equal(jsonRes.status, 200)
  assert.equal(jsonRes.headers.get('content-type'), 'application/json; charset=utf-8')
  const jsonPayload = (await jsonRes.json()) as any
  assert.equal(jsonPayload.certificate.links.self, `${ORIGIN}/v1/certificates/1`)
  assert.equal(
    jsonPayload.certificate.links.pdf,
    `${ORIGIN}/pdfs/certificates/R60/2000/r060-2000-gb1-2005-02-rev1.pdf`,
  )
  assert.equal(
    jsonPayload.certificate.links.cnml.verify,
    'https://cnml.oimlsmart.org/verify?certificate=R060%2F2000-GB1-2005.02%20Rev.%201',
  )
  assert.equal(
    jsonPayload.certificate.links.cnml.status,
    'https://cnml.oimlsmart.org/v1/status?certificate=R060%2F2000-GB1-2005.02%20Rev.%201',
  )
  assert.deepEqual(jsonPayload.certificate.links.recommendation, {
    id: 'R60',
    url: 'https://oimlsmart.org/publications/r/R60',
  })
  assert.ok(jsonPayload.certificate.links.vocabulary.length >= 4)

  const noPdfJson = (await (await call('/v1/certificates/4')).json()) as any
  assert.equal(noPdfJson.certificate.links.pdf, null)

  const jsonLdRes = await call('/v1/certificates/1', {
    headers: { Accept: 'application/ld+json' },
  })
  assert.equal(jsonLdRes.status, 200)
  assert.equal(jsonLdRes.headers.get('content-type'), 'application/ld+json; charset=utf-8')
  const ldPayload = (await jsonLdRes.json()) as any
  assert.equal(
    ldPayload['oiml:cnmlVerify'],
    'https://cnml.oimlsmart.org/verify?certificate=R060%2F2000-GB1-2005.02%20Rev.%201',
  )
  assert.equal(
    ldPayload['oiml:cnmlStatus'],
    'https://cnml.oimlsmart.org/v1/status?certificate=R060%2F2000-GB1-2005.02%20Rev.%201',
  )
  assert.deepEqual(ldPayload['dcterms:conformsTo'], {
    '@id': 'https://oimlsmart.org/publications/r/R60',
    identifier: 'R60',
  })
  assert.ok(Array.isArray(ldPayload.about))
  assert.ok(
    ldPayload.about.some(
      (item: any) => item['@id'] === 'https://oimlsmart.org/vocab/terms/oiml-certificate',
    ),
  )
  assert.equal(
    ldPayload.encoding.contentUrl,
    `${ORIGIN}/pdfs/certificates/R60/2000/r060-2000-gb1-2005-02-rev1.pdf`,
  )
})

test('CNML_ORIGIN, PUBLICATIONS_ORIGIN, and VOCAB_ORIGIN are configurable', async () => {
  const customOptions = {
    cnmlOrigin: 'https://cnml.staging.example/',
    publicationsOrigin: 'https://pubs.staging.example/docs/',
    vocabOrigin: 'https://vocab.staging.example/',
  }

  const jsonRes = await call('/v1/certificates/1', undefined, customOptions)
  const jsonPayload = (await jsonRes.json()) as any
  assert.equal(
    jsonPayload.certificate.links.cnml.verify,
    'https://cnml.staging.example/verify?certificate=R060%2F2000-GB1-2005.02%20Rev.%201',
  )
  assert.equal(
    jsonPayload.certificate.links.recommendation.url,
    'https://pubs.staging.example/docs/r/R60',
  )
  assert.equal(
    jsonPayload.certificate.links.vocabulary[0].url,
    'https://vocab.staging.example/terms/oiml-certificate',
  )

  const turtleRes = await call(
    '/v1/certificates/1',
    { headers: { Accept: 'text/turtle' } },
    customOptions,
  )
  const turtleBody = await turtleRes.text()
  assert.ok(turtleBody.includes('@prefix oiml: <https://vocab.staging.example/terms/> .'))
  assert.ok(
    turtleBody.includes('dcterms:conformsTo <https://pubs.staging.example/docs/r/R60>'),
  )
  assert.ok(
    turtleBody.includes(
      'oiml:cnmlStatus <https://cnml.staging.example/v1/status?certificate=R060%2F2000-GB1-2005.02%20Rev.%201>',
    ),
  )

  // Worker Env type accepts the new origin bindings
  const envRes = await worker.fetch(new Request('https://api.test/healthz'), {
    CNML_ORIGIN: 'https://cnml.staging.example',
    PUBLICATIONS_ORIGIN: 'https://pubs.staging.example',
    VOCAB_ORIGIN: 'https://vocab.staging.example',
  })
  assert.equal(envRes.status, 503)
})
