-- OIML-CS certificates Worker — D1 schema.
--
-- Apply before loading data:
--   cd worker
--   wrangler d1 execute certificates --local  --file=schema.sql
--   wrangler d1 execute certificates --remote --file=schema.sql
--
-- Data is emitted by scripts/ingest.mjs (worker/dist/certificates.sql).

CREATE TABLE IF NOT EXISTS certificates (
  id INTEGER PRIMARY KEY,
  num TEXT NOT NULL,
  num_lower TEXT NOT NULL,
  recommendation TEXT NOT NULL,        -- canonical family, e.g. R60 (R060 -> R60)
  name TEXT,                           -- model / type designation from the register
  applicant TEXT,
  year TEXT,                           -- register issuing year
  status TEXT,                         -- Valid / Suspended / Withdrawn
  issuer TEXT,                         -- IA code, e.g. GB1 (derived from num)
  id_status INTEGER,
  download_status TEXT,
  file_name TEXT,
  local_path TEXT,
  register_view TEXT,                  -- authoritative OIML register page
  has_digitalized INTEGER NOT NULL DEFAULT 0,
  has_structured INTEGER NOT NULL DEFAULT 0,
  reconciliation_overall TEXT,         -- reconciled / variant / conflict
  search_text TEXT NOT NULL DEFAULT '', -- lower-cased metadata haystack (no body)
  document_json TEXT,                  -- structured document from records.jsonl
  provenance_json TEXT,
  reconciliation_json TEXT
);

-- Certificate numbers are not unique in the register (duplicate nums exist), so
-- num_lower is indexed but not unique; ids are the persistent identifier.
CREATE INDEX IF NOT EXISTS idx_certificates_num_lower ON certificates(num_lower);
CREATE INDEX IF NOT EXISTS idx_certificates_recommendation ON certificates(recommendation);
CREATE INDEX IF NOT EXISTS idx_certificates_issuer ON certificates(issuer);
CREATE INDEX IF NOT EXISTS idx_certificates_applicant ON certificates(applicant);
CREATE INDEX IF NOT EXISTS idx_certificates_year ON certificates(year);
CREATE INDEX IF NOT EXISTS idx_certificates_status ON certificates(status);

CREATE TABLE IF NOT EXISTS digitalized (
  cert_id INTEGER PRIMARY KEY,
  rec TEXT NOT NULL,
  year TEXT NOT NULL,                  -- directory year in ocr_md/<rec>/<year>/
  slug TEXT NOT NULL,                  -- file name without .md
  num TEXT,
  applicant TEXT,
  issuing_year TEXT,
  status TEXT,
  issuer TEXT,
  extraction_method TEXT,
  source_pdf TEXT,
  body TEXT NOT NULL,
  body_chars INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_digitalized_source_pdf ON digitalized(source_pdf);

-- Full-text index over certificate number, model/name, applicant and the
-- digitalized OCR body. rowid is certificates.id. Populated by ingest.mjs.
CREATE VIRTUAL TABLE IF NOT EXISTS certificates_fts USING fts5(
  num,
  name,
  applicant,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);
