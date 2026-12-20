// Data access for the OIML-CS certificates Worker.
//
// Two interchangeable stores: an in-memory store (used by tests and small
// fixtures) and a D1 store (production, via the DB binding). Both return the
// same typed shapes from core.ts.

import {
  type CertificateDetail,
  type CertificateFilters,
  type CertificateRow,
  type CertificateSummary,
  type DigitalizedDoc,
  type Facets,
  FACET_COLUMNS,
  FACET_DIMENSIONS,
  type SqlWhere,
  buildFacets,
  buildWhere,
  filterRows,
  paginate,
  sortRows,
  toDetail,
  toSummary,
} from './core.ts'

export interface ListResult {
  total: number
  limit: number
  offset: number
  certificates: CertificateSummary[]
  facets: Facets
}

export interface HealthResult {
  ok: boolean
  certificates: number
}

export interface CertificateStore {
  list(filters: CertificateFilters): Promise<ListResult>
  get(idOrNum: string): Promise<CertificateDetail | null>
  health(): Promise<HealthResult>
}

export function memoryStore(rows: CertificateRow[]): CertificateStore {
  const sorted = sortRows(rows)
  return {
    async list(filters: CertificateFilters): Promise<ListResult> {
      const matched = filterRows(sorted, filters)
      return {
        total: matched.length,
        limit: filters.limit,
        offset: filters.offset,
        certificates: paginate(matched, filters.limit, filters.offset).map(toSummary),
        facets: buildFacets(matched),
      }
    },
    async get(idOrNum: string): Promise<CertificateDetail | null> {
      const query = idOrNum.trim()
      if (!query) return null
      let found: CertificateRow | undefined
      if (/^\d+$/.test(query)) {
        const id = Number(query)
        found = sorted.find((row) => row.id === id)
      }
      if (!found) {
        const lower = query.toLowerCase()
        // Duplicate certificate numbers exist in the register; pick the lowest id.
        found = sorted
          .filter((row) => row.num.toLowerCase() === lower)
          .sort((a, b) => a.id - b.id)[0]
      }
      return found ? toDetail(found) : null
    },
    async health(): Promise<HealthResult> {
      return { ok: true, certificates: sorted.length }
    },
  }
}

// Minimal structural D1 types so no @cloudflare/workers-types dependency is
// needed for tests or local type-checking.
export interface D1Result<T = Record<string, unknown>> {
  results?: T[]
  success?: boolean
  meta?: unknown
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement
}

const SUMMARY_COLUMNS = `c.id, c.num, c.recommendation, c.name, c.applicant, c.year, c.status, c.issuer,
  c.id_status, c.download_status, c.has_digitalized, c.has_structured, c.reconciliation_overall`

const DETAIL_COLUMNS = `${SUMMARY_COLUMNS}, c.file_name, c.local_path, c.register_view, c.search_text,
  c.document_json, c.provenance_json, c.reconciliation_json`

function strOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return typeof value === 'string' ? value : String(value)
}

function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function jsonOrNull(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string' || value === '') return null
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function rowFromSql(row: Record<string, unknown>, detail: boolean): CertificateRow {
  return {
    id: Number(row.id),
    num: String(row.num ?? ''),
    recommendation: String(row.recommendation ?? ''),
    name: strOrNull(row.name),
    applicant: strOrNull(row.applicant),
    year: strOrNull(row.year),
    status: strOrNull(row.status),
    issuer: strOrNull(row.issuer),
    idStatus: numOrNull(row.id_status),
    downloadStatus: strOrNull(row.download_status),
    fileName: detail ? strOrNull(row.file_name) : null,
    localPath: detail ? strOrNull(row.local_path) : null,
    registerView: detail ? strOrNull(row.register_view) : null,
    hasDigitalized: Boolean(Number(row.has_digitalized ?? 0)),
    hasStructured: Boolean(Number(row.has_structured ?? 0)),
    reconciliationOverall: strOrNull(row.reconciliation_overall),
    searchText: detail ? String(row.search_text ?? '') : '',
    document: detail ? jsonOrNull(row.document_json) : null,
    provenance: detail ? jsonOrNull(row.provenance_json) : null,
    reconciliation: detail ? jsonOrNull(row.reconciliation_json) : null,
    digitalized: null,
  }
}

function digitalizedFromSql(row: Record<string, unknown>): DigitalizedDoc {
  return {
    certId: Number(row.cert_id),
    rec: String(row.rec ?? ''),
    year: String(row.year ?? ''),
    slug: String(row.slug ?? ''),
    num: String(row.num ?? ''),
    applicant: strOrNull(row.applicant),
    issuingYear: strOrNull(row.issuing_year),
    status: strOrNull(row.status),
    issuer: strOrNull(row.issuer),
    extractionMethod: strOrNull(row.extraction_method),
    sourcePdf: strOrNull(row.source_pdf),
    body: String(row.body ?? ''),
  }
}

async function facetCounts(db: D1Database, where: SqlWhere): Promise<Facets> {
  const facets: Facets = { recommendation: [], issuer: [], year: [], status: [] }
  for (const dimension of FACET_DIMENSIONS) {
    const column = FACET_COLUMNS[dimension]
    const clause = where.sql
      ? `${where.sql} AND c.${column} IS NOT NULL AND c.${column} != ''`
      : `WHERE c.${column} IS NOT NULL AND c.${column} != ''`
    const result = await db
      .prepare(
        `SELECT c.${column} AS value, COUNT(*) AS count FROM certificates c ${clause} ` +
          `GROUP BY c.${column} ORDER BY COUNT(*) DESC, c.${column} ASC`,
      )
      .bind(...where.params)
      .all<{ value: unknown; count: unknown }>()
    facets[dimension] = (result.results ?? []).map((row) => ({
      value: String(row.value),
      count: Number(row.count),
    }))
  }
  return facets
}

export function d1Store(db: D1Database): CertificateStore {
  return {
    async list(filters: CertificateFilters): Promise<ListResult> {
      const where = buildWhere(filters)
      const countRow = await db
        .prepare(`SELECT COUNT(*) AS n FROM certificates c ${where.sql}`)
        .bind(...where.params)
        .first<{ n?: unknown }>()
      const total = Number(countRow?.n ?? 0)

      const page = await db
        .prepare(
          `SELECT ${SUMMARY_COLUMNS} FROM certificates c ${where.sql} ` +
            'ORDER BY c.num COLLATE NOCASE, c.id LIMIT ? OFFSET ?',
        )
        .bind(...where.params, filters.limit, filters.offset)
        .all<Record<string, unknown>>()
      const certificates = (page.results ?? []).map((row) =>
        toSummary(rowFromSql(row, false)),
      )
      const facets = await facetCounts(db, where)
      return { total, limit: filters.limit, offset: filters.offset, certificates, facets }
    },

    async get(idOrNum: string): Promise<CertificateDetail | null> {
      const query = idOrNum.trim()
      if (!query) return null
      const numeric = /^\d+$/.test(query)
      const statement = numeric
        ? db
            .prepare(`SELECT ${DETAIL_COLUMNS} FROM certificates c WHERE c.id = ? LIMIT 1`)
            .bind(Number(query))
        : db
            .prepare(
              `SELECT ${DETAIL_COLUMNS} FROM certificates c WHERE c.num_lower = ? ` +
                'ORDER BY c.id LIMIT 1',
            )
            .bind(query.toLowerCase())
      const row = await statement.first<Record<string, unknown>>()
      if (!row) return null

      const cert = rowFromSql(row, true)
      const digitalizedRow = await db
        .prepare(
          'SELECT cert_id, rec, year, slug, num, applicant, issuing_year, status, issuer, ' +
            'extraction_method, source_pdf, body FROM digitalized WHERE cert_id = ? LIMIT 1',
        )
        .bind(cert.id)
        .first<Record<string, unknown>>()
      cert.digitalized = digitalizedRow ? digitalizedFromSql(digitalizedRow) : null
      cert.hasDigitalized = cert.hasDigitalized || cert.digitalized !== null
      return toDetail(cert)
    },

    async health(): Promise<HealthResult> {
      const row = await db
        .prepare('SELECT COUNT(*) AS n FROM certificates')
        .first<{ n?: unknown }>()
      return { ok: true, certificates: Number(row?.n ?? 0) }
    },
  }
}
