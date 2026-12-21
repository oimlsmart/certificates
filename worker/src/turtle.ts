import type { CertificateDetail, CertificateSummary } from './core.ts'
import { buildCertificateLinks, resolveLinkOrigins, type LinkOrigins } from './links.ts'

export type ResponseFormat = 'json' | 'jsonld' | 'turtle'

interface MediaCandidate {
  format: ResponseFormat
  q: number
  specificity: number
  order: number
}

/**
 * Negotiate response representation from an HTTP Accept header (RFC 9110).
 * Supports text/turtle, application/ld+json, application/json, and wildcards.
 */
export function negotiateFormat(accept: string | null | undefined): ResponseFormat {
  if (!accept || !accept.trim()) return 'json'

  const candidates: MediaCandidate[] = []
  const parts = accept.split(',')

  for (let order = 0; order < parts.length; order++) {
    const raw = parts[order]!.trim()
    if (!raw) continue

    const segments = raw.split(';').map((s) => s.trim())
    const mediaRange = segments[0]!.toLowerCase()

    let q = 1
    let validQ = true
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]!
      if (param.toLowerCase().startsWith('q=')) {
        const parsed = Number(param.slice(2))
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          validQ = false
          break
        }
        q = parsed
      }
    }
    if (!validQ || q === 0) continue

    if (mediaRange === 'text/turtle') {
      candidates.push({ format: 'turtle', q, specificity: 3, order })
    } else if (mediaRange === 'application/ld+json') {
      candidates.push({ format: 'jsonld', q, specificity: 3, order })
    } else if (mediaRange === 'application/json') {
      candidates.push({ format: 'json', q, specificity: 3, order })
    } else if (mediaRange === 'text/*') {
      candidates.push({ format: 'turtle', q, specificity: 2, order })
    } else if (mediaRange === 'application/*') {
      candidates.push({ format: 'json', q, specificity: 2, order })
    } else if (mediaRange === '*/*') {
      candidates.push({ format: 'json', q, specificity: 1, order })
    }
  }

  if (candidates.length === 0) return 'json'

  candidates.sort((a, b) => {
    if (b.q !== a.q) return b.q - a.q
    if (b.specificity !== a.specificity) return b.specificity - a.specificity
    return a.order - b.order
  })

  return candidates[0]!.format
}

export function escapeTurtleString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(/\x08/g, '\\b')
    .replace(/\f/g, '\\f')
    .replace(/[\x00-\x07\x0B\x0E-\x1F\x7F]/g, (ch) =>
      `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
    )
}

export function turtleLiteral(value: string): string {
  return `"${escapeTurtleString(value)}"`
}

export function turtleIri(iri: string): string {
  const safe = iri.replace(/[\x00-\x20\x7F<>"{}|^`\\]/g, (ch) =>
    encodeURIComponent(ch),
  )
  return `<${safe}>`
}

function turtlePrefixes(vocabOrigin: string): string {
  return [
    '@prefix schema: <https://schema.org/> .',
    '@prefix dcterms: <http://purl.org/dc/terms/> .',
    '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .',
    `@prefix oiml: ${turtleIri(`${vocabOrigin}/terms/`)} .`,
    '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .',
  ].join('\n')
}

function certificateTriples(
  cert: CertificateSummary | CertificateDetail,
  origins: Required<LinkOrigins>,
): string {
  const links = buildCertificateLinks(cert, origins)
  const predicates: string[] = [
    `a schema:CreativeWork`,
    `schema:identifier ${turtleLiteral(cert.num)}`,
    `schema:name ${turtleLiteral(cert.name ?? cert.num)}`,
    `schema:genre ${turtleLiteral(`OIML ${cert.recommendation} certificate`)}`,
    `schema:url ${turtleIri(links.self)}`,
  ]

  if (cert.year) {
    predicates.push(`schema:dateCreated ${turtleLiteral(cert.year)}`)
  }
  if (cert.status) {
    predicates.push(`schema:creativeWorkStatus ${turtleLiteral(cert.status)}`)
  }
  if (cert.applicant) {
    predicates.push(
      `schema:creator [ a schema:Organization ; schema:name ${turtleLiteral(cert.applicant)} ]`,
    )
  }
  if (cert.issuer) {
    predicates.push(
      `schema:publisher [ a schema:Organization ; schema:identifier ${turtleLiteral(cert.issuer)} ]`,
    )
  }

  const sameAsIris = [links.registerView, links.cnml.verify].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  )
  if (sameAsIris.length > 0) {
    predicates.push(`schema:sameAs ${sameAsIris.map(turtleIri).join(' , ')}`)
  }

  predicates.push(`oiml:cnmlStatus ${turtleIri(links.cnml.status)}`)
  predicates.push(`dcterms:conformsTo ${turtleIri(links.recommendation.url)}`)

  if (links.vocabulary.length > 0) {
    predicates.push(
      `schema:about ${links.vocabulary.map((v) => turtleIri(v.url)).join(' , ')}`,
    )
  }

  if (links.pdf) {
    predicates.push(`schema:isBasedOn ${turtleIri(links.pdf)}`)
    predicates.push(
      `schema:encoding [ a schema:MediaObject ; schema:encodingFormat "application/pdf" ; schema:contentUrl ${turtleIri(links.pdf)} ]`,
    )
  }

  return `${turtleIri(links.self)}\n  ${predicates.join(' ;\n  ')} .`
}

export function detailTurtle(
  detail: CertificateDetail,
  origin: string,
  origins: LinkOrigins = {},
): string {
  const resolved = resolveLinkOrigins({ ...origins, origin })
  return `${turtlePrefixes(resolved.vocabOrigin)}\n\n${certificateTriples(detail, resolved)}\n`
}

export function listTurtle(
  result: { total: number; offset: number; certificates: CertificateSummary[] },
  origin: string,
  origins: LinkOrigins = {},
): string {
  const resolved = resolveLinkOrigins({ ...origins, origin })
  const listIri = turtleIri(`${resolved.origin}/v1/certificates`)

  const listPredicates: string[] = [
    `a schema:ItemList`,
    `schema:numberOfItems ${result.certificates.length}`,
    `oiml:totalItems ${result.total}`,
  ]

  if (result.certificates.length > 0) {
    const items = result.certificates.map((cert, index) => {
      const position = result.offset + index + 1
      const certIri = turtleIri(`${resolved.origin}/v1/certificates/${cert.id}`)
      return `[ a schema:ListItem ; schema:position ${position} ; schema:item ${certIri} ]`
    })
    listPredicates.push(`schema:itemListElement ${items.join(' ,\n    ')}`)
  }

  const listBlock = `${listIri}\n  ${listPredicates.join(' ;\n  ')} .`
  const certBlocks = result.certificates.map((cert) =>
    certificateTriples(cert, resolved),
  )

  return [turtlePrefixes(resolved.vocabOrigin), listBlock, ...certBlocks].join('\n\n') + '\n'
}
