#!/usr/bin/env node
// Post-deploy / local verification CLI for the Certificates Worker (Issue #9).
//
// Exercises all HTTP, content-negotiation, MCP, and PDF checks against a live
// Worker origin (or local `wrangler dev`). Zero external dependencies.
//
// Usage:
//   node worker/scripts/verify-service.mjs [--origin URL] [--pdf-key KEY] [--json]
// Env:
//   CERTIFICATES_ORIGIN  default https://certificates.oimlsmart.org

import { pathToFileURL } from 'node:url'

const DEFAULT_ORIGIN = 'https://certificates.oimlsmart.org'

const USAGE = `Usage: node worker/scripts/verify-service.mjs [options]

Options:
  --origin URL     Worker base URL (env CERTIFICATES_ORIGIN, default ${DEFAULT_ORIGIN})
  --pdf-key KEY    Sample R2 PDF key to probe under /pdfs/<key> (default: derived from cert localPath)
  --json           Emit machine-readable JSON instead of a table
  -h, --help       Show this help
`

export function parseArgs(argv) {
  const args = { help: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--json') args.json = true
    else if (arg === '--origin' || arg === '--pdf-key') {
      const value = argv[++i]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      if (arg === '--origin') args.origin = value
      else args.pdfKey = value
    } else if (arg.startsWith('--origin=')) args.origin = arg.slice('--origin='.length)
    else if (arg.startsWith('--pdf-key=')) args.pdfKey = arg.slice('--pdf-key='.length)
    else throw new Error(`unknown argument: ${arg}`)
  }
  return args
}

async function safeFetch(fetchImpl, url, init) {
  try {
    const response = await fetchImpl(url, init)
    return { response, error: null }
  } catch (err) {
    return { response: null, error: err instanceof Error ? err.message : String(err) }
  }
}

async function readJson(response) {
  const text = await response.text()
  try {
    return { data: JSON.parse(text), error: null }
  } catch {
    return { data: null, error: `invalid JSON (${text.slice(0, 80)})` }
  }
}

function headerIncludes(response, name, needle) {
  const val = response.headers.get(name) || ''
  return val.toLowerCase().includes(needle.toLowerCase())
}

function normalizePdfKey(rawKey) {
  return String(rawKey).replace(/^\/+/, '').replace(/^pdfs\//, '')
}

export async function verifyService({
  origin = DEFAULT_ORIGIN,
  fetchImpl = globalThis.fetch,
  pdfKey,
} = {}) {
  const base = String(origin).replace(/\/+$/, '')
  const checks = []

  // 1. GET /healthz
  {
    const { response, error } = await safeFetch(fetchImpl, `${base}/healthz`)
    if (error) {
      checks.push({ name: 'healthz', ok: false, status: null, detail: error })
    } else {
      const { data, error: jsonErr } = await readJson(response)
      const ok =
        response.status === 200 &&
        !jsonErr &&
        data?.status === 'ok' &&
        typeof data?.certificates === 'number' &&
        data.certificates > 0
      const detail = ok
        ? `certificates=${data.certificates}`
        : jsonErr || `status=${response.status}, body=${JSON.stringify(data)}`
      checks.push({ name: 'healthz', ok, status: response.status, detail })
    }
  }

  // 1b. GET / (custom domain serves the certificates site, not API JSON)
  {
    const { response, error } = await safeFetch(fetchImpl, `${base}/`)
    if (error) {
      checks.push({ name: 'site_root', ok: false, status: null, detail: error })
    } else {
      const text = await response.text()
      const ctOk = headerIncludes(response, 'content-type', 'text/html')
      const htmlOk = /<html/i.test(text)
      checks.push({
        name: 'site_root',
        ok: response.status === 200 && ctOk && htmlOk,
        status: response.status,
        detail: response.status === 200 && ctOk && htmlOk ? 'HTML site root' : `status=${response.status}, ct=${response.headers.get('content-type')}`,
      })
    }
  }

  // 2. GET /v1/certificates?limit=3
  let sampleId = null
  {
    const { response, error } = await safeFetch(fetchImpl, `${base}/v1/certificates?limit=3`)
    if (error) {
      checks.push({ name: 'list_json', ok: false, status: null, detail: error })
    } else {
      const { data, error: jsonErr } = await readJson(response)
      const hasFacets = Boolean(data?.facets && typeof data.facets === 'object')
      const hasCerts = Array.isArray(data?.certificates) && data.certificates.length > 0
      const ok = response.status === 200 && !jsonErr && hasFacets && hasCerts
      if (hasCerts) sampleId = data.certificates[0]?.id ?? null
      const detail = ok
        ? `total=${data.total ?? data.certificates.length}, sampleId=${sampleId}`
        : jsonErr || `status=${response.status}, missing facets or certificates`
      checks.push({ name: 'list_json', ok, status: response.status, detail })
    }
  }

  // 3. GET /v1/certificates?limit=1 (Accept: application/ld+json)
  {
    const { response, error } = await safeFetch(fetchImpl, `${base}/v1/certificates?limit=1`, {
      headers: { Accept: 'application/ld+json' },
    })
    if (error) {
      checks.push({ name: 'list_jsonld', ok: false, status: null, detail: error })
    } else {
      const ctOk = headerIncludes(response, 'content-type', 'application/ld+json')
      const { data, error: jsonErr } = await readJson(response)
      const typeOk = data?.['@type'] === 'ItemList'
      const ok = response.status === 200 && ctOk && !jsonErr && typeOk
      const detail = ok
        ? '@type=ItemList'
        : jsonErr || `status=${response.status}, ct=${response.headers.get('content-type')}, @type=${data?.['@type']}`
      checks.push({ name: 'list_jsonld', ok, status: response.status, detail })
    }
  }

  // 4. GET /v1/certificates?limit=1 (Accept: text/turtle)
  {
    const { response, error } = await safeFetch(fetchImpl, `${base}/v1/certificates?limit=1`, {
      headers: { Accept: 'text/turtle' },
    })
    if (error) {
      checks.push({ name: 'list_turtle', ok: false, status: null, detail: error })
    } else {
      const ctOk = headerIncludes(response, 'content-type', 'text/turtle')
      const text = await response.text()
      const prefixOk = text.includes('@prefix')
      const ok = response.status === 200 && ctOk && prefixOk
      const detail = ok
        ? '@prefix present'
        : `status=${response.status}, ct=${response.headers.get('content-type')}, hasPrefix=${prefixOk}`
      checks.push({ name: 'list_turtle', ok, status: response.status, detail })
    }
  }

  // 5. GET /v1/certificates/:id (JSON + JSON-LD + Turtle + cross-links)
  let detailCert = null
  let detailLinks = null
  if (sampleId == null) {
    for (const name of ['detail_json', 'detail_jsonld', 'detail_turtle', 'cnml_status_link', 'cross_links']) {
      checks.push({ name, ok: false, status: null, detail: 'skipped: no certificate id from list' })
    }
  } else {
    const encodedId = encodeURIComponent(String(sampleId))
    const detailUrl = `${base}/v1/certificates/${encodedId}`

    // 5a. JSON detail + cross-links
    {
      const { response, error } = await safeFetch(fetchImpl, detailUrl)
      if (error) {
        checks.push({ name: 'detail_json', ok: false, status: null, detail: error })
      } else {
        const { data, error: jsonErr } = await readJson(response)
        const cert = data?.certificate
        if (cert) detailCert = cert
        if (cert?.links) detailLinks = cert.links
        const hasLinks = Boolean(
          cert?.registerView || cert?.links || cert?.sameAs || cert?.recommendationUrl,
        )
        const ok = response.status === 200 && !jsonErr && Boolean(cert && cert.id != null) && hasLinks
        const detail = ok
          ? `id=${cert.id}, links=ok`
          : jsonErr || `status=${response.status}, cert=${Boolean(cert)}, hasLinks=${hasLinks}`
        checks.push({ name: 'detail_json', ok, status: response.status, detail })
      }
    }

    // 5b. JSON-LD detail + cross-links
    {
      const { response, error } = await safeFetch(fetchImpl, detailUrl, {
        headers: { Accept: 'application/ld+json' },
      })
      if (error) {
        checks.push({ name: 'detail_jsonld', ok: false, status: null, detail: error })
      } else {
        const ctOk = headerIncludes(response, 'content-type', 'application/ld+json')
        const { data, error: jsonErr } = await readJson(response)
        const typeOk = data?.['@type'] === 'CreativeWork'
        const hasCrossLinks = Boolean(
          data?.sameAs || data?.isBasedOn || data?.about || data?.mentions || data?.seeAlso,
        )
        const ok = response.status === 200 && ctOk && !jsonErr && typeOk && hasCrossLinks
        const detail = ok
          ? '@type=CreativeWork, cross-links=ok'
          : jsonErr ||
            `status=${response.status}, ct=${response.headers.get('content-type')}, @type=${data?.['@type']}, crossLinks=${hasCrossLinks}`
        checks.push({ name: 'detail_jsonld', ok, status: response.status, detail })
      }
    }

    // 5c. Turtle detail
    {
      const { response, error } = await safeFetch(fetchImpl, detailUrl, {
        headers: { Accept: 'text/turtle' },
      })
      if (error) {
        checks.push({ name: 'detail_turtle', ok: false, status: null, detail: error })
      } else {
        const ctOk = headerIncludes(response, 'content-type', 'text/turtle')
        const text = await response.text()
        const prefixOk = text.includes('@prefix')
        const ok = response.status === 200 && ctOk && prefixOk
        const detail = ok
          ? '@prefix present'
          : `status=${response.status}, ct=${response.headers.get('content-type')}, hasPrefix=${prefixOk}`
        checks.push({ name: 'detail_turtle', ok, status: response.status, detail })
      }
    }

    // 5d. CNML status integration link
    {
      const statusUrl = detailLinks?.cnml?.status
      if (!statusUrl) {
        checks.push({ name: 'cnml_status_link', ok: false, status: null, detail: 'skipped: no CNML status link in detail JSON' })
      } else {
        const { response, error } = await safeFetch(fetchImpl, statusUrl)
        if (error) {
          checks.push({ name: 'cnml_status_link', ok: false, status: null, detail: error })
        } else {
          const { data, error: jsonErr } = await readJson(response)
          const ok = response.status === 200 && !jsonErr && data?.schema === 'cnml-cert-status/1'
          checks.push({
            name: 'cnml_status_link',
            ok,
            status: response.status,
            detail: ok ? `status=${data.status}` : jsonErr || `status=${response.status}, body=${JSON.stringify(data)}`,
          })
        }
      }
    }

    // 5e. Recommendation and vocabulary cross-links resolve
    {
      const urls = []
      if (detailLinks?.recommendation?.url) urls.push(detailLinks.recommendation.url)
      if (Array.isArray(detailLinks?.vocabulary)) {
        for (const item of detailLinks.vocabulary) if (item?.url) urls.push(item.url)
      }
      if (urls.length === 0) {
        checks.push({ name: 'cross_links', ok: false, status: null, detail: 'skipped: no recommendation/vocabulary links' })
      } else {
        const failures = []
        for (const target of urls) {
          const { response, error } = await safeFetch(fetchImpl, target)
          if (error || !response || response.status !== 200) {
            failures.push(`${target}${error ? ' ' + error : ' HTTP ' + response.status}`)
          }
        }
        checks.push({
          name: 'cross_links',
          ok: failures.length === 0,
          status: failures.length ? null : 200,
          detail: failures.length ? failures.slice(0, 3).join('; ') : `${urls.length} links ok`,
        })
      }
    }
  }

  // 6. POST /mcp (initialize, tools/list, tools/call)
  const mcpUrl = `${base}/mcp`
  const mcpCall = (payload) =>
    safeFetch(fetchImpl, mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })

  // 6a. initialize
  {
    const { response, error } = await mcpCall({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    })
    if (error) {
      checks.push({ name: 'mcp_initialize', ok: false, status: null, detail: error })
    } else {
      const { data, error: jsonErr } = await readJson(response)
      const res = data?.result
      const ok =
        response.status === 200 &&
        !jsonErr &&
        res?.serverInfo?.name === 'oiml-certificates' &&
        Boolean(res?.capabilities?.tools)
      const detail = ok
        ? `server=${res.serverInfo.name}`
        : jsonErr || `status=${response.status}, result=${JSON.stringify(res)}`
      checks.push({ name: 'mcp_initialize', ok, status: response.status, detail })
    }
  }

  // 6b. tools/list
  {
    const { response, error } = await mcpCall({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    })
    if (error) {
      checks.push({ name: 'mcp_tools_list', ok: false, status: null, detail: error })
    } else {
      const { data, error: jsonErr } = await readJson(response)
      const tools = Array.isArray(data?.result?.tools) ? data.result.tools.map((t) => t.name) : []
      const hasBoth = tools.includes('search_certificates') && tools.includes('get_certificate')
      const ok = response.status === 200 && !jsonErr && hasBoth
      const detail = ok
        ? `tools=${tools.join(',')}`
        : jsonErr || `status=${response.status}, tools=${tools.join(',')}`
      checks.push({ name: 'mcp_tools_list', ok, status: response.status, detail })
    }
  }

  // 6c. tools/call search_certificates
  {
    const { response, error } = await mcpCall({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'search_certificates', arguments: { limit: 1 } },
    })
    if (error) {
      checks.push({ name: 'mcp_tools_call', ok: false, status: null, detail: error })
    } else {
      const { data, error: jsonErr } = await readJson(response)
      const res = data?.result
      const hasRows = Array.isArray(res?.structuredContent?.certificates)
      const ok = response.status === 200 && !jsonErr && !res?.isError && hasRows
      const detail = ok
        ? `rows=${res.structuredContent.certificates.length}`
        : jsonErr || `status=${response.status}, isError=${res?.isError}`
      checks.push({ name: 'mcp_tools_call', ok, status: response.status, detail })
    }
  }

  // 7. GET /pdfs/<sample>
  const rawPdfKey = pdfKey || detailCert?.localPath
  if (!rawPdfKey) {
    checks.push({
      name: 'pdf',
      ok: false,
      status: null,
      detail: 'no pdfKey provided and certificate has no localPath',
    })
  } else {
    const cleanKey = normalizePdfKey(rawPdfKey)
    const encodedKey = cleanKey
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/')
    const { response, error } = await safeFetch(fetchImpl, `${base}/pdfs/${encodedKey}`)
    if (error) {
      checks.push({ name: 'pdf', ok: false, status: null, detail: error })
    } else if (response.status === 200 || response.status === 206) {
      const ctOk = headerIncludes(response, 'content-type', 'application/pdf')
      const etag = response.headers.get('etag')
      const cacheControl = response.headers.get('cache-control')
      const acceptRanges = response.headers.get('accept-ranges')
      const missing = []
      if (!ctOk) missing.push('content-type:application/pdf')
      if (!etag) missing.push('etag')
      if (!cacheControl) missing.push('cache-control')
      if (!acceptRanges) missing.push('accept-ranges')
      const ok = missing.length === 0
      const detail = ok
        ? `public PDF ok (${cleanKey})`
        : `missing headers: ${missing.join(', ')}`
      checks.push({ name: 'pdf', ok, status: response.status, detail })
    } else if (response.status === 403) {
      const { data, error: jsonErr } = await readJson(response)
      const ok = !jsonErr && data?.error === 'pdf_distribution_restricted'
      const detail = ok
        ? 'owner-gated (pdf_distribution_restricted)'
        : jsonErr || `unexpected 403 body: ${JSON.stringify(data)}`
      checks.push({ name: 'pdf', ok, status: response.status, detail })
    } else {
      checks.push({
        name: 'pdf',
        ok: false,
        status: response.status,
        detail: `unexpected status=${response.status}`,
      })
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    origin: base,
    checks,
  }
}

export function formatReport(result) {
  const lines = [`Verify ${result.origin}: ${result.ok ? 'PASS' : 'FAIL'}`]
  const nameWidth = Math.max(...result.checks.map((c) => c.name.length), 6)
  for (const check of result.checks) {
    const mark = check.ok ? 'PASS' : 'FAIL'
    const status = check.status == null ? 'ERR' : String(check.status)
    lines.push(`  [${mark}] ${check.name.padEnd(nameWidth)}  ${status.padEnd(4)}  ${check.detail}`)
  }
  return lines.join('\n')
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err.message)
    console.error(USAGE)
    process.exit(2)
  }

  if (args.help) {
    console.log(USAGE)
    process.exit(0)
  }

  const origin = args.origin || process.env.CERTIFICATES_ORIGIN || DEFAULT_ORIGIN
  const result = await verifyService({ origin, pdfKey: args.pdfKey })

  if (args.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(formatReport(result))
  }

  process.exit(result.ok ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
