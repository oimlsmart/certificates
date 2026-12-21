// Pure domain logic for the OIML-CS certificates Worker.
//
// No Cloudflare, Node, or network imports: the same module runs inside the
// Worker bundle and under `node --test` (Node strips the TypeScript types).

import { buildCertificateLinks, type LinkOrigins } from './links.ts'

export const API_SCHEMA = 'oiml-certificates-api/2'
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 500

export interface DigitalizedDoc {
  certId: number
  rec: string
  year: string
  slug: string
  num: string
  applicant: string | null
  issuingYear: string | null
  status: string | null
  issuer: string | null
  extractionMethod: string | null
  sourcePdf: string | null
  body: string
}

/** The canonical row shape produced by worker/scripts/ingest.mjs. */
export interface CertificateRow {
  id: number
  num: string
  recommendation: string
  name: string | null
  applicant: string | null
  year: string | null
  status: string | null
  issuer: string | null
  idStatus: number | null
  downloadStatus: string | null
  fileName: string | null
  localPath: string | null
  registerView: string | null
  hasDigitalized: boolean
  hasStructured: boolean
  reconciliationOverall: string | null
  searchText: string
  document: Record<string, unknown> | null
  provenance: Record<string, unknown> | null
  reconciliation: Record<string, unknown> | null
  digitalized: DigitalizedDoc | null
}

/** The list-row shape returned by GET /v1/certificates. */
export interface CertificateSummary {
  id: number
  num: string
  recommendation: string
  name: string | null
  applicant: string | null
  year: string | null
  status: string | null
  issuer: string | null
  idStatus: number | null
  downloadStatus: string | null
  hasDigitalized: boolean
  hasStructured: boolean
  reconciliation: string | null
  url: string
}

/** The full shape returned by GET /v1/certificates/:id. */
export interface CertificateDetail extends CertificateSummary {
  registerView: string | null
  fileName: string | null
  localPath: string | null
  document: Record<string, unknown> | null
  provenance: Record<string, unknown> | null
  reconciliationDetail: Record<string, unknown> | null
  digitalized: DigitalizedDoc | null
}

export interface CertificateFilters {
  q?: string
  recommendation?: string
  issuer?: string
  applicant?: string
  year?: string
  status?: string
  limit: number
  offset: number
}

export type ParsedFilters =
  | { ok: true; filters: CertificateFilters }
  | { ok: false; error: string }

export const FACET_DIMENSIONS = ['recommendation', 'issuer', 'year', 'status'] as const
export type FacetDimension = (typeof FACET_DIMENSIONS)[number]

export const FACET_COLUMNS: Record<FacetDimension, string> = {
  recommendation: 'recommendation',
  issuer: 'issuer',
  year: 'year',
  status: 'status',
}

export interface FacetValue {
  value: string
  count: number
}

export type Facets = Record<FacetDimension, FacetValue[]>

/** Canonicalize a Recommendation family: R060 / r60 -> R60. */
export function normalizeRecommendation(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const match = /^r0*(\d+)$/i.exec(trimmed)
  if (!match) return trimmed.toUpperCase()
  return `R${Number(match[1])}`
}

/**
 * Issuer/IA code encoded in a certificate number, e.g. R060/2000-GB1-2005.02 ->
 * GB1, R21/2007-B-GB-19.03 -> GB, R051/1996-FI--004..1 -> FI. The scheme
 * segment is a single letter (A/B), so a two-letter segment is the issuer code.
 */
export function deriveIssuer(num: string | null | undefined): string | null {
  if (!num) return null
  const match = /-([A-Z]{2}\d*)-/.exec(num)
  return match ? match[1]! : null
}

export function searchTokens(q: string | null | undefined): string[] {
  if (!q) return []
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean)
  return [...new Set(tokens)]
}

function documentSearchBits(document: unknown): string[] {
  if (!document || typeof document !== 'object') return []
  const doc = document as Record<string, unknown>
  const bits: string[] = []
  const certifiedType = doc.certified_type
  if (certifiedType && typeof certifiedType === 'object') {
    const ct = certifiedType as Record<string, unknown>
    if (typeof ct.description === 'string') bits.push(ct.description)
    if (Array.isArray(ct.type_designations)) {
      for (const value of ct.type_designations) {
        if (typeof value === 'string') bits.push(value)
      }
    }
  }
  for (const key of ['manufacturers', 'applicants']) {
    const list = doc[key]
    if (!Array.isArray(list)) continue
    for (const party of list) {
      if (party && typeof party === 'object' && typeof (party as Record<string, unknown>).name === 'string') {
        bits.push((party as Record<string, unknown>).name as string)
      }
    }
  }
  const issuingAuthority = doc.issuing_authority
  if (issuingAuthority && typeof issuingAuthority === 'object') {
    const name = (issuingAuthority as Record<string, unknown>).name
    if (typeof name === 'string') bits.push(name)
  }
  const certificate = doc.certificate
  if (certificate && typeof certificate === 'object') {
    const number = (certificate as Record<string, unknown>).number
    if (typeof number === 'string') bits.push(number)
  }
  return bits
}

export interface SearchTextInput {
  num?: string | null
  recommendation?: string | null
  name?: string | null
  applicant?: string | null
  issuer?: string | null
  year?: string | null
  status?: string | null
  document?: unknown
  digitalized?: Pick<DigitalizedDoc, 'num' | 'applicant' | 'issuer'> | null
}

/** Lower-cased metadata haystack stored in D1 as certificates.search_text. */
export function buildSearchText(input: SearchTextInput): string {
  const bits: Array<string | null | undefined> = [
    input.num,
    input.recommendation,
    input.name,
    input.applicant,
    input.issuer,
    input.year,
    input.status,
    input.digitalized?.num,
    input.digitalized?.applicant,
    input.digitalized?.issuer,
    ...documentSearchBits(input.document),
  ]
  return bits
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join(' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function matchesQuery(
  row: Pick<CertificateRow, 'searchText' | 'digitalized'>,
  tokens: string[],
): boolean {
  if (tokens.length === 0) return true
  const body = row.digitalized?.body ? row.digitalized.body.toLowerCase() : ''
  const metadata = (row.searchText ?? '').toLowerCase()
  const haystack = body ? `${metadata}\n${body}` : metadata
  return tokens.every((token) => haystack.includes(token))
}

export function filterRows(rows: CertificateRow[], filters: CertificateFilters): CertificateRow[] {
  const tokens = searchTokens(filters.q)
  const recommendation = filters.recommendation
    ? normalizeRecommendation(filters.recommendation)
    : null
  const issuer = filters.issuer ? filters.issuer.toUpperCase() : null
  const applicant = filters.applicant ? filters.applicant.toLowerCase() : null
  const year = filters.year ?? null
  const status = filters.status ? filters.status.toLowerCase() : null

  return rows.filter((row) => {
    if (recommendation && row.recommendation !== recommendation) return false
    if (issuer && (row.issuer ?? '').toUpperCase() !== issuer) return false
    if (applicant && !(row.applicant ?? '').toLowerCase().includes(applicant)) return false
    if (year && row.year !== year) return false
    if (status && (row.status ?? '').toLowerCase() !== status) return false
    if (tokens.length > 0 && !matchesQuery(row, tokens)) return false
    return true
  })
}

function compareFacets(a: FacetValue, b: FacetValue): number {
  if (b.count !== a.count) return b.count - a.count
  return a.value < b.value ? -1 : a.value > b.value ? 1 : 0
}

export function buildFacets(rows: CertificateRow[]): Facets {
  const facets: Facets = { recommendation: [], issuer: [], year: [], status: [] }
  for (const dimension of FACET_DIMENSIONS) {
    const counts = new Map<string, number>()
    for (const row of rows) {
      const value = row[dimension]
      if (typeof value !== 'string' || value === '') continue
      counts.set(value, (counts.get(value) ?? 0) + 1)
    }
    facets[dimension] = [...counts.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort(compareFacets)
  }
  return facets
}

export function compareRows(a: CertificateRow, b: CertificateRow): number {
  const an = a.num.toLowerCase()
  const bn = b.num.toLowerCase()
  if (an < bn) return -1
  if (an > bn) return 1
  return a.id - b.id
}

export function sortRows(rows: CertificateRow[]): CertificateRow[] {
  return [...rows].sort(compareRows)
}

export function paginate<T>(rows: T[], limit: number, offset: number): T[] {
  return rows.slice(offset, offset + limit)
}

export function toSummary(row: CertificateRow): CertificateSummary {
  return {
    id: row.id,
    num: row.num,
    recommendation: row.recommendation,
    name: row.name,
    applicant: row.applicant,
    year: row.year,
    status: row.status,
    issuer: row.issuer,
    idStatus: row.idStatus,
    downloadStatus: row.downloadStatus,
    hasDigitalized: row.hasDigitalized,
    hasStructured: row.hasStructured,
    reconciliation: row.reconciliationOverall,
    url: `/v1/certificates/${row.id}`,
  }
}

export function toDetail(row: CertificateRow): CertificateDetail {
  return {
    ...toSummary(row),
    registerView: row.registerView,
    fileName: row.fileName,
    localPath: row.localPath,
    document: row.document,
    provenance: row.provenance,
    reconciliationDetail: row.reconciliation,
    digitalized: row.digitalized,
  }
}

function readParam(params: URLSearchParams, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = params.get(name)
    if (value !== null && value.trim() !== '') return value.trim()
  }
  return undefined
}

export function parseListQuery(params: URLSearchParams): ParsedFilters {
  const q = readParam(params, 'q')
  const recommendationRaw = readParam(params, 'recommendation')
  const recommendation = recommendationRaw
    ? normalizeRecommendation(recommendationRaw) ?? undefined
    : undefined
  const issuerRaw = readParam(params, 'issuer', 'ia')
  const issuer = issuerRaw ? issuerRaw.toUpperCase() : undefined
  const applicant = readParam(params, 'applicant')
  const year = readParam(params, 'year')
  const status = readParam(params, 'status')

  const limitRaw = readParam(params, 'limit')
  let limit = DEFAULT_LIMIT
  if (limitRaw !== undefined) {
    if (!/^\d+$/.test(limitRaw)) return { ok: false, error: 'invalid_limit' }
    limit = Number(limitRaw)
    if (limit < 1) return { ok: false, error: 'invalid_limit' }
    if (limit > MAX_LIMIT) limit = MAX_LIMIT
  }

  const offsetRaw = readParam(params, 'offset')
  let offset = 0
  if (offsetRaw !== undefined) {
    if (!/^\d+$/.test(offsetRaw)) return { ok: false, error: 'invalid_offset' }
    offset = Number(offsetRaw)
  }

  return {
    ok: true,
    filters: { q, recommendation, issuer, applicant, year, status, limit, offset },
  }
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

/** Quote a user token as an FTS5 string so MATCH never sees raw syntax. */
export function ftsPhrase(token: string): string {
  return `"${token.replace(/"/g, '""')}"`
}

export interface SqlWhere {
  sql: string
  params: unknown[]
}

/**
 * Build the shared WHERE clause (over certificates aliased as `c`) for the
 * D1 store. Mirrors filterRows(): same filters, same q-token semantics, with
 * FTS5 on the digitalized body as the in-database search path.
 */
export function buildWhere(filters: CertificateFilters): SqlWhere {
  const clauses: string[] = []
  const params: unknown[] = []

  const recommendation = filters.recommendation
    ? normalizeRecommendation(filters.recommendation)
    : null
  if (recommendation) {
    clauses.push('c.recommendation = ?')
    params.push(recommendation)
  }
  if (filters.issuer) {
    clauses.push('upper(c.issuer) = ?')
    params.push(filters.issuer.toUpperCase())
  }
  if (filters.applicant) {
    clauses.push("lower(coalesce(c.applicant, '')) LIKE ? ESCAPE '\\'")
    params.push(`%${escapeLike(filters.applicant.toLowerCase())}%`)
  }
  if (filters.year) {
    clauses.push('c.year = ?')
    params.push(filters.year)
  }
  if (filters.status) {
    clauses.push('lower(c.status) = ?')
    params.push(filters.status.toLowerCase())
  }
  for (const token of searchTokens(filters.q)) {
    clauses.push(
      "(c.search_text LIKE ? ESCAPE '\\' OR c.id IN (SELECT rowid FROM certificates_fts WHERE certificates_fts MATCH ?))",
    )
    params.push(`%${escapeLike(token)}%`, ftsPhrase(token))
  }

  return { sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params }
}

/**
 * Content negotiation: true when the Accept header asks for
 * application/ld+json with a non-zero q value.
 */
export function wantsJsonLd(accept: string | null | undefined): boolean {
  if (!accept) return false
  for (const part of accept.split(',')) {
    const pieces = part.trim().toLowerCase().split(';').map((piece) => piece.trim())
    if (pieces[0] !== 'application/ld+json') continue
    const qParam = pieces.find((piece) => piece.startsWith('q='))
    if (qParam) {
      const q = Number(qParam.slice(2))
      if (Number.isFinite(q) && q <= 0) continue
    }
    return true
  }
  return false
}

export interface JsonLdNode {
  [key: string]: unknown
}

export function certificateJsonLd(
  cert: CertificateSummary | CertificateDetail,
  origin: string,
  origins: LinkOrigins = {},
): JsonLdNode {
  const links = buildCertificateLinks(cert, { ...origins, origin })
  const node: JsonLdNode = {
    '@type': 'CreativeWork',
    '@id': links.self,
    identifier: cert.num,
    name: cert.name ?? cert.num,
    genre: `OIML ${cert.recommendation} certificate`,
    url: links.self,
  }
  if (cert.year) node.dateCreated = cert.year
  if (cert.status) node.creativeWorkStatus = cert.status
  if (cert.applicant) node.creator = { '@type': 'Organization', name: cert.applicant }
  if (cert.issuer) node.publisher = { '@type': 'Organization', identifier: cert.issuer }
  const sameAsIris = [links.registerView, links.cnml.verify].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  )
  if (sameAsIris.length === 1) node.sameAs = sameAsIris[0]
  else if (sameAsIris.length > 1) node.sameAs = sameAsIris
  if (links.pdf) {
    node.isBasedOn = links.pdf
    node.encoding = {
      '@type': 'MediaObject',
      encodingFormat: 'application/pdf',
      contentUrl: links.pdf,
    }
  }
  node.potentialAction = {
    '@type': 'CheckAction',
    name: 'Verify certificate in CNML',
    target: links.cnml.verify,
  }
  node['oiml:cnmlVerify'] = links.cnml.verify
  node['oiml:cnmlStatus'] = links.cnml.status
  node['dcterms:conformsTo'] = {
    '@id': links.recommendation.url,
    identifier: links.recommendation.id,
  }
  node.about = links.vocabulary.map((term) => ({
    '@id': term.url,
    name: term.term,
  }))
  return node
}

export function listJsonLd(
  result: { total: number; offset: number; certificates: CertificateSummary[] },
  origin: string,
  origins: LinkOrigins = {},
): JsonLdNode {
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    totalItems: result.total,
    numberOfItems: result.certificates.length,
    itemListElement: result.certificates.map((cert, index) => ({
      '@type': 'ListItem',
      position: result.offset + index + 1,
      item: certificateJsonLd(cert, origin, origins),
    })),
  }
}

export function detailJsonLd(
  detail: CertificateDetail,
  origin: string,
  origins: LinkOrigins = {},
): JsonLdNode {
  return {
    '@context': 'https://schema.org',
    ...certificateJsonLd(detail, origin, origins),
  }
}
