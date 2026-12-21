import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildFacets,
  buildSearchText,
  buildWhere,
  certificateJsonLd,
  compareRows,
  detailJsonLd,
  deriveIssuer,
  escapeLike,
  filterRows,
  ftsPhrase,
  listJsonLd,
  normalizeRecommendation,
  paginate,
  parseListQuery,
  searchTokens,
  sortRows,
  toDetail,
  toSummary,
  wantsJsonLd,
} from '../src/core.ts'
import { makeRow, sampleRows } from './fixtures.ts'

test('normalizeRecommendation canonicalizes zero-padded families', () => {
  assert.equal(normalizeRecommendation('R060'), 'R60')
  assert.equal(normalizeRecommendation('r031'), 'R31')
  assert.equal(normalizeRecommendation('R21'), 'R21')
  assert.equal(normalizeRecommendation('  r076 '), 'R76')
  assert.equal(normalizeRecommendation('R000'), 'R0')
  assert.equal(normalizeRecommendation('custom'), 'CUSTOM')
  assert.equal(normalizeRecommendation(null), null)
  assert.equal(normalizeRecommendation('   '), null)
})

test('deriveIssuer reads the issuer code from the certificate number', () => {
  assert.equal(deriveIssuer('R060/2000-GB1-2005.02 Rev. 1'), 'GB1')
  assert.equal(deriveIssuer('R76/2017-A-NL1-23.36 Rev. 0'), 'NL1')
  assert.equal(deriveIssuer('R21/2007-B-GB-19.03'), 'GB')
  assert.equal(deriveIssuer('R051/1996-FI--004..1'), 'FI')
  assert.equal(deriveIssuer('R076/2006--2015.01 Rev. 1'), null)
  assert.equal(deriveIssuer(null), null)
})

test('escapeLike and ftsPhrase make user text safe for SQL and FTS5', () => {
  assert.equal(escapeLike('100%_a\\b'), '100\\%\\_a\\\\b')
  assert.equal(escapeLike('plain'), 'plain')
  assert.equal(ftsPhrase('load'), '"load"')
  assert.equal(ftsPhrase('a"b'), '"a""b"')
  assert.deepEqual(searchTokens('  Foo  foo bar  '), ['foo', 'bar'])
  assert.deepEqual(searchTokens(undefined), [])
})

test('buildSearchText includes structured document designations and parties', () => {
  const rows = sampleRows()
  const text = buildSearchText({
    num: rows[0]!.num,
    recommendation: rows[0]!.recommendation,
    name: rows[0]!.name,
    applicant: rows[0]!.applicant,
    issuer: rows[0]!.issuer,
    year: rows[0]!.year,
    status: rows[0]!.status,
    document: rows[0]!.document,
    digitalized: rows[0]!.digitalized,
  })
  assert.ok(text.includes('r060/2000-gb1-2005.02 rev. 1'))
  assert.ok(text.includes('lp600'))
  assert.ok(text.includes('intercomp'))
  assert.ok(text.includes('double-ended beam strain gauge load cell'))
  assert.ok(text.includes('national weights and measures laboratory'))
  // The digitalized body is searched via FTS / matchesQuery, not searchText.
  assert.ok(!text.includes('industrial weighing'))
  assert.equal(text, text.toLowerCase())
})

test('parseListQuery parses filters, aliases, defaults, and validates paging', () => {
  assert.deepEqual(parseListQuery(new URLSearchParams('')), {
    ok: true,
    filters: {
      q: undefined,
      recommendation: undefined,
      issuer: undefined,
      applicant: undefined,
      year: undefined,
      status: undefined,
      limit: 50,
      offset: 0,
    },
  })

  const parsed = parseListQuery(
    new URLSearchParams(
      'q=load+cell&recommendation=R060&ia=nl1&applicant=anyload&year=2023&status=valid&limit=5000&offset=10',
    ),
  )
  assert.deepEqual(parsed, {
    ok: true,
    filters: {
      q: 'load cell',
      recommendation: 'R60',
      issuer: 'NL1',
      applicant: 'anyload',
      year: '2023',
      status: 'valid',
      limit: 500,
      offset: 10,
    },
  })

  const issuerWins = parseListQuery(new URLSearchParams('issuer=gb1&ia=nl1'))
  assert.deepEqual(issuerWins.ok && issuerWins.filters.issuer, 'GB1')
  const issuerFallback = parseListQuery(new URLSearchParams('ia=nl1'))
  assert.deepEqual(issuerFallback.ok && issuerFallback.filters.issuer, 'NL1')

  assert.deepEqual(parseListQuery(new URLSearchParams('limit=0')), {
    ok: false,
    error: 'invalid_limit',
  })
  assert.deepEqual(parseListQuery(new URLSearchParams('limit=abc')), {
    ok: false,
    error: 'invalid_limit',
  })
  assert.deepEqual(parseListQuery(new URLSearchParams('offset=-1')), {
    ok: false,
    error: 'invalid_offset',
  })
})

const baseFilters = { limit: 50, offset: 0 }

test('filterRows applies every filter dimension and q tokens', () => {
  const rows = sampleRows()

  assert.equal(filterRows(rows, baseFilters).length, 5)

  const r60 = filterRows(rows, { ...baseFilters, recommendation: 'R060' })
  assert.deepEqual(r60.map((row) => row.id).sort(), [1, 2])
  assert.deepEqual(
    filterRows(rows, { ...baseFilters, recommendation: 'R076' }).map((row) => row.id),
    [3],
  )

  assert.deepEqual(
    filterRows(rows, { ...baseFilters, issuer: 'nl1' }).map((row) => row.id),
    [2],
  )
  // Exact issuer match: GB does not match GB1.
  assert.deepEqual(
    filterRows(rows, { ...baseFilters, issuer: 'gb' }).map((row) => row.id),
    [5],
  )

  assert.deepEqual(
    filterRows(rows, { ...baseFilters, applicant: 'anyload' }).map((row) => row.id),
    [2],
  )
  assert.deepEqual(
    filterRows(rows, { ...baseFilters, year: '2018' }).map((row) => row.id),
    [3],
  )
  assert.deepEqual(
    filterRows(rows, { ...baseFilters, status: 'suspended' }).map((row) => row.id),
    [3],
  )

  // q tokens are ANDed; metadata fields include structured document content.
  assert.deepEqual(
    filterRows(rows, { ...baseFilters, q: 'intercomp lp600' }).map((row) => row.id),
    [1],
  )
  assert.deepEqual(
    filterRows(rows, { ...baseFilters, q: 'anyload' }).map((row) => row.id),
    [2],
  )
  // Body-only match: "industrial weighing" only exists in row 1's digitalized body.
  assert.deepEqual(
    filterRows(rows, { ...baseFilters, q: 'industrial weighing' }).map((row) => row.id),
    [1],
  )
  // "bending beam" appears in row 1's body and row 2's structured description.
  assert.deepEqual(
    filterRows(rows, { ...baseFilters, q: 'bending beam' }).map((row) => row.id).sort(),
    [1, 2],
  )

  assert.deepEqual(
    filterRows(rows, { ...baseFilters, recommendation: 'R60', status: 'Suspended' }),
    [],
  )
})

test('buildFacets counts and orders values consistently', () => {
  const facets = buildFacets(sampleRows())
  assert.deepEqual(facets.recommendation, [
    { value: 'R60', count: 2 },
    { value: 'R21', count: 1 },
    { value: 'R49', count: 1 },
    { value: 'R76', count: 1 },
  ])
  assert.deepEqual(facets.issuer, [
    { value: 'DE1', count: 1 },
    { value: 'GB', count: 1 },
    { value: 'GB1', count: 1 },
    { value: 'NL1', count: 1 },
    { value: 'SK1', count: 1 },
  ])
  assert.deepEqual(facets.year, [
    { value: '2005', count: 1 },
    { value: '2018', count: 1 },
    { value: '2019', count: 1 },
    { value: '2023', count: 1 },
    { value: '2024', count: 1 },
  ])
  assert.deepEqual(facets.status, [
    { value: 'Valid', count: 4 },
    { value: 'Suspended', count: 1 },
  ])
})

test('sortRows and paginate are deterministic', () => {
  const rows = sampleRows()
  assert.deepEqual(
    sortRows(rows).map((row) => row.id),
    [1, 3, 5, 4, 2],
  )
  const a = makeRow({ id: 10, num: 'R60/same' })
  const b = makeRow({ id: 11, num: 'R60/same' })
  assert.equal(compareRows(a, b), -1)
  assert.equal(compareRows(b, a), 1)
  assert.deepEqual(paginate([1, 2, 3, 4, 5], 2, 2), [3, 4])
  assert.deepEqual(paginate([1, 2, 3], 50, 5), [])
})

test('toSummary and toDetail expose the typed row shapes', () => {
  const row = sampleRows()[0]!
  const summary = toSummary(row)
  assert.equal(summary.id, 1)
  assert.equal(summary.recommendation, 'R60')
  assert.equal(summary.reconciliation, 'conflict')
  assert.equal(summary.url, '/v1/certificates/1')
  assert.ok(!('document' in summary))
  assert.ok(!('digitalized' in summary))

  const detail = toDetail(row)
  assert.equal(detail.id, 1)
  assert.equal(detail.document?.certificate !== undefined, true)
  assert.equal(detail.digitalized?.body.includes('Bending beam'), true)
  assert.equal(detail.digitalized?.sourcePdf, 'certificates/R60/2000/doc-1.pdf')
  assert.equal(detail.reconciliationDetail?.overall, 'conflict')
  assert.equal(detail.registerView, row.registerView)
})

test('wantsJsonLd implements Accept negotiation', () => {
  assert.equal(wantsJsonLd('application/ld+json'), true)
  assert.equal(wantsJsonLd('application/json, application/ld+json;q=0.9'), true)
  assert.equal(wantsJsonLd('APPLICATION/LD+JSON; charset=utf-8'), true)
  assert.equal(wantsJsonLd('application/ld+json;q=0'), false)
  assert.equal(wantsJsonLd('application/json'), false)
  assert.equal(wantsJsonLd('*/*'), false)
  assert.equal(wantsJsonLd(null), false)
})

test('JSON-LD nodes carry schema.org context and certificate fields', () => {
  const [row] = sampleRows()
  const summary = toSummary(row!)
  const node = certificateJsonLd(summary, 'https://certificates.oimlsmart.org')
  assert.equal(node['@type'], 'CreativeWork')
  assert.equal(node['@id'], 'https://certificates.oimlsmart.org/v1/certificates/1')
  assert.equal(node.identifier, 'R060/2000-GB1-2005.02 Rev. 1')
  assert.equal(node.genre, 'OIML R60 certificate')
  assert.deepEqual(node.creator, { '@type': 'Organization', name: 'A&D Instruments Ltd.' })
  assert.deepEqual(node.publisher, { '@type': 'Organization', identifier: 'GB1' })

  const detailNode = detailJsonLd(toDetail(row!), 'https://certificates.oimlsmart.org')
  assert.equal(detailNode['@context'], 'https://schema.org')
  assert.deepEqual(detailNode.sameAs, [
    'https://www.oiml.org/en/oiml-cs/certificat_view?certificate=R060/2000-GB1-2005.02%20Rev.%201',
    'https://oimlsmart.org/cnml/verify/?certificate=R060%2F2000-GB1-2005.02%20Rev.%201',
  ])
  assert.equal(
    detailNode.isBasedOn,
    'https://certificates.oimlsmart.org/pdfs/certificates/R60/2000/r060-2000-gb1-2005-02-rev1.pdf',
  )

  const list = listJsonLd(
    { total: 5, offset: 2, certificates: [summary] },
    'https://certificates.oimlsmart.org',
  )
  assert.equal(list['@context'], 'https://schema.org')
  assert.equal(list['@type'], 'ItemList')
  assert.equal(list.totalItems, 5)
  const items = list.itemListElement as Array<Record<string, unknown>>
  assert.equal(items[0]!.position, 3)
  assert.equal((items[0]!.item as Record<string, unknown>).identifier, summary.num)
})

test('buildWhere mirrors filters, escapes LIKE, and quotes FTS tokens', () => {
  assert.deepEqual(buildWhere(baseFilters), { sql: '', params: [] })

  const where = buildWhere({
    recommendation: 'R060',
    issuer: 'nl1',
    applicant: "O'Reilly 50%",
    year: '2023',
    status: 'Valid',
    q: 'Load Cell',
    limit: 50,
    offset: 0,
  })
  assert.ok(where.sql.startsWith('WHERE '))
  assert.ok(where.sql.includes('c.recommendation = ?'))
  assert.ok(where.sql.includes('upper(c.issuer) = ?'))
  assert.ok(where.sql.includes("lower(coalesce(c.applicant, '')) LIKE ? ESCAPE '\\'"))
  assert.ok(where.sql.includes('c.year = ?'))
  assert.ok(where.sql.includes('lower(c.status) = ?'))
  assert.ok(where.sql.includes('certificates_fts MATCH ?'))
  assert.deepEqual(where.params, [
    'R60',
    'NL1',
    "%o'reilly 50\\%%",
    '2023',
    'valid',
    '%load%',
    '"load"',
    '%cell%',
    '"cell"',
  ])
})
