#!/usr/bin/env node
// Ingest certificates-data into Worker artifacts: D1 SQL and worker JSONL.
//
// Reads:
//   <data>/manifest.jsonl                       (required)
//   <data>/datasets/certificates/records.jsonl  (optional: structured documents)
//   <data>/ocr_md/<rec>/<year>/<slug>.md        (optional: digitalized text)
//
// Emits (defaults):
//   worker/dist/certificates.sql    — apply worker/schema.sql first
//   worker/dist/certificates.jsonl  — worker row shape, one JSON object per line
//
// No credentials are needed to run: the script only writes local files. Apply
// the SQL with wrangler d1 execute (see worker/README.md).
//
// Usage:
//   node worker/scripts/ingest.mjs [--data DIR] [--out DIR] [--sql-only|--json-only]
// Env:
//   CERTIFICATES_DATA_DIR   default <repo>/vendor/certificates-data
//   CERTIFICATES_INGEST_OUT default <repo>/worker/dist

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSearchText, deriveIssuer, normalizeRecommendation } from '../src/core.ts'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '../..')
const DEFAULT_DATA_DIR = join(REPO_ROOT, 'vendor/certificates-data')
const DEFAULT_OUT_DIR = join(REPO_ROOT, 'worker/dist')

const USAGE = `Usage: node worker/scripts/ingest.mjs [options]

Options:
  --data DIR       certificates-data directory (env CERTIFICATES_DATA_DIR)
  --out DIR        output directory (env CERTIFICATES_INGEST_OUT)
  --sql-only       emit only certificates.sql
  --json-only      emit only certificates.jsonl
  -h, --help       show this help

Defaults:
  data: ${DEFAULT_DATA_DIR}
  out:  ${DEFAULT_OUT_DIR}
`

export function parseArgs(argv) {
  const args = { help: false, sqlOnly: false, jsonOnly: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--sql-only') args.sqlOnly = true
    else if (arg === '--json-only') args.jsonOnly = true
    else if (arg === '--data' || arg === '--out') {
      const value = argv[++i]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      if (arg === '--data') args.data = value
      else args.out = value
    } else if (arg.startsWith('--data=')) args.data = arg.slice('--data='.length)
    else if (arg.startsWith('--out=')) args.out = arg.slice('--out='.length)
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (args.sqlOnly && args.jsonOnly) {
    throw new Error('--sql-only and --json-only are mutually exclusive')
  }
  return args
}

/** Parse the leading `<!-- key: value -->` comment block of a digitalized doc. */
export function parseDigitalizedMarkdown(raw) {
  const fm = {}
  const lines = raw.split('\n')
  for (let i = 0; i < lines.length && i < 16; i++) {
    const line = lines[i].replace(/\r$/, '')
    const match = /^<!-- ([a-z_]+): (.*?) -->$/.exec(line)
    if (!match) break
    fm[match[1]] = match[2]
  }
  const body = raw.replace(/^(<!-- [a-z_]+: .*? -->\r?\n?)+/, '').trim()
  return { fm, body }
}

function nullableString(value) {
  if (value === undefined || value === null) return null
  return typeof value === 'string' ? value : String(value)
}

function numOrNull(value) {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function readManifest(manifestPath) {
  const text = stripBom(readFileSync(manifestPath, 'utf8'))
  const entries = []
  let skippedNoNum = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const entry = JSON.parse(line)
    // Same rule as src/lib/corpus.ts: a row without a certificate number has
    // nothing to list or route with.
    if (typeof entry.num !== 'string' || entry.num.length === 0) {
      skippedNoNum++
      continue
    }
    entries.push(entry)
  }
  return { entries, skippedNoNum }
}

function readRecords(recordsPath) {
  const byId = new Map()
  const text = stripBom(readFileSync(recordsPath, 'utf8'))
  let lineNo = 0
  for (const line of text.split('\n')) {
    lineNo++
    if (!line.trim()) continue
    let record
    try {
      record = JSON.parse(line)
    } catch (error) {
      throw new Error(`${recordsPath}:${lineNo}: invalid JSON (${error.message})`)
    }
    const id = Number(record.cert_id)
    if (Number.isFinite(id)) byId.set(id, record)
  }
  return byId
}

function shouldPrefer(existingRel, candidateRel) {
  const existingBackup = existingRel.includes('backup')
  const candidateBackup = candidateRel.includes('backup')
  if (existingBackup !== candidateBackup) return !candidateBackup
  return candidateRel < existingRel
}

/**
 * Walk ocr_md. Duplicate cert_ids exist (e.g. the R76 2006-pymupdf-backup
 * tier); prefer the non-backup file, then the lexicographically first path.
 */
function readDigitalized(ocrDir) {
  const docs = new Map()
  const paths = new Map()
  let filesScanned = 0
  let duplicatesSkipped = 0

  for (const recEntry of readdirSync(ocrDir, { withFileTypes: true })) {
    if (!recEntry.isDirectory()) continue
    const recDir = join(ocrDir, recEntry.name)
    for (const yearEntry of readdirSync(recDir, { withFileTypes: true })) {
      if (!yearEntry.isDirectory()) continue
      const yearDir = join(recDir, yearEntry.name)
      for (const fileEntry of readdirSync(yearDir, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith('.md')) continue
        filesScanned++
        const relPath = `${recEntry.name}/${yearEntry.name}/${fileEntry.name}`
        const raw = readFileSync(join(yearDir, fileEntry.name), 'utf8')
        const { fm, body } = parseDigitalizedMarkdown(raw)
        const certId = Number(fm.cert_id)
        if (!Number.isFinite(certId)) continue

        const existingRel = paths.get(certId)
        if (existingRel !== undefined) {
          duplicatesSkipped++
          if (!shouldPrefer(existingRel, relPath)) continue
        }
        paths.set(certId, relPath)
        docs.set(certId, {
          certId,
          rec: recEntry.name,
          year: yearEntry.name,
          slug: fileEntry.name.replace(/\.md$/, ''),
          num: fm.num ?? '',
          applicant: nullableString(fm.applicant),
          issuingYear: nullableString(fm.issuing_year),
          status: nullableString(fm.status),
          issuer: nullableString(fm.issuer),
          extractionMethod: nullableString(fm.extraction_method),
          sourcePdf: nullableString(fm.source_pdf),
          body,
        })
      }
    }
  }
  return { docs, filesScanned, duplicatesSkipped }
}

export function buildRow(manifestEntry, record, digitalizedDoc) {
  const register =
    record && record.register && typeof record.register === 'object' ? record.register : {}
  const id = Number(manifestEntry?.id ?? record?.cert_id)
  const num = String(manifestEntry?.num ?? register.num ?? '')
  const recommendation = normalizeRecommendation(num.split('/')[0]) ?? ''
  const document = record && record.document != null ? record.document : null
  const reconciliation = record && record.reconciliation != null ? record.reconciliation : null
  const provenance = record && record.provenance != null ? record.provenance : null

  let issuer = deriveIssuer(num)
  if (!issuer && digitalizedDoc?.issuer) issuer = digitalizedDoc.issuer

  const registerView =
    typeof register.register_view === 'string' && register.register_view
      ? register.register_view
      : `https://www.oiml.org/en/oiml-cs/certificat_view?certificate=${num}`

  const row = {
    id,
    num,
    recommendation,
    name: nullableString(manifestEntry?.name ?? register.name),
    applicant: nullableString(manifestEntry?.applicant ?? register.applicant),
    year: nullableString(manifestEntry?.issuingYear ?? register.issuing_year),
    status: nullableString(manifestEntry?.status ?? register.status),
    issuer: nullableString(issuer),
    idStatus: numOrNull(manifestEntry?.idStatus ?? register.id_status),
    downloadStatus: nullableString(manifestEntry?.download_status),
    fileName: nullableString(manifestEntry?.fileName ?? register.file_name),
    localPath: nullableString(manifestEntry?.local_path),
    registerView,
    hasDigitalized: digitalizedDoc != null,
    hasStructured: document != null,
    reconciliationOverall:
      reconciliation && typeof reconciliation.overall === 'string' ? reconciliation.overall : null,
    searchText: '',
    document,
    provenance,
    reconciliation,
    digitalized: digitalizedDoc,
  }
  row.searchText = buildSearchText(row)
  return row
}

export function buildDataset(dataDir) {
  const absData = resolve(dataDir)
  const manifestPath = join(absData, 'manifest.jsonl')
  if (!existsSync(manifestPath)) {
    throw new Error(`manifest.jsonl not found in ${absData}`)
  }
  const { entries: manifestEntries, skippedNoNum } = readManifest(manifestPath)

  const warnings = []
  const recordsPath = join(absData, 'datasets', 'certificates', 'records.jsonl')
  const records = existsSync(recordsPath) ? readRecords(recordsPath) : new Map()
  if (!existsSync(recordsPath)) {
    warnings.push(`records.jsonl not found at ${recordsPath}; emitting manifest-only rows`)
  }

  const ocrDir = join(absData, 'ocr_md')
  let digitalized = new Map()
  let digitalizedFilesScanned = 0
  let duplicateDigitalizedSkipped = 0
  if (existsSync(ocrDir)) {
    const scanned = readDigitalized(ocrDir)
    digitalized = scanned.docs
    digitalizedFilesScanned = scanned.filesScanned
    duplicateDigitalizedSkipped = scanned.duplicatesSkipped
  } else {
    warnings.push(`ocr_md not found at ${ocrDir}; emitting rows without digitalized text`)
  }

  const rows = []
  const seenIds = new Set()
  for (const entry of manifestEntries) {
    const id = Number(entry.id)
    seenIds.add(id)
    rows.push(buildRow(entry, records.get(id), digitalized.get(id) ?? null))
  }
  for (const record of records.values()) {
    const id = Number(record.cert_id)
    if (seenIds.has(id)) continue
    rows.push(buildRow(null, record, digitalized.get(id) ?? null))
  }
  rows.sort((a, b) => a.id - b.id)

  const stats = {
    certificates: rows.length,
    structured: rows.filter((row) => row.hasStructured).length,
    digitalized: rows.filter((row) => row.hasDigitalized).length,
    reconciled: rows.filter((row) => row.reconciliationOverall !== null).length,
    recommendations: new Set(rows.map((row) => row.recommendation).filter(Boolean)).size,
    issuers: new Set(rows.map((row) => row.issuer).filter(Boolean)).size,
    digitalizedFilesScanned,
    duplicateDigitalizedSkipped,
    skippedNoNum,
    warnings,
  }
  return { rows, stats }
}

export function cleanText(value) {
  return String(value).split(String.fromCharCode(0)).join('')
}

export function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  if (typeof value === 'boolean') return value ? '1' : '0'
  return `'${cleanText(value).replace(/'/g, "''")}'`
}

function insertStatement(table, columns, values) {
  return `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${values.map(sqlLiteral).join(', ')});`
}

const CERTIFICATE_COLUMNS = [
  'id',
  'num',
  'num_lower',
  'recommendation',
  'name',
  'applicant',
  'year',
  'status',
  'issuer',
  'id_status',
  'download_status',
  'file_name',
  'local_path',
  'register_view',
  'has_digitalized',
  'has_structured',
  'reconciliation_overall',
  'search_text',
  'document_json',
  'provenance_json',
  'reconciliation_json',
]

const DIGITALIZED_COLUMNS = [
  'cert_id',
  'rec',
  'year',
  'slug',
  'num',
  'applicant',
  'issuing_year',
  'status',
  'issuer',
  'extraction_method',
  'source_pdf',
  'body',
  'body_chars',
]

const FTS_COLUMNS = ['rowid', 'num', 'name', 'applicant', 'body']

export function emitSql(rows) {
  const lines = [
    '-- Generated by worker/scripts/ingest.mjs from certificates-data.',
    '-- Apply worker/schema.sql first, then this file with wrangler d1 execute.',
    'BEGIN TRANSACTION;',
    'DELETE FROM digitalized;',
    'DELETE FROM certificates;',
    'DELETE FROM certificates_fts;',
  ]

  for (const row of rows) {
    const documentJson = row.document != null ? JSON.stringify(row.document) : null
    const provenanceJson = row.provenance != null ? JSON.stringify(row.provenance) : null
    const reconciliationJson = row.reconciliation != null ? JSON.stringify(row.reconciliation) : null
    lines.push(
      insertStatement('certificates', CERTIFICATE_COLUMNS, [
        row.id,
        row.num,
        row.num.toLowerCase(),
        row.recommendation,
        row.name,
        row.applicant,
        row.year,
        row.status,
        row.issuer,
        row.idStatus,
        row.downloadStatus,
        row.fileName,
        row.localPath,
        row.registerView,
        row.hasDigitalized ? 1 : 0,
        row.hasStructured ? 1 : 0,
        row.reconciliationOverall,
        row.searchText,
        documentJson,
        provenanceJson,
        reconciliationJson,
      ]),
    )

    const digitalized = row.digitalized
    if (digitalized) {
      const body = cleanText(digitalized.body ?? '')
      lines.push(
        insertStatement('digitalized', DIGITALIZED_COLUMNS, [
          row.id,
          digitalized.rec,
          digitalized.year,
          digitalized.slug,
          digitalized.num,
          digitalized.applicant,
          digitalized.issuingYear,
          digitalized.status,
          digitalized.issuer,
          digitalized.extractionMethod,
          digitalized.sourcePdf,
          body,
          body.length,
        ]),
      )
    }

    lines.push(
      insertStatement('certificates_fts', FTS_COLUMNS, [
        row.id,
        row.num,
        row.name,
        row.applicant,
        digitalized ? cleanText(digitalized.body ?? '') : '',
      ]),
    )
  }

  lines.push('COMMIT;')
  return lines.join('\n') + '\n'
}

export function emitJsonl(rows) {
  if (rows.length === 0) return ''
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv)
  if (args.help) {
    console.log(USAGE)
    return null
  }
  const dataDir = resolve(args.data ?? env.CERTIFICATES_DATA_DIR ?? DEFAULT_DATA_DIR)
  const outDir = resolve(args.out ?? env.CERTIFICATES_INGEST_OUT ?? DEFAULT_OUT_DIR)

  const { rows, stats } = buildDataset(dataDir)
  mkdirSync(outDir, { recursive: true })
  const outputs = {}
  if (!args.jsonOnly) {
    const sqlPath = join(outDir, 'certificates.sql')
    writeFileSync(sqlPath, emitSql(rows))
    outputs.sql = sqlPath
  }
  if (!args.sqlOnly) {
    const jsonlPath = join(outDir, 'certificates.jsonl')
    writeFileSync(jsonlPath, emitJsonl(rows))
    outputs.jsonl = jsonlPath
  }
  const report = { ...stats, dataDir, outDir, outputs }
  console.log(JSON.stringify(report, null, 2))
  return report
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(`ingest failed: ${error.message}`)
    process.exitCode = 1
  }
}
