import {
  normalizeRecommendation,
  type CertificateDetail,
  type CertificateSummary,
} from './core.ts'

export const DEFAULT_ORIGIN = 'https://certificates.oimlsmart.org'
export const DEFAULT_CNML_ORIGIN = 'https://oimlsmart.org/cnml'
export const DEFAULT_PUBLICATIONS_ORIGIN = 'https://oimlsmart.org/publications'
export const DEFAULT_VOCAB_ORIGIN = 'https://oimlsmart.org/vocab'

export interface LinkOrigins {
  origin?: string
  cnmlOrigin?: string
  publicationsOrigin?: string
  vocabOrigin?: string
}

export interface CertificateLinks {
  self: string
  pdf: string | null
  registerView: string | null
  cnml: {
    verify: string
    status: string
  }
  recommendation: {
    id: string
    url: string
  }
  vocabulary: Array<{
    term: string
    url: string
  }>
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '')
}

/** Percent-encode IRI-illegal characters (RFC 3987) consistently across JSON, JSON-LD, and Turtle. */
export function encodeIri(iri: string): string {
  return iri.replace(/[\x00-\x20\x7F<>"{}|^`\\]/g, (ch) => encodeURIComponent(ch))
}

export function resolveLinkOrigins(origins: LinkOrigins = {}): Required<LinkOrigins> {
  return {
    origin: trimTrailingSlash(origins.origin ?? DEFAULT_ORIGIN),
    cnmlOrigin: trimTrailingSlash(origins.cnmlOrigin ?? DEFAULT_CNML_ORIGIN),
    publicationsOrigin: trimTrailingSlash(
      origins.publicationsOrigin ?? DEFAULT_PUBLICATIONS_ORIGIN,
    ),
    vocabOrigin: trimTrailingSlash(origins.vocabOrigin ?? DEFAULT_VOCAB_ORIGIN),
  }
}

export function buildCertificateLinks(
  cert: CertificateSummary | CertificateDetail,
  origins: LinkOrigins = {},
): CertificateLinks {
  const resolved = resolveLinkOrigins(origins)
  const self = `${resolved.origin}/v1/certificates/${cert.id}`

  const localPath = 'localPath' in cert ? cert.localPath : null
  const sourcePdf = 'digitalized' in cert ? cert.digitalized?.sourcePdf ?? null : null
  const rawPdfPath = localPath ?? sourcePdf
  const pdf = rawPdfPath
    ? encodeIri(`${resolved.origin}/pdfs/${rawPdfPath.replace(/^\/+/, '')}`)
    : null

  const rawRegisterView = 'registerView' in cert ? (cert.registerView ?? null) : null
  const registerView = rawRegisterView ? encodeIri(rawRegisterView) : null

  const encodedNum = encodeURIComponent(cert.num)
  const cnml = {
    verify: `${resolved.cnmlOrigin}/verify/?certificate=${encodedNum}`,
    status: `${resolved.cnmlOrigin}/api/status/${encodedNum}.json`,
  }

  const recId = normalizeRecommendation(cert.recommendation) ?? cert.recommendation
  const recommendation = {
    id: recId,
    url: `${resolved.publicationsOrigin}/pub/${encodeURIComponent(recId.toLowerCase())}/`,
  }

  const terms = ['oiml-certificate', 'type-evaluation', 'measuring-instrument']
  if (cert.issuer) terms.push('issuing-authority')
  if (cert.status) terms.push('conformity-status')

  const vocabulary = terms.map((term) => ({
    term,
    url: `${resolved.vocabOrigin}/terms/${term}`,
  }))

  return {
    self,
    pdf,
    registerView,
    cnml,
    recommendation,
    vocabulary,
  }
}
