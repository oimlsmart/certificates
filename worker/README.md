# Certificates Worker (OIML-CS corpus API + MCP)

The non-deployment slice of TODO F2.1: a self-contained Cloudflare Worker
fetch handler over `certificates-data`, with a D1 schema, an ingest script,
JSON-LD content negotiation, and an MCP tools endpoint. It is not wired into
CI or deployed; owner-gated deployment steps are listed at the bottom.

Nothing here adds npm dependencies and nothing here needs network access
except the optional `wrangler` commands that upload to Cloudflare.

## Layout

- `src/core.ts` — pure domain logic: row types, Recommendation/issuer
  normalization, filtering, facets, JSON-LD builders, SQL WHERE builder.
- `src/store.ts` — `memoryStore` (tests/local) and `d1Store` (D1 binding `DB`).
- `src/mcp.ts` — JSON-RPC 2.0 MCP handler (`search_certificates`,
  `get_certificate`).
- `src/index.ts` — fetch router and default Worker export.
- `schema.sql` — D1 tables, indexes, and the `certificates_fts` FTS5 table.
- `scripts/ingest.mjs` — reads `certificates-data` and emits D1 SQL + worker
  JSONL. No credentials required.
- `wrangler.toml` — placeholders only (`database_id` is a placeholder).
- `test/` — `node:test` suites (`npm run test:worker` from the repo root).

## HTTP API

Rows are served from the `certificates` + `digitalized` tables (or from
`memoryStore` in tests). `recommendation` is canonical (`R060` → `R60`),
`issuer` is the IA code derived from the certificate number (`GB1`, `NL1`,
`GB`, …; falls back to the digitalized frontmatter), and `year` is the
register issuing year.

### `GET /healthz`

`200` `{"status":"ok","service":"oiml-certificates","schema":"oiml-certificates-api/2","certificates":6555}`
(503 `store_unavailable` if the store fails).

### `GET /v1/certificates`

Query parameters (all optional):

| param | semantics |
|---|---|
| `q` | free text; whitespace-separated tokens are ANDed. Metadata matches `search_text` (number, model/name, applicant, issuer, structured designations/manufacturers/issuing authority); body matches the FTS5 index over digitalized text |
| `recommendation` | `R60`, `R060`, `r76` are all accepted and canonicalized |
| `issuer` or `ia` | exact IA code, case-insensitive (`NL1`) |
| `applicant` | case-insensitive substring |
| `year` | exact register issuing year (`2005`) |
| `status` | exact register status, case-insensitive (`Valid`, `Suspended`, `Withdrawn`) |
| `limit` | default 50, max 500; non-numeric or `< 1` → 400 `invalid_limit` |
| `offset` | default 0; non-numeric or negative → 400 `invalid_offset` |

Response (`application/json`):

```json
{
  "schema": "oiml-certificates-api/2",
  "total": 123,
  "limit": 50,
  "offset": 0,
  "facets": {
    "recommendation": [{"value": "R60", "count": 1638}],
    "issuer": [{"value": "NL1", "count": 3794}],
    "year": [{"value": "2005", "count": 167}],
    "status": [{"value": "Valid", "count": 6554}]
  },
  "certificates": [
    {
      "id": 1332,
      "num": "R060/2000-GB1-2005.02 Rev. 1",
      "recommendation": "R60",
      "name": "LP600 (Class D0.5)",
      "applicant": "A&D Instruments Ltd.",
      "year": "2005",
      "status": "Valid",
      "issuer": "GB1",
      "idStatus": 1,
      "downloadStatus": "exists",
      "hasDigitalized": true,
      "hasStructured": true,
      "reconciliation": "conflict",
      "url": "/v1/certificates/1332"
    }
  ]
}
```

Facets are computed over the full **filtered** result set (before
pagination). Rows are ordered by certificate number (case-insensitive, then
id). List rows never include the document JSON or the digitalized body.

With `Accept: application/ld+json`, the response is a schema.org `ItemList`
of `CreativeWork` nodes (`Vary: Accept`). Certificate numbers are **not
unique** in the source register (23 duplicate values); `id` is the persistent
identifier.

### `GET /v1/certificates/:id`

`id` is the numeric certificate id or the URL-encoded certificate number
(`/v1/certificates/R60%2F2017-A-NL1-23.36%20Rev.%200`). Duplicate numbers
resolve deterministically to the lowest id. Returns:

```json
{
  "schema": "oiml-certificates-api/2",
  "certificate": {
    "...": "the summary fields above, plus",
    "registerView": "https://www.oiml.org/en/oiml-cs/certificat_view?...",
    "fileName": "r060-2000-gb1-2005-02-rev1.pdf",
    "localPath": "certificates/R60/2000/r060-2000-gb1-2005-02-rev1.pdf",
    "document": { "...": "structured record from records.jsonl, or null" },
    "provenance": { "...": "record provenance, or null" },
    "reconciliationDetail": { "overall": "conflict", "axes": [] },
    "digitalized": {
      "certId": 1332, "rec": "R60", "year": "2000", "slug": "...",
      "num": "R60/2000-GB1-2005.02 Rev. 1", "applicant": "Intercomp",
      "issuingYear": "2005", "status": "Valid", "issuer": "GB1",
      "extractionMethod": "glm-5.3-flash", "sourcePdf": "certificates/R60/2000/....pdf",
      "body": "# Page 1 ..."
    }
  }
}
```

`document` and `digitalized` are `null` when absent. `Accept:
application/ld+json` returns the `CreativeWork` node (with `sameAs` =
register view and `isBasedOn` = source PDF in the data repo). Unknown id →
404 `{"error":"not_found","id":"..."}`. All responses carry permissive CORS
headers; `OPTIONS` returns 204.

## MCP endpoint

`POST /mcp` accepts JSON-RPC 2.0 (single message or batch):

- `initialize` → `protocolVersion` (echoed from the request, default
  `2025-06-18`), `capabilities.tools`, `serverInfo` (`oiml-certificates`
  `0.1.0`), `instructions`.
- `notifications/initialized`, `notifications/cancelled` → no response; HTTP
  202 Accepted with an empty body.
- `ping` → `{}`.
- `tools/list` → two tools:
  - `search_certificates` — arguments `q`, `recommendation`, `issuer`, `ia`,
    `applicant`, `year`, `status`, `limit`, `offset`; returns the same
    payload as `GET /v1/certificates` in `structuredContent` and as JSON text
    in `content[0].text`.
  - `get_certificate` — argument `id` (integer id or certificate number
    string); returns the same payload as `GET /v1/certificates/:id`.
- `tools/call` → tool result with `content` and `structuredContent`;
  validation failures and missing certificates set `isError: true` with a
  JSON error in `content[0].text`. Unknown tool → JSON-RPC `-32602`; unknown
  method → `-32601`; malformed request → `-32600`; unparseable JSON → HTTP
  400 `-32700`.

Example:

```sh
curl -s https://certificates.oimlsmart.org/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_certificates","arguments":{"q":"bending beam","recommendation":"R60","limit":3}}}'
```

## Ingest

Reads the SSOT `certificates-data` checkout (default
`<repo>/vendor/certificates-data`, override with `--data` or
`CERTIFICATES_DATA_DIR`):

- `manifest.jsonl` — required; rows without a `num` are skipped (same rule as
  `src/lib/corpus.ts`, currently 1 row).
- `datasets/certificates/records.jsonl` — optional; supplies the structured
  `document`, `provenance`, `reconciliation`, and `register_view`.
- `ocr_md/<rec>/<year>/<slug>.md` — optional; supplies digitalized metadata,
  body, and the issuer fallback when the number has none. Duplicate `cert_id`
  files prefer the non-`backup` path (the 100 `2006-pymupdf-backup` files are
  skipped), leaving 5,166 unique digitalized certificates.

```sh
# from the repo root; no credentials needed
node worker/scripts/ingest.mjs
# or: npm run ingest:certificates
# flags: --data DIR --out DIR --sql-only --json-only
# env:   CERTIFICATES_DATA_DIR, CERTIFICATES_INGEST_OUT
```

Outputs (default `<repo>/worker/dist/`, gitignored):

- `certificates.sql` — `BEGIN; DELETE ...; INSERT ...; COMMIT;` for
  `certificates`, `digitalized`, and `certificates_fts` (rowid =
  `certificates.id`). Idempotent; deterministic from the data.
- `certificates.jsonl` — one row per certificate in the Worker row shape
  (`CertificateRow`, including `document`, `digitalized`, `searchText`); can
  be loaded directly into `memoryStore` for local tests.

On the current corpus: 6,555 certificates, 5,166 structured, 5,166
digitalized, 23 Recommendation families, 31 issuer codes, 5,266 digitalized
files scanned (100 duplicate backups skipped). The SQL is ~110 MB; the
largest single statement is ~97 KB (under D1's 100 KB statement limit).

### Applying to D1

```sh
cd worker
# one-time, needs Cloudflare auth: creates the database and prints the id
wrangler d1 create certificates
# paste the returned database_id into wrangler.toml (placeholder now)

# local development database
wrangler d1 execute certificates --local --file=schema.sql
wrangler d1 execute certificates --local --file=dist/certificates.sql
wrangler dev

# remote (owner-gated)
wrangler d1 execute certificates --remote --file=schema.sql
wrangler d1 execute certificates --remote --file=dist/certificates.sql
wrangler deploy
```

Re-run ingest and the two data SQL steps to refresh. If a single upload is
rejected for size, split `certificates.sql` on statement boundaries; each
statement is independent inside the transaction.

## Tests

```sh
npm run test:worker
# equivalent to:
node --test worker/test/core.test.ts worker/test/handler.test.ts \
  worker/test/mcp.test.ts worker/test/ingest.test.ts worker/test/d1.test.ts
```

Requires Node 24 (native TypeScript type stripping; no flags, no new
dependencies). `d1.test.ts` loads the emitted SQL into in-memory SQLite via
Node's built-in `node:sqlite` and exercises `d1Store` (filters, LIKE
escaping, FTS5, detail); it skips itself where `node:sqlite` is unavailable.

## Remaining/deployment gates (owner)

- Create the D1 database and fill `database_id`; authenticate `wrangler`
  (`CLOUDFLARE_API_TOKEN` / account) — nothing secret is stored here.
- Configure the custom domain `certificates.oimlsmart.org` / zone route.
- R2 for the 2.9 GB raw PDF corpus behind controlled download, and the
  rights/PDF policy decision.
- Incremental register pipeline (diff snapshots, alerts, provenance/check
  timestamps), cross-links to Recommendations/CNML verification/vocab terms,
  and retiring the static Pages build after parity.
- CI wiring for worker tests/deploy (this commit only adds the npm script).
