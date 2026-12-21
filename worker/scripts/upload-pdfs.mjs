#!/usr/bin/env node
// Generate a deterministic R2 PDF upload manifest and optionally upload PDFs
// from certificates-data to a Cloudflare R2 bucket via `wrangler r2 object put`.
//
// Usage:
//   node worker/scripts/upload-pdfs.mjs [--data DIR] [--manifest PATH] [--dry-run]
//   node worker/scripts/upload-pdfs.mjs [--data DIR] [--manifest PATH] --upload --bucket NAME
// Env:
//   CERTIFICATES_DATA_DIR    default <repo>/vendor/certificates-data
//   CERTIFICATES_PDF_MANIFEST default <repo>/worker/dist/pdfs-manifest.json

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_PDF_RIGHTS } from '../src/pdfs.ts'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '../..')
const DEFAULT_DATA_DIR = join(REPO_ROOT, 'vendor/certificates-data')
const DEFAULT_MANIFEST_PATH = join(REPO_ROOT, 'worker/dist/pdfs-manifest.json')

const USAGE = `Usage: node worker/scripts/upload-pdfs.mjs [options]

Options:
  --data DIR         certificates-data directory (env CERTIFICATES_DATA_DIR)
  --manifest PATH    output manifest JSON path (env CERTIFICATES_PDF_MANIFEST)
  --bucket NAME      R2 bucket name (required with --upload)
  --upload           upload objects with wrangler r2 object put
  --dry-run          generate manifest only without uploading (default)
  --rights TEXT      override rights metadata
  --license TEXT     override license metadata
  --distribution VAL override distribution ("public" or "restricted")
  -h, --help         show this help

Defaults:
  data:     ${DEFAULT_DATA_DIR}
  manifest: ${DEFAULT_MANIFEST_PATH}
`

export function parseUploadArgs(argv) {
  const args = {
    help: false,
    upload: false,
    dryRun: true,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--upload') {
      args.upload = true
      args.dryRun = false
    } else if (arg === '--dry-run') {
      args.dryRun = true
      args.upload = false
    } else if (
      arg === '--data' ||
      arg === '--manifest' ||
      arg === '--bucket' ||
      arg === '--rights' ||
      arg === '--license' ||
      arg === '--distribution'
    ) {
      const value = argv[++i]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      if (arg === '--data') args.data = value
      else if (arg === '--manifest') args.manifest = value
      else if (arg === '--bucket') args.bucket = value
      else if (arg === '--rights') args.rights = value
      else if (arg === '--license') args.license = value
      else if (arg === '--distribution') args.distribution = value
    } else if (arg.startsWith('--data=')) {
      args.data = arg.slice('--data='.length)
    } else if (arg.startsWith('--manifest=')) {
      args.manifest = arg.slice('--manifest='.length)
    } else if (arg.startsWith('--bucket=')) {
      args.bucket = arg.slice('--bucket='.length)
    } else if (arg.startsWith('--rights=')) {
      args.rights = arg.slice('--rights='.length)
    } else if (arg.startsWith('--license=')) {
      args.license = arg.slice('--license='.length)
    } else if (arg.startsWith('--distribution=')) {
      args.distribution = arg.slice('--distribution='.length)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }

  if (
    args.distribution !== undefined &&
    args.distribution !== 'public' &&
    args.distribution !== 'restricted'
  ) {
    throw new Error(`invalid --distribution: ${args.distribution}`)
  }

  if (args.upload && !args.bucket) {
    throw new Error('--upload requires --bucket <name>')
  }

  return args
}

function toPosix(p) {
  return p.split('\\').join('/')
}

function walkPdfs(dir, dataDir, found) {
  if (!existsSync(dir)) return
  const entries = readdirSync(dir, { withFileTypes: true })
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkPdfs(fullPath, dataDir, found)
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) {
      const key = toPosix(relative(dataDir, fullPath))
      found.set(key, fullPath)
    }
  }
}

export function collectPdfEntries(dataDir, options = {}) {
  const resolvedDataDir = resolve(dataDir)
  const found = new Map()

  walkPdfs(join(resolvedDataDir, 'certificates'), resolvedDataDir, found)

  const manifestJsonlPath = join(resolvedDataDir, 'manifest.jsonl')
  if (existsSync(manifestJsonlPath)) {
    const lines = readFileSync(manifestJsonlPath, 'utf8').split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let record
      try {
        record = JSON.parse(trimmed)
      } catch {
        continue
      }
      const localPath = typeof record?.local_path === 'string' ? record.local_path.trim() : ''
      if (!localPath || !localPath.toLowerCase().endsWith('.pdf')) continue
      const normalizedKey = toPosix(localPath).replace(/^\/+/, '')
      if (normalizedKey.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
        continue
      }
      const candidate = resolve(resolvedDataDir, normalizedKey)
      if (!found.has(normalizedKey) && existsSync(candidate) && statSync(candidate).isFile()) {
        found.set(normalizedKey, candidate)
      }
    }
  }

  const rights = options.rights ?? DEFAULT_PDF_RIGHTS.rights
  const license = options.license ?? DEFAULT_PDF_RIGHTS.license
  const distribution = options.distribution ?? DEFAULT_PDF_RIGHTS.distribution

  const sortedKeys = [...found.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return sortedKeys.map((key) => {
    const sourcePath = found.get(key)
    const bytes = readFileSync(sourcePath)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    return {
      key,
      sourcePath,
      sizeBytes: bytes.byteLength,
      sha256,
      contentType: 'application/pdf',
      rights,
      license,
      distribution,
    }
  })
}

export function buildUploadManifest(dataDir, options = {}) {
  const entries = collectPdfEntries(dataDir, options)
  return {
    schema: 'oiml-certificates-pdfs/1',
    count: entries.length,
    entries,
  }
}

export function buildWranglerPutArgs(bucket, entry, options = {}) {
  const objectTarget = `${bucket}/${entry.key}`
  return [
    'r2',
    'object',
    'put',
    objectTarget,
    options.local ? '--local' : '--remote',
    '--file',
    entry.sourcePath,
    '--content-type',
    entry.contentType,
    '--cache-control',
    'public, max-age=86400, immutable',
  ]
}

let cachedWrangler = null
function resolveWranglerCommand() {
  if (cachedWrangler) return cachedWrangler
  const explicit = process.env.WRANGLER_BIN
  if (explicit) {
    cachedWrangler = { cmd: explicit, prefixArgs: [] }
    return cachedWrangler
  }
  try {
    execFileSync('wrangler', ['--version'], { stdio: 'ignore' })
    cachedWrangler = { cmd: 'wrangler', prefixArgs: [] }
  } catch {
    cachedWrangler = { cmd: 'npx', prefixArgs: ['--yes', 'wrangler'] }
  }
  return cachedWrangler
}

function uploadWithWrangler(bucket, entry, options = {}) {
  const { cmd, prefixArgs } = resolveWranglerCommand()
  const putArgs = buildWranglerPutArgs(bucket, entry, options)
  execFileSync(cmd, [...prefixArgs, ...putArgs], { stdio: 'inherit' })
}

export function main(argv = process.argv.slice(2)) {
  const args = parseUploadArgs(argv)
  if (args.help) {
    process.stdout.write(USAGE)
    return 0
  }

  const dataDir = resolve(
    args.data ?? process.env.CERTIFICATES_DATA_DIR ?? DEFAULT_DATA_DIR,
  )
  const manifestPath = resolve(
    args.manifest ?? process.env.CERTIFICATES_PDF_MANIFEST ?? DEFAULT_MANIFEST_PATH,
  )

  const manifest = buildUploadManifest(dataDir, {
    rights: args.rights,
    license: args.license,
    distribution: args.distribution,
  })

  mkdirSync(dirname(manifestPath), { recursive: true })
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  if (args.upload) {
    for (const entry of manifest.entries) {
      uploadWithWrangler(args.bucket, entry)
    }
    process.stdout.write(
      `Uploaded ${manifest.count} PDF(s) to R2 bucket ${args.bucket}; manifest written to ${manifestPath}\n`,
    )
  } else {
    process.stdout.write(
      `DRY RUN (no objects uploaded — pass --upload --bucket <name> to upload): ${manifest.count} PDF(s); manifest written to ${manifestPath}\n`,
    )
  }
  return 0
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntrypoint) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`upload-pdfs error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
