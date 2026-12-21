import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import worker, { dispatch } from '../src/index.ts'
import {
  DEFAULT_PDF_RIGHTS,
  createMemoryR2Bucket,
  normalizePdfKey,
  parseRangeHeader,
} from '../src/pdfs.ts'
import { memoryStore } from '../src/store.ts'
import {
  buildUploadManifest,
  buildWranglerPutArgs,
  collectPdfEntries,
  main as uploadMain,
  parseUploadArgs,
} from '../scripts/upload-pdfs.mjs'
import { sampleRows } from './fixtures.ts'

const SAMPLE_PDF_BYTES = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n')
const SAMPLE_KEY = 'certificates/R60/2000/doc-1.pdf'

async function readJson(response: Response): Promise<any> {
  return JSON.parse(await response.text())
}

test('normalizePdfKey strips /pdfs/, decodes safely, and rejects traversal/non-pdf', () => {
  assert.equal(normalizePdfKey('/pdfs/certificates/R60/2000/doc-1.pdf'), SAMPLE_KEY)
  assert.equal(normalizePdfKey('/pdfs/R60/2000/doc%201.pdf'), 'R60/2000/doc 1.pdf')
  assert.equal(normalizePdfKey('/pdfs/'), null)
  assert.equal(normalizePdfKey('/pdfs'), null)
  assert.equal(normalizePdfKey('/pdfs/../secret.pdf'), null)
  assert.equal(normalizePdfKey('/pdfs/%2e%2e/secret.pdf'), null)
  assert.equal(normalizePdfKey('/pdfs/a/%2e%2e/b.pdf'), null)
  assert.equal(normalizePdfKey('/pdfs/a%5cb.pdf'), null)
  assert.equal(normalizePdfKey('/pdfs/a%00b.pdf'), null)
  assert.equal(normalizePdfKey('/pdfs/certificates/R60/2000/doc-1.txt'), null)
})

test('parseRangeHeader handles closed, open-ended, suffix, unsatisfiable, and invalid ranges', () => {
  assert.deepEqual(parseRangeHeader('bytes=0-9', 36), {
    offset: 0,
    length: 10,
    start: 0,
    end: 9,
  })
  assert.deepEqual(parseRangeHeader('bytes=10-', 36), {
    offset: 10,
    length: 26,
    start: 10,
    end: 35,
  })
  assert.deepEqual(parseRangeHeader('bytes=-5', 36), {
    offset: 31,
    length: 5,
    start: 31,
    end: 35,
  })
  assert.deepEqual(parseRangeHeader('bytes=-100', 36), {
    offset: 0,
    length: 36,
    start: 0,
    end: 35,
  })
  assert.deepEqual(parseRangeHeader('bytes=9999-', 36), { error: 'unsatisfiable' })
  assert.deepEqual(parseRangeHeader('bytes=36-40', 36), { error: 'unsatisfiable' })
  assert.deepEqual(parseRangeHeader('bytes=bad', 36), { error: 'invalid' })
  assert.deepEqual(parseRangeHeader('bytes=10-5', 36), { error: 'invalid' })
  assert.deepEqual(parseRangeHeader('bytes=0-1,2-3', 36), { error: 'unsupported' })
  assert.deepEqual(parseRangeHeader('bytes=0-999999999999999999999', 36), {
    offset: 0,
    length: 36,
    start: 0,
    end: 35,
  })
  assert.deepEqual(parseRangeHeader('items=0-5', 36), { error: 'invalid' })
})

test('GET /pdfs/* is owner-gated (403) when pdfPublicAccess is false or unset', async () => {
  const bucket = createMemoryR2Bucket({ [SAMPLE_KEY]: SAMPLE_PDF_BYTES })
  const store = memoryStore(sampleRows())

  const unsetRes = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`),
    store,
    { pdfs: bucket },
  )
  assert.equal(unsetRes.status, 403)
  assert.equal(unsetRes.headers.get('x-oiml-distribution'), 'restricted')
  const unsetPayload = await readJson(unsetRes)
  assert.equal(unsetPayload.error, 'pdf_distribution_restricted')
  assert.equal(unsetPayload.rights.distribution, 'restricted')
  assert.equal(unsetPayload.rights.license, DEFAULT_PDF_RIGHTS.license)

  const envRes = await worker.fetch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`),
    { PDFS: bucket, PDF_PUBLIC_ACCESS: 'false' },
  )
  assert.equal(envRes.status, 403)
  assert.equal((await readJson(envRes)).error, 'pdf_distribution_restricted')
})

test('GET /pdfs/* returns 503 when R2 bucket binding is missing', async () => {
  const response = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`),
    memoryStore(sampleRows()),
    { pdfPublicAccess: true },
  )
  assert.equal(response.status, 503)
  assert.equal((await readJson(response)).error, 'r2_unavailable')
})

test('GET /pdfs/* returns 400 on path traversal or non-pdf paths and 405 on POST', async () => {
  const bucket = createMemoryR2Bucket({ [SAMPLE_KEY]: SAMPLE_PDF_BYTES })
  const store = memoryStore(sampleRows())

  for (const badPath of [
    '/pdfs/..%2fsecret.pdf',
    '/pdfs/a/%2e%2e%2fsecret.pdf',
    '/pdfs/certificates/R60/2000/doc-1.txt',
    '/pdfs/',
  ]) {
    const res = await dispatch(new Request(`https://api.test${badPath}`), store, {
      pdfs: bucket,
      pdfPublicAccess: true,
    })
    assert.equal(res.status, 400, `expected 400 for ${badPath}`)
    assert.equal((await readJson(res)).error, 'invalid_pdf_path')
  }

  const postRes = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`, { method: 'POST' }),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(postRes.status, 405)
  assert.equal(postRes.headers.get('allow'), 'GET, HEAD, OPTIONS')
})

test('GET /pdfs/* returns 404 on missing PDF key', async () => {
  const bucket = createMemoryR2Bucket({ [SAMPLE_KEY]: SAMPLE_PDF_BYTES })
  const response = await dispatch(
    new Request('https://api.test/pdfs/certificates/R60/2000/missing.pdf'),
    memoryStore(sampleRows()),
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(response.status, 404)
  const payload = await readJson(response)
  assert.equal(payload.error, 'not_found')
  assert.equal(payload.key, 'certificates/R60/2000/missing.pdf')
})

test('GET and HEAD /pdfs/* stream full PDF with metadata and support If-None-Match 304', async () => {
  const bucket = createMemoryR2Bucket({ [SAMPLE_KEY]: SAMPLE_PDF_BYTES })
  const store = memoryStore(sampleRows())

  const getRes = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`),
    store,
    {
      pdfs: bucket,
      pdfPublicAccess: true,
      pdfRights: { rights: 'Custom OIML Grant', license: 'CC-BY-4.0' },
    },
  )
  assert.equal(getRes.status, 200)
  assert.equal(getRes.headers.get('content-type'), 'application/pdf')
  assert.equal(getRes.headers.get('cache-control'), 'public, max-age=86400, immutable')
  assert.equal(getRes.headers.get('accept-ranges'), 'bytes')
  assert.equal(getRes.headers.get('content-length'), String(SAMPLE_PDF_BYTES.byteLength))
  assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(getRes.headers.get('x-oiml-rights'), 'Custom OIML Grant')
  assert.equal(getRes.headers.get('x-oiml-license'), 'CC-BY-4.0')
  assert.equal(getRes.headers.get('x-oiml-distribution'), 'public')
  const etag = getRes.headers.get('etag')
  assert.ok(etag && etag.startsWith('"'))
  const bytes = new Uint8Array(await getRes.arrayBuffer())
  assert.deepEqual(bytes, SAMPLE_PDF_BYTES)

  const headRes = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`, { method: 'HEAD' }),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('content-length'), String(SAMPLE_PDF_BYTES.byteLength))
  assert.equal(headRes.headers.get('etag'), etag)
  assert.equal(await headRes.text(), '')

  const notModified = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`, {
      headers: { 'If-None-Match': etag! },
    }),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(notModified.status, 304)
  assert.equal(notModified.headers.get('etag'), etag)
  assert.equal(await notModified.text(), '')
})

test('GET /pdfs/* handles Range requests (206, 416, and malformed 400)', async () => {
  const bucket = createMemoryR2Bucket({ [SAMPLE_KEY]: SAMPLE_PDF_BYTES })
  const store = memoryStore(sampleRows())
  const total = SAMPLE_PDF_BYTES.byteLength

  const r1 = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`, {
      headers: { Range: 'bytes=0-9' },
    }),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(r1.status, 206)
  assert.equal(r1.headers.get('content-range'), `bytes 0-9/${total}`)
  assert.equal(r1.headers.get('content-length'), '10')
  assert.equal(r1.headers.get('accept-ranges'), 'bytes')
  assert.deepEqual(new Uint8Array(await r1.arrayBuffer()), SAMPLE_PDF_BYTES.subarray(0, 10))

  const r2 = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`, {
      headers: { Range: 'bytes=10-' },
    }),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(r2.status, 206)
  assert.equal(r2.headers.get('content-range'), `bytes 10-${total - 1}/${total}`)
  assert.deepEqual(new Uint8Array(await r2.arrayBuffer()), SAMPLE_PDF_BYTES.subarray(10))

  const r3 = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`, {
      headers: { Range: 'bytes=-5' },
    }),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(r3.status, 206)
  assert.equal(r3.headers.get('content-range'), `bytes ${total - 5}-${total - 1}/${total}`)
  assert.deepEqual(new Uint8Array(await r3.arrayBuffer()), SAMPLE_PDF_BYTES.subarray(total - 5))

  const oob = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`, {
      headers: { Range: 'bytes=9999-' },
    }),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(oob.status, 416)
  assert.equal(oob.headers.get('content-range'), `bytes */${total}`)

  const malformed = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`, {
      headers: { Range: 'bytes=10-5' },
    }),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(malformed.status, 400)
  assert.equal((await readJson(malformed)).error, 'invalid_range')

  // Multipart valid range is ignored and returns 200 full representation (RFC 9110 §14.2)
  const multipart = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`, {
      headers: { Range: 'bytes=0-1, 2-3' },
    }),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(multipart.status, 200)
  assert.equal(multipart.headers.get('content-length'), String(total))

  // If-Range mismatch ignores Range and serves full 200 (RFC 9110 §13.1.5)
  const staleIfRange = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`, {
      headers: { Range: 'bytes=0-9', 'If-Range': '"stale-etag"' },
    }),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(staleIfRange.status, 200)
  assert.equal(staleIfRange.headers.get('content-length'), String(total))

  // If-Match mismatch yields 412 Precondition Failed (RFC 9110 §13.1.1)
  const failedIfMatch = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`, {
      headers: { 'If-Match': '"wrong-etag"' },
    }),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(failedIfMatch.status, 412)
  assert.equal((await readJson(failedIfMatch)).error, 'precondition_failed')

  // Default public license is non-contradictory and CORS exposes PDF/rights headers
  const defaultPublic = await dispatch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`),
    store,
    { pdfs: bucket, pdfPublicAccess: true },
  )
  assert.equal(defaultPublic.status, 200)
  assert.ok(!defaultPublic.headers.get('x-oiml-license')?.includes('owner-gated'))
  assert.ok(defaultPublic.headers.get('access-control-expose-headers')?.includes('Content-Range'))
  assert.ok(defaultPublic.headers.get('access-control-expose-headers')?.includes('X-OIML-Rights'))

  // Bare /pdfs path returns 400 (or 403 when gated) without requiring DB
  const barePdf = await worker.fetch(
    new Request('https://api.test/pdfs'),
    { PDFS: bucket, PDF_PUBLIC_ACCESS: 'true' },
  )
  assert.equal(barePdf.status, 400)
  assert.equal((await readJson(barePdf)).error, 'invalid_pdf_path')
})

test('per-object customMetadata can restrict an individual PDF even when publicAccess is true', async () => {
  const bucket = createMemoryR2Bucket({
    [SAMPLE_KEY]: {
      data: SAMPLE_PDF_BYTES,
      customMetadata: { distribution: 'restricted', rights: 'Embargoed by IA' },
    },
  })
  const response = await worker.fetch(
    new Request(`https://api.test/pdfs/${SAMPLE_KEY}`),
    { PDFS: bucket, PDF_PUBLIC_ACCESS: 'true' },
  )
  assert.equal(response.status, 403)
  const payload = await readJson(response)
  assert.equal(payload.error, 'pdf_distribution_restricted')
  assert.equal(payload.rights.rights, 'Embargoed by IA')
})

test('upload-pdfs.mjs generates deterministic manifest and supports --dry-run without credentials', () => {
  assert.throws(() => parseUploadArgs(['--upload']), /--bucket/)
  assert.throws(() => parseUploadArgs(['--distribution', 'other']), /invalid --distribution/)
  assert.deepEqual(parseUploadArgs(['--data', '/tmp/d', '--manifest', '/tmp/m.json']), {
    help: false,
    upload: false,
    dryRun: true,
    data: '/tmp/d',
    manifest: '/tmp/m.json',
  })

  const dir = mkdtempSync(join(tmpdir(), 'oiml-pdfs-'))
  try {
    mkdirSync(join(dir, 'certificates', 'R60', '2000'), { recursive: true })
    mkdirSync(join(dir, 'extra'), { recursive: true })
    writeFileSync(join(dir, 'certificates', 'R60', '2000', 'b.pdf'), '%PDF-1.4\nB\n')
    writeFileSync(join(dir, 'certificates', 'R60', '2000', 'a.pdf'), '%PDF-1.4\nA\n')
    writeFileSync(join(dir, 'extra', 'c.pdf'), '%PDF-1.4\nC\n')
    writeFileSync(
      join(dir, 'manifest.jsonl'),
      JSON.stringify({ id: 3, local_path: 'extra/c.pdf' }) + '\n',
    )

    const entries = collectPdfEntries(dir)
    assert.deepEqual(
      entries.map((e) => e.key),
      [
        'certificates/R60/2000/a.pdf',
        'certificates/R60/2000/b.pdf',
        'extra/c.pdf',
      ],
    )
    assert.equal(entries[0]!.contentType, 'application/pdf')
    assert.equal(entries[0]!.distribution, 'restricted')
    assert.equal(entries[0]!.sha256.length, 64)

    const manifestPath = join(dir, 'out', 'pdfs-manifest.json')
    const exitCode = uploadMain([
      '--data',
      dir,
      '--manifest',
      manifestPath,
      '--dry-run',
    ])
    assert.equal(exitCode, 0)

    const written = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.deepEqual(written, buildUploadManifest(dir))
    assert.equal(written.count, 3)

    const putArgs = buildWranglerPutArgs('certificates-pdfs', entries[0]!)
    assert.ok(putArgs.includes('--remote'))
    assert.ok(!putArgs.includes('--custom-metadata'))
    assert.equal(putArgs[3], 'certificates-pdfs/certificates/R60/2000/a.pdf')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
