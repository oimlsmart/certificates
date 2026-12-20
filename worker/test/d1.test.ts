import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildDataset, emitSql } from '../scripts/ingest.mjs'
import { d1Store, type D1Database, type D1PreparedStatement } from '../src/store.ts'

let DatabaseSyncClass: any = null
try {
  const sqlite = await import('node:sqlite')
  DatabaseSyncClass = (sqlite as any).DatabaseSync ?? null
} catch {
  // Older Node: the SQLite-backed test is skipped below.
}

function sqliteD1(db: any): D1Database {
  function statement(sql: string, params: unknown[]): D1PreparedStatement {
    return {
      bind(...values: unknown[]) {
        return statement(sql, values)
      },
      async all() {
        return { results: db.prepare(sql).all(...params) as Record<string, unknown>[] }
      },
      async first() {
        return (db.prepare(sql).get(...params) ?? null) as Record<string, unknown> | null
      },
    }
  }
  return { prepare(sql: string) { return statement(sql, []) } }
}

function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cert-d1-'))
  const manifest = [
    {
      id: 1,
      num: 'R060/2000-GB1-2005.02 Rev. 1',
      name: 'LP600 (Class D0.5)',
      applicant: 'A&B 50% Instruments',
      fileName: 'a.pdf',
      issuingYear: '2005',
      idStatus: 1,
      status: 'Valid',
      download_status: 'exists',
      local_path: 'certificates/R60/2000/a.pdf',
    },
    {
      id: 2,
      num: 'R60/2017-A-NL1-23.36 Rev. 0',
      name: 'Type 202UA',
      applicant: 'Anyload Weigh & Measure Inc.',
      fileName: 'b.pdf',
      issuingYear: '2023',
      idStatus: 1,
      status: 'Valid',
      download_status: 'exists',
      local_path: 'certificates/R60/2017/b.pdf',
    },
    {
      id: 3,
      num: 'R076/2006-A-DE1-18.6',
      name: 'WZ 2000',
      applicant: '500 Instruments',
      fileName: null,
      issuingYear: '2018',
      idStatus: 1,
      status: 'Suspended',
      download_status: 'no_file',
      local_path: null,
    },
  ]
  writeFileSync(join(dir, 'manifest.jsonl'), manifest.map((r) => JSON.stringify(r)).join('\n') + '\n')

  mkdirSync(join(dir, 'datasets', 'certificates'), { recursive: true })
  const records = [
    {
      cert_id: 1,
      register: {
        num: manifest[0]!.num,
        name: manifest[0]!.name,
        applicant: manifest[0]!.applicant,
        issuing_year: '2005',
        status: 'Valid',
        id_status: 1,
        file_name: 'a.pdf',
        register_view: 'https://www.oiml.org/en/oiml-cs/certificat_view?certificate=R060/2000-GB1-2005.02 Rev. 1',
      },
      document: {
        manufacturers: [{ name: 'Intercomp' }],
        certified_type: { type_designations: ['LP600'], description: 'Double-ended beam' },
      },
      provenance: { source_pdf: 'certificates/R60/2000/a.pdf' },
      reconciliation: { overall: 'conflict', axes: [] },
    },
  ]
  writeFileSync(
    join(dir, 'datasets', 'certificates', 'records.jsonl'),
    records.map((r) => JSON.stringify(r)).join('\n') + '\n',
  )

  mkdirSync(join(dir, 'ocr_md', 'R60', '2000'), { recursive: true })
  writeFileSync(
    join(dir, 'ocr_md', 'R60', '2000', 'doc-1.md'),
    [
      '<!-- cert_id: 1 -->',
      '<!-- num: R60/2000-GB1-2005.02 Rev. 1 -->',
      '<!-- applicant: Intercomp -->',
      '<!-- issuing_year: 2005 -->',
      '<!-- status: Valid -->',
      '<!-- issuer: GB1 -->',
      '<!-- extraction_method: glm-5.3-flash -->',
      '<!-- source_pdf: certificates/R60/2000/a.pdf -->',
      '',
      '# Page 1',
      '',
      'Bending beam load cell for industrial weighing.',
      '',
    ].join('\n'),
  )
  mkdirSync(join(dir, 'ocr_md', 'R60', '2017'), { recursive: true })
  writeFileSync(
    join(dir, 'ocr_md', 'R60', '2017', 'doc-2.md'),
    [
      '<!-- cert_id: 2 -->',
      '<!-- num: R60/2017-A-NL1-23.36 Rev. 0 -->',
      '<!-- applicant: Anyload Weigh & Measure Inc. -->',
      '<!-- issuing_year: 2023 -->',
      '<!-- status: Valid -->',
      '<!-- issuer: NL1 -->',
      '<!-- extraction_method: glm-5.3-flash -->',
      '<!-- source_pdf: certificates/R60/2017/b.pdf -->',
      '',
      '# Page 1',
      '',
      'NMi Certin B.V. Type 202UA load cell.',
      '',
    ].join('\n'),
  )
  return dir
}

test(
  'D1 store SQL runs against SQLite (schema + emitSql + filters + FTS)',
  { skip: !DatabaseSyncClass },
  async () => {
    const dir = makeFixture()
    const db = new DatabaseSyncClass(':memory:')
    try {
      const { rows } = buildDataset(dir)
      const schema = readFileSync(fileURLToPath(new URL('../schema.sql', import.meta.url)), 'utf8')
      db.exec(schema)
      db.exec(emitSql(rows))

      const store = d1Store(sqliteD1(db))
      assert.deepEqual(await store.health(), { ok: true, certificates: 3 })

      const all = await store.list({ limit: 50, offset: 0 })
      assert.equal(all.total, 3)
      assert.equal(all.certificates.length, 3)
      assert.deepEqual(all.facets.recommendation, [
        { value: 'R60', count: 2 },
        { value: 'R76', count: 1 },
      ])

      const r60 = await store.list({ recommendation: 'R060', limit: 50, offset: 0 })
      assert.equal(r60.total, 2)
      assert.deepEqual(r60.certificates.map((c) => c.id).sort(), [1, 2])

      const nl1 = await store.list({ issuer: 'nl1', limit: 50, offset: 0 })
      assert.deepEqual(nl1.certificates.map((c) => c.id), [2])

      // LIKE escaping: "50%" must not behave as a wildcard matching "500 ...".
      const percent = await store.list({ applicant: '50%', limit: 50, offset: 0 })
      assert.deepEqual(percent.certificates.map((c) => c.id), [1])

      const suspended = await store.list({ status: 'suspended', limit: 50, offset: 0 })
      assert.deepEqual(suspended.certificates.map((c) => c.id), [3])

      const byYear = await store.list({ year: '2023', limit: 50, offset: 0 })
      assert.deepEqual(byYear.certificates.map((c) => c.id), [2])

      // q via digitalized body (FTS5) and via metadata search_text.
      const body = await store.list({ q: 'industrial weighing', limit: 50, offset: 0 })
      assert.deepEqual(body.certificates.map((c) => c.id), [1])
      const nmi = await store.list({ q: 'nmi certin', limit: 50, offset: 0 })
      assert.deepEqual(nmi.certificates.map((c) => c.id), [2])
      const metadata = await store.list({ q: 'lp600 intercomp', limit: 50, offset: 0 })
      assert.deepEqual(metadata.certificates.map((c) => c.id), [1])
      const none = await store.list({ q: 'lp600 nmi', limit: 50, offset: 0 })
      assert.equal(none.total, 0)

      const page = await store.list({ limit: 1, offset: 1 })
      assert.equal(page.total, 3)
      assert.equal(page.certificates.length, 1)
      assert.equal(page.offset, 1)

      const detail = await store.get('1')
      assert.equal(detail?.id, 1)
      assert.equal(detail?.digitalized?.body.includes('Bending beam'), true)
      assert.equal(detail?.document?.certified_type !== undefined, true)
      assert.equal(detail?.reconciliationDetail?.overall, 'conflict')

      const byNumber = await store.get('R060/2000-GB1-2005.02 Rev. 1')
      assert.equal(byNumber?.id, 1)
      const byLowerNumber = await store.get('r60/2017-a-nl1-23.36 rev. 0')
      assert.equal(byLowerNumber?.id, 2)
      assert.equal(byLowerNumber?.digitalized?.rec, 'R60')

      assert.equal(await store.get('9999'), null)
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
