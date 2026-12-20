import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildDataset,
  cleanText,
  emitJsonl,
  emitSql,
  main,
  parseArgs,
  parseDigitalizedMarkdown,
  sqlLiteral,
} from '../scripts/ingest.mjs'
import { memoryStore } from '../src/store.ts'

function writeLines(path: string, lines: string[]): void {
  writeFileSync(path, lines.join('\n') + '\n')
}

function digitalizedMarkdown(certId: number, num: string, issuer: string, body: string, extra = ''): string {
  return [
    `<!-- cert_id: ${certId} -->`,
    `<!-- num: ${num} -->`,
    '<!-- applicant: Intercomp -->',
    '<!-- issuing_year: 2005 -->',
    '<!-- status: Valid -->',
    `<!-- issuer: ${issuer} -->`,
    '<!-- extraction_method: glm-5.3-flash -->',
    `<!-- source_pdf: certificates/R60/2000/doc-${certId}.pdf -->`,
    extra,
    '',
    '# Page 1',
    '',
    body,
    '',
  ].filter((line) => line !== null).join('\n')
}

function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cert-ingest-'))
  writeLines(join(dir, 'manifest.jsonl'), [
    JSON.stringify({
      id: 101,
      num: 'R060/2000-GB1-2005.02 Rev. 1',
      name: "O'Reilly Model 50%",
      applicant: 'A&B Instruments',
      fileName: 'a.pdf',
      issuingYear: '2005',
      idStatus: 1,
      status: 'Valid',
      download_status: 'exists',
      local_path: 'certificates/R60/2000/a.pdf',
    }),
    JSON.stringify({
      id: 102,
      num: 'R21/2007-B-GB-19.03',
      name: 'Gas Meter X',
      applicant: 'Elster',
      fileName: null,
      issuingYear: '2019',
      idStatus: 1,
      status: 'Valid',
      download_status: 'no_file',
      local_path: null,
    }),
    JSON.stringify({
      id: 103,
      num: null,
      name: 'No number',
      applicant: null,
      fileName: null,
      issuingYear: '2020',
      idStatus: 1,
      status: 'Valid',
      download_status: 'no_file',
      local_path: null,
    }),
    JSON.stringify({
      id: 104,
      num: 'R076/2006--2015.01 Rev. 1',
      name: 'No issuer in num',
      applicant: 'Some Maker',
      fileName: null,
      issuingYear: '2015',
      idStatus: 1,
      status: 'Valid',
      download_status: 'no_file',
      local_path: null,
    }),
  ])

  mkdirSync(join(dir, 'datasets', 'certificates'), { recursive: true })
  writeLines(join(dir, 'datasets', 'certificates', 'records.jsonl'), [
    JSON.stringify({
      cert_id: 101,
      register: {
        num: 'R060/2000-GB1-2005.02 Rev. 1',
        name: "O'Reilly Model 50%",
        applicant: 'A&B Instruments',
        issuing_year: '2005',
        status: 'Valid',
        id_status: 1,
        file_name: 'a.pdf',
        register_view:
          'https://www.oiml.org/en/oiml-cs/certificat_view?certificate=R060/2000-GB1-2005.02 Rev. 1',
      },
      document: {
        issuing_authority: { name: 'National Weights and Measures Laboratory' },
        manufacturers: [{ name: 'Intercomp' }],
        certified_type: { type_designations: ['LP600'], description: 'Double-ended beam' },
      },
      provenance: { source_pdf: 'certificates/R60/2000/a.pdf' },
      reconciliation: { overall: 'conflict', axes: [] },
    }),
    JSON.stringify({
      cert_id: 999,
      register: {
        num: 'R60/2017-A-NL1-23.36',
        name: 'Type 202UA',
        applicant: 'Anyload',
        issuing_year: '2023',
        status: 'Valid',
        id_status: 1,
        file_name: 'b.pdf',
        register_view:
          'https://www.oiml.org/en/oiml-cs/certificat_view?certificate=R60/2017-A-NL1-23.36',
      },
      document: null,
      provenance: { register_only: true },
    }),
  ])

  mkdirSync(join(dir, 'ocr_md', 'R60', '2000'), { recursive: true })
  writeFileSync(
    join(dir, 'ocr_md', 'R60', '2000', 'r060-2000-gb1-2005-02-rev1.md'),
    digitalizedMarkdown(101, 'R60/2000-GB1-2005.02 Rev. 1', 'GB1', 'Bending beam load cell.'),
  )
  mkdirSync(join(dir, 'ocr_md', 'R60', '2006-pymupdf-backup'), { recursive: true })
  writeFileSync(
    join(dir, 'ocr_md', 'R60', '2006-pymupdf-backup', 'r060-2000-gb1-2005-02-rev1.md'),
    digitalizedMarkdown(101, 'R60/2000-GB1-2005.02 Rev. 1', 'GB1', 'BACKUP BODY'),
  )
  mkdirSync(join(dir, 'ocr_md', 'R76', '2006'), { recursive: true })
  writeFileSync(
    join(dir, 'ocr_md', 'R76', '2006', 'r076-2006-doc-104.md'),
    digitalizedMarkdown(104, 'R076/2006-2015.01 Rev. 1', 'DE1', 'Fallback issuer doc.'),
  )
  return dir
}

test('parseDigitalizedMarkdown parses frontmatter and body (incl CRLF)', () => {
  const { fm, body } = parseDigitalizedMarkdown(
    '<!-- cert_id: 5 -->\r\n<!-- num: R60/1999-X -->\r\n\r\n# Page 1\r\n\r\nBody text\r\n',
  )
  assert.deepEqual(fm, { cert_id: '5', num: 'R60/1999-X' })
  assert.equal(body, '# Page 1\r\n\r\nBody text')
})

test('parseArgs handles flags and rejects conflicts', () => {
  assert.deepEqual(parseArgs([]), { help: false, sqlOnly: false, jsonOnly: false })
  assert.deepEqual(parseArgs(['--data', 'd', '--out=o', '--sql-only']), {
    help: false,
    sqlOnly: true,
    jsonOnly: false,
    data: 'd',
    out: 'o',
  })
  assert.throws(() => parseArgs(['--sql-only', '--json-only']), /mutually exclusive/)
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/)
  assert.throws(() => parseArgs(['--data']), /missing value/)
})

test('buildDataset merges manifest, records, and digitalized text', () => {
  const dir = makeFixture()
  try {
    const { rows, stats } = buildDataset(dir)
    assert.deepEqual(
      rows.map((row: any) => row.id),
      [101, 102, 104, 999],
    )

    const row101 = rows.find((row: any) => row.id === 101)!
    assert.equal(row101.recommendation, 'R60')
    assert.equal(row101.issuer, 'GB1')
    assert.equal(row101.hasDigitalized, true)
    assert.equal(row101.hasStructured, true)
    assert.equal(row101.reconciliationOverall, 'conflict')
    assert.equal(row101.digitalized.year, '2000')
    assert.ok(row101.digitalized.body.includes('Bending beam'))
    assert.ok(!row101.digitalized.body.includes('BACKUP'))
    assert.equal(row101.digitalized.sourcePdf, 'certificates/R60/2000/doc-101.pdf')
    for (const needle of [
      "o'reilly model 50%",
      'a&b instruments',
      'intercomp',
      'lp600',
      'double-ended beam',
      'national weights and measures laboratory',
    ]) {
      assert.ok(row101.searchText.includes(needle), `missing ${needle} in searchText`)
    }

    const row102 = rows.find((row: any) => row.id === 102)!
    assert.equal(row102.recommendation, 'R21')
    assert.equal(row102.issuer, 'GB')
    assert.equal(row102.hasDigitalized, false)
    assert.equal(row102.digitalized, null)
    assert.equal(
      row102.registerView,
      'https://www.oiml.org/en/oiml-cs/certificat_view?certificate=R21/2007-B-GB-19.03',
    )

    // Issuer falls back to the digitalized frontmatter when the number has none.
    const row104 = rows.find((row: any) => row.id === 104)!
    assert.equal(row104.recommendation, 'R76')
    assert.equal(row104.issuer, 'DE1')
    assert.equal(row104.digitalized.issuer, 'DE1')

    // Record-only row (not in manifest) is still ingested.
    const row999 = rows.find((row: any) => row.id === 999)!
    assert.equal(row999.num, 'R60/2017-A-NL1-23.36')
    assert.equal(row999.recommendation, 'R60')
    assert.equal(row999.issuer, 'NL1')
    assert.equal(row999.downloadStatus, null)
    assert.equal(row999.hasStructured, false)
    assert.equal(row999.hasDigitalized, false)
    assert.equal(
      row999.registerView,
      'https://www.oiml.org/en/oiml-cs/certificat_view?certificate=R60/2017-A-NL1-23.36',
    )

    assert.equal(stats.certificates, 4)
    assert.equal(stats.structured, 1)
    assert.equal(stats.digitalized, 2)
    assert.equal(stats.reconciled, 1)
    assert.equal(stats.recommendations, 3)
    assert.equal(stats.issuers, 4)
    assert.equal(stats.digitalizedFilesScanned, 3)
    assert.equal(stats.duplicateDigitalizedSkipped, 1)
    assert.equal(stats.skippedNoNum, 1)
    assert.deepEqual(stats.warnings, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildDataset tolerates a manifest-only corpus without records or ocr_md', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cert-ingest-min-'))
  try {
    writeLines(join(dir, 'manifest.jsonl'), [
      JSON.stringify({
        id: 1,
        num: 'R60/2017-A-NL1-23.36',
        name: 'Meter',
        applicant: 'Maker',
        fileName: null,
        issuingYear: '2023',
        idStatus: 1,
        status: 'Valid',
        download_status: 'no_file',
        local_path: null,
      }),
    ])
    const { rows, stats } = buildDataset(dir)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].digitalized, null)
    assert.equal(rows[0].document, null)
    assert.equal(stats.warnings.length, 2)
    assert.throws(() => buildDataset(join(dir, 'does-not-exist')), /manifest\.jsonl not found/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlLiteral and cleanText escape strings safely', () => {
  assert.equal(sqlLiteral(null), 'NULL')
  assert.equal(sqlLiteral(undefined), 'NULL')
  assert.equal(sqlLiteral(42), '42')
  assert.equal(sqlLiteral(Number.NaN), 'NULL')
  assert.equal(sqlLiteral(true), '1')
  assert.equal(sqlLiteral(false), '0')
  assert.equal(sqlLiteral("O'Reilly"), "'O''Reilly'")
  assert.equal(sqlLiteral("a'); DROP TABLE x; --"), "'a''); DROP TABLE x; --'")
  assert.equal(sqlLiteral('line1\nline2'), "'line1\nline2'")
  const withNul = `a${String.fromCharCode(0)}b`
  assert.equal(cleanText(withNul), 'ab')
  assert.equal(sqlLiteral(withNul), "'ab'")
})

test('emitSql emits transactional inserts for certificates, digitalized and FTS', () => {
  const dir = makeFixture()
  try {
    const { rows } = buildDataset(dir)
    const sql = emitSql(rows)
    assert.ok(sql.startsWith('-- Generated by worker/scripts/ingest.mjs'))
    assert.ok(sql.includes('BEGIN TRANSACTION;'))
    assert.ok(sql.includes('DELETE FROM digitalized;'))
    assert.ok(sql.includes('DELETE FROM certificates;'))
    assert.ok(sql.includes('DELETE FROM certificates_fts;'))
    assert.equal(sql.split('INSERT INTO certificates (').length - 1, 4)
    assert.equal(sql.split('INSERT INTO digitalized (').length - 1, 2)
    assert.equal(sql.split('INSERT INTO certificates_fts (').length - 1, 4)
    assert.ok(sql.includes("'O''Reilly Model 50%'"))
    assert.ok(sql.includes('LP600'))
    assert.ok(sql.includes('Bending beam load cell.'))
    assert.ok(sql.includes('R060/2000-GB1-2005.02 Rev. 1'))
    assert.ok(sql.endsWith('COMMIT;\n'))
    assert.ok(!sql.includes(String.fromCharCode(0)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('emitJsonl round-trips into the in-memory store', async () => {
  const dir = makeFixture()
  try {
    const { rows } = buildDataset(dir)
    const jsonl = emitJsonl(rows)
    assert.equal(jsonl.trimEnd().split('\n').length, 4)
    const parsed = jsonl.trimEnd().split('\n').map((line: string) => JSON.parse(line))
    const store = memoryStore(parsed)
    const list = await store.list({ limit: 50, offset: 0 })
    assert.equal(list.total, 4)
    assert.equal(list.facets.recommendation[0].value, 'R60')
    const search = await store.list({ q: 'bending beam', limit: 50, offset: 0 })
    assert.deepEqual(search.certificates.map((cert: any) => cert.id), [101])
    const detail = await store.get('101')
    assert.equal(detail?.digitalized?.certId, 101)
    assert.equal(emitJsonl([]), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('main writes SQL and JSONL without credentials', () => {
  const dataDir = makeFixture()
  const outDir = mkdtempSync(join(tmpdir(), 'cert-ingest-out-'))
  const originalLog = console.log
  console.log = () => {}
  try {
    const report = main(['--data', dataDir, '--out', outDir])
    assert.ok(report)
    assert.equal(report.certificates, 4)
    assert.ok(report.outputs.sql.endsWith('certificates.sql'))
    assert.ok(report.outputs.jsonl.endsWith('certificates.jsonl'))
    const sql = readFileSync(report.outputs.sql, 'utf8')
    assert.ok(sql.includes('INSERT INTO certificates ('))
    const jsonl = readFileSync(report.outputs.jsonl, 'utf8')
    assert.equal(jsonl.trimEnd().split('\n').length, 4)
  } finally {
    console.log = originalLog
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('schema.sql defines the certificates, digitalized and FTS tables', () => {
  const schema = readFileSync(fileURLToPath(new URL('../schema.sql', import.meta.url)), 'utf8')
  assert.ok(schema.includes('CREATE TABLE IF NOT EXISTS certificates ('))
  assert.ok(schema.includes('CREATE TABLE IF NOT EXISTS digitalized ('))
  assert.ok(schema.includes('CREATE VIRTUAL TABLE IF NOT EXISTS certificates_fts USING fts5('))
  assert.ok(schema.includes('search_text TEXT NOT NULL'))
  assert.ok(schema.includes('idx_certificates_num_lower'))
  // Duplicate certificate numbers exist; the lookup index must not be unique.
  assert.ok(!/CREATE UNIQUE INDEX[^\n]*num_lower/.test(schema))
  assert.ok(schema.includes('tokenize = \'unicode61 remove_diacritics 2\''))
})

test('wrangler.toml uses placeholders for the D1 binding', () => {
  const toml = readFileSync(fileURLToPath(new URL('../wrangler.toml', import.meta.url)), 'utf8')
  assert.ok(toml.includes('main = "src/index.ts"'))
  assert.ok(toml.includes('binding = "DB"'))
  assert.ok(toml.includes('database_id = "REPLACE_WITH_D1_DATABASE_ID"'))
  assert.ok(!/database_id = "[0-9a-f-]{20,}"/.test(toml))
})
