// R2 PDF streaming route (`/pdfs/*`) and rights/license metadata for the
// OIML-CS certificates Worker.
//
// Pure TypeScript with zero Node-only or external `@cloudflare/workers-types`
// dependencies so the same module runs inside Cloudflare Workers and `node --test`.

import { API_SCHEMA } from './core.ts'

export interface R2HttpMetadata {
  contentType?: string
  contentLanguage?: string
  contentDisposition?: string
  contentEncoding?: string
  cacheControl?: string
  cacheExpiry?: Date
}

export interface R2Range {
  offset?: number
  length?: number
  suffix?: number
}

export interface R2GetOptions {
  onlyIf?: unknown
  range?: R2Range | Headers
}

export interface R2Object {
  key: string
  version?: string
  size: number
  etag: string
  httpEtag: string
  uploaded?: Date
  httpMetadata?: R2HttpMetadata
  customMetadata?: Record<string, string>
  range?: R2Range
}

export interface R2ObjectBody extends R2Object {
  body: ReadableStream<Uint8Array>
  bodyUsed?: boolean
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
  bytes?(): Promise<Uint8Array>
}

export interface R2Bucket {
  get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null>
  head(key: string): Promise<R2Object | null>
}

export interface PdfRightsMetadata {
  rights: string
  license: string
  owner: string
  distribution: 'public' | 'restricted'
  attribution: string
}

export const DEFAULT_PDF_RIGHTS: PdfRightsMetadata = {
  rights: 'Copyright OIML / respective Issuing Authorities. Public redistribution requires explicit owner authorization.',
  license: 'All Rights Reserved (owner-gated)',
  owner: 'OIML / Issuing Authorities',
  distribution: 'restricted',
  attribution: 'International Organization of Legal Metrology (OIML-CS)',
}

const DEFAULT_PUBLIC_PDF_LICENSE = 'Authorized Public Distribution (OIML-CS)'

export type ParsedRangeResult =
  | { offset: number; length: number; start: number; end: number }
  | { error: 'invalid' | 'unsatisfiable' | 'unsupported' }

export interface PdfHandlerOptions {
  bucket?: R2Bucket
  publicAccess?: boolean
  rights?: Partial<PdfRightsMetadata>
  corsHeaders?: Record<string, string>
}

const DEFAULT_CACHE_CONTROL = 'public, max-age=86400, immutable'

function jsonResponse(
  data: unknown,
  status: number,
  corsHeaders: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data) + '\n', {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
      ...extraHeaders,
    },
  })
}

function stripUndefinedRights(
  partial?: Partial<PdfRightsMetadata>,
): Partial<PdfRightsMetadata> {
  if (!partial) return {}
  const out: Partial<PdfRightsMetadata> = {}
  if (partial.rights !== undefined) out.rights = partial.rights
  if (partial.license !== undefined) out.license = partial.license
  if (partial.owner !== undefined) out.owner = partial.owner
  if (partial.distribution !== undefined) out.distribution = partial.distribution
  if (partial.attribution !== undefined) out.attribution = partial.attribution
  return out
}

function extractCustomRights(
  customMetadata?: Record<string, string>,
): Partial<PdfRightsMetadata> {
  if (!customMetadata) return {}
  const out: Partial<PdfRightsMetadata> = {}
  if (customMetadata.rights) out.rights = customMetadata.rights
  if (customMetadata.license) out.license = customMetadata.license
  if (customMetadata.owner) out.owner = customMetadata.owner
  if (
    customMetadata.distribution === 'public' ||
    customMetadata.distribution === 'restricted'
  ) {
    out.distribution = customMetadata.distribution
  }
  if (customMetadata.attribution) out.attribution = customMetadata.attribution
  return out
}

function resolveRights(
  publicAccess: boolean,
  optionRights?: Partial<PdfRightsMetadata>,
  customMetadata?: Record<string, string>,
): PdfRightsMetadata {
  const baseDistribution: 'public' | 'restricted' = publicAccess ? 'public' : 'restricted'
  const opt = stripUndefinedRights(optionRights)
  const custom = extractCustomRights(customMetadata)
  const merged: PdfRightsMetadata = {
    ...DEFAULT_PDF_RIGHTS,
    license: publicAccess ? DEFAULT_PUBLIC_PDF_LICENSE : DEFAULT_PDF_RIGHTS.license,
    distribution: baseDistribution,
    ...opt,
    ...custom,
  }
  if (!publicAccess) {
    merged.distribution = 'restricted'
    if (opt.license === undefined && custom.license === undefined) {
      merged.license = DEFAULT_PDF_RIGHTS.license
    }
  }
  return merged
}

function rightsHeaders(rights: PdfRightsMetadata): Record<string, string> {
  return {
    'X-OIML-Rights': rights.rights,
    'X-OIML-License': rights.license,
    'X-OIML-Distribution': rights.distribution,
  }
}

function isValidSingleRangeSyntax(spec: string): boolean {
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match) return false
  const [, startStr, endStr] = match
  return Boolean(startStr || endStr)
}

/**
 * Parse an HTTP `Range` header (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
 * Syntactically valid multipart ranges return `{ error: 'unsupported' }` (per RFC 9110 §14.2,
 * servers that do not implement multipart ranges may ignore them and serve 200).
 * Malformed specs return `{ error: 'invalid' }`.
 */
export function parseRangeHeader(header: string, totalSize: number): ParsedRangeResult {
  const trimmed = header.trim()
  const unitMatch = /^bytes=(.+)$/i.exec(trimmed)
  if (!unitMatch) return { error: 'invalid' }

  const spec = unitMatch[1]!.trim()
  if (!spec) return { error: 'invalid' }

  if (spec.includes(',')) {
    const parts = spec.split(',').map((part) => part.trim())
    if (parts.length > 1 && parts.every((part) => isValidSingleRangeSyntax(part))) {
      return { error: 'unsupported' }
    }
    return { error: 'invalid' }
  }

  const rangeMatch = /^(\d*)-(\d*)$/.exec(spec)
  if (!rangeMatch) return { error: 'invalid' }

  const [, startStr, endStr] = rangeMatch
  if (!startStr && !endStr) return { error: 'invalid' }

  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    return { error: 'unsatisfiable' }
  }

  // Suffix range: bytes=-suffix
  if (!startStr && endStr) {
    const suffixBig = BigInt(endStr)
    if (suffixBig <= 0n) return { error: 'unsatisfiable' }
    const totalBig = BigInt(totalSize)
    const length = Number(suffixBig >= totalBig ? totalBig : suffixBig)
    const start = totalSize - length
    const end = totalSize - 1
    return { offset: start, length, start, end }
  }

  // Open-ended range: bytes=start-
  if (startStr && !endStr) {
    const startBig = BigInt(startStr)
    if (startBig >= BigInt(totalSize)) return { error: 'unsatisfiable' }
    const start = Number(startBig)
    const end = totalSize - 1
    return { offset: start, length: totalSize - start, start, end }
  }

  // Closed range: bytes=start-end
  const startBig = BigInt(startStr!)
  const endBig = BigInt(endStr!)
  if (startBig > endBig) return { error: 'invalid' }
  const totalBig = BigInt(totalSize)
  if (startBig >= totalBig) return { error: 'unsatisfiable' }

  const start = Number(startBig)
  const end = Number(endBig >= totalBig - 1n ? totalBig - 1n : endBig)
  return { offset: start, length: end - start + 1, start, end }
}

/**
 * Normalize and validate an incoming `/pdfs/*` path into an R2 object key.
 * Rejects path traversal (`..`), backslashes, null bytes, empty keys, or non-`.pdf` paths.
 */
export function normalizePdfKey(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) return null

  let stripped = rawPath
  if (stripped.startsWith('/pdfs/')) {
    stripped = stripped.slice('/pdfs/'.length)
  } else if (stripped === '/pdfs') {
    return null
  }
  stripped = stripped.replace(/^\/+/, '')
  if (!stripped) return null

  let decoded: string
  try {
    decoded = decodeURIComponent(stripped)
  } catch {
    return null
  }

  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return null

  const segments = decoded.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      return null
    }
  }

  const normalized = segments.join('/')
  if (!normalized.toLowerCase().endsWith('.pdf')) return null
  return normalized
}

function formatEtag(obj: R2Object): string {
  if (obj.httpEtag) return obj.httpEtag
  const raw = obj.etag.replace(/^"|"$/g, '')
  return `"${raw}"`
}

function isStrongEtag(tag: string): boolean {
  return !tag.startsWith('W/') && tag.startsWith('"') && tag.endsWith('"')
}

function matchesIfMatch(header: string | null, etag: string): boolean {
  if (!header) return true
  if (!isStrongEtag(etag)) return false
  for (const part of header.split(',')) {
    const candidate = part.trim()
    if (!candidate) continue
    if (candidate === '*') return true
    if (isStrongEtag(candidate) && candidate === etag) return true
  }
  return false
}

function matchesIfRange(header: string | null, etag: string): boolean {
  if (!header) return true
  const trimmed = header.trim()
  if (!isStrongEtag(trimmed) || !isStrongEtag(etag)) return false
  return trimmed === etag
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false
  const normalizedTarget = etag.replace(/^W\//, '')
  for (const part of header.split(',')) {
    const candidate = part.trim()
    if (!candidate) continue
    if (candidate === '*') return true
    if (candidate === etag || candidate.replace(/^W\//, '') === normalizedTarget) {
      return true
    }
  }
  return false
}

export async function handlePdfRequest(
  request: Request,
  options: PdfHandlerOptions = {},
): Promise<Response> {
  const corsHeaders = options.corsHeaders ?? {}
  const method = request.method.toUpperCase()

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders })
  }

  if (method !== 'GET' && method !== 'HEAD') {
    return jsonResponse(
      { schema: API_SCHEMA, error: 'method_not_allowed' },
      405,
      corsHeaders,
      { Allow: 'GET, HEAD, OPTIONS' },
    )
  }

  if (options.publicAccess !== true) {
    const restrictedRights = resolveRights(false, options.rights)
    return jsonResponse(
      {
        schema: API_SCHEMA,
        error: 'pdf_distribution_restricted',
        rights: restrictedRights,
      },
      403,
      corsHeaders,
      {
        'Cache-Control': 'no-store',
        ...rightsHeaders(restrictedRights),
      },
    )
  }

  if (!options.bucket) {
    return jsonResponse(
      { schema: API_SCHEMA, error: 'r2_unavailable' },
      503,
      corsHeaders,
      { 'Cache-Control': 'no-store' },
    )
  }

  const url = new URL(request.url)
  const key = normalizePdfKey(url.pathname)
  if (!key) {
    return jsonResponse(
      { schema: API_SCHEMA, error: 'invalid_pdf_path' },
      400,
      corsHeaders,
    )
  }

  const headObj = await options.bucket.head(key)
  if (!headObj) {
    return jsonResponse(
      { schema: API_SCHEMA, error: 'not_found', key },
      404,
      corsHeaders,
    )
  }

  const effectiveRights = resolveRights(true, options.rights, headObj.customMetadata)
  if (effectiveRights.distribution === 'restricted') {
    return jsonResponse(
      {
        schema: API_SCHEMA,
        error: 'pdf_distribution_restricted',
        rights: effectiveRights,
      },
      403,
      corsHeaders,
      {
        'Cache-Control': 'no-store',
        ...rightsHeaders(effectiveRights),
      },
    )
  }

  const etag = formatEtag(headObj)
  const cacheControl = headObj.httpMetadata?.cacheControl ?? DEFAULT_CACHE_CONTROL
  const contentType = headObj.httpMetadata?.contentType ?? 'application/pdf'

  if (!matchesIfMatch(request.headers.get('if-match'), etag)) {
    return jsonResponse(
      { schema: API_SCHEMA, error: 'precondition_failed' },
      412,
      corsHeaders,
      { ETag: etag },
    )
  }

  if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': cacheControl,
        ...rightsHeaders(effectiveRights),
        ...corsHeaders,
      },
    })
  }

  const baseHeaders: Record<string, string> = {
    'Content-Type': contentType,
    ETag: etag,
    'Cache-Control': cacheControl,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    ...rightsHeaders(effectiveRights),
    ...corsHeaders,
  }

  const rangeHeader = request.headers.get('range')
  const shouldApplyRange =
    rangeHeader !== null && matchesIfRange(request.headers.get('if-range'), etag)
  if (shouldApplyRange) {
    const parsedRange = parseRangeHeader(rangeHeader, headObj.size)
    if ('error' in parsedRange) {
      if (parsedRange.error === 'unsupported') {
        // RFC 9110 §14.2: ignore unsupported multipart ranges and serve full 200 representation.
      } else if (parsedRange.error === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Range': `bytes */${headObj.size}`,
            ...corsHeaders,
          },
        })
      } else {
        return jsonResponse(
          { schema: API_SCHEMA, error: 'invalid_range' },
          400,
          corsHeaders,
        )
      }
    } else {
      const rangeHeaders: Record<string, string> = {
        ...baseHeaders,
        'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${headObj.size}`,
        'Content-Length': String(parsedRange.length),
      }

      if (method === 'HEAD') {
        return new Response(null, { status: 206, headers: rangeHeaders })
      }

      const rangeObj = await options.bucket.get(key, {
        range: { offset: parsedRange.offset, length: parsedRange.length },
      })
      if (!rangeObj) {
        return jsonResponse(
          { schema: API_SCHEMA, error: 'not_found', key },
          404,
          corsHeaders,
        )
      }

      return new Response(rangeObj.body, { status: 206, headers: rangeHeaders })
    }
  }

  const fullHeaders: Record<string, string> = {
    ...baseHeaders,
    'Content-Length': String(headObj.size),
  }

  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers: fullHeaders })
  }

  const fullObj = await options.bucket.get(key)
  if (!fullObj) {
    return jsonResponse(
      { schema: API_SCHEMA, error: 'not_found', key },
      404,
      corsHeaders,
    )
  }

  return new Response(fullObj.body, { status: 200, headers: fullHeaders })
}

export type MemoryR2EntryInput =
  | Uint8Array
  | string
  | {
      data: Uint8Array | string
      etag?: string
      httpMetadata?: R2HttpMetadata
      customMetadata?: Record<string, string>
    }

function toBytes(value: Uint8Array | string): Uint8Array {
  if (typeof value === 'string') return new TextEncoder().encode(value)
  return value
}

function deterministicEtag(bytes: Uint8Array): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!
    hash = Math.imul(hash, 0x01000193)
  }
  return `${(hash >>> 0).toString(16).padStart(8, '0')}-${bytes.length}`
}

function makeStream(slice: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(slice)
      controller.close()
    },
  })
}

/** Deterministic in-memory R2Bucket implementation for unit and acceptance tests. */
export function createMemoryR2Bucket(
  entries: Record<string, MemoryR2EntryInput>,
): R2Bucket {
  const store = new Map<
    string,
    {
      bytes: Uint8Array
      etag: string
      httpMetadata?: R2HttpMetadata
      customMetadata?: Record<string, string>
    }
  >()

  for (const [key, input] of Object.entries(entries)) {
    if (input instanceof Uint8Array || typeof input === 'string') {
      const bytes = toBytes(input)
      store.set(key, { bytes, etag: deterministicEtag(bytes) })
    } else {
      const bytes = toBytes(input.data)
      store.set(key, {
        bytes,
        etag: input.etag ?? deterministicEtag(bytes),
        httpMetadata: input.httpMetadata,
        customMetadata: input.customMetadata,
      })
    }
  }

  return {
    async head(key: string): Promise<R2Object | null> {
      const item = store.get(key)
      if (!item) return null
      return {
        key,
        size: item.bytes.byteLength,
        etag: item.etag,
        httpEtag: `"${item.etag.replace(/^"|"$/g, '')}"`,
        httpMetadata: item.httpMetadata,
        customMetadata: item.customMetadata,
      }
    },

    async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
      const item = store.get(key)
      if (!item) return null

      let slice = item.bytes
      let resolvedRange: R2Range | undefined

      if (options?.range && !(options.range instanceof Headers)) {
        const { offset, length, suffix } = options.range
        if (suffix !== undefined) {
          const actualLen = Math.min(suffix, item.bytes.byteLength)
          const start = item.bytes.byteLength - actualLen
          slice = item.bytes.subarray(start)
          resolvedRange = { offset: start, length: actualLen }
        } else {
          const start = offset ?? 0
          const end = length !== undefined ? start + length : item.bytes.byteLength
          slice = item.bytes.subarray(start, end)
          resolvedRange = { offset: start, length: slice.byteLength }
        }
      }

      const copy = new Uint8Array(slice.byteLength)
      copy.set(slice)

      return {
        key,
        size: item.bytes.byteLength,
        etag: item.etag,
        httpEtag: `"${item.etag.replace(/^"|"$/g, '')}"`,
        httpMetadata: item.httpMetadata,
        customMetadata: item.customMetadata,
        range: resolvedRange,
        body: makeStream(copy),
        async arrayBuffer() {
          return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)
        },
        async text() {
          return new TextDecoder().decode(copy)
        },
        async bytes() {
          return copy
        },
      }
    },
  }
}
