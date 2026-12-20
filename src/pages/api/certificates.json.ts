import type { APIRoute } from 'astro'
import { manifest } from '../../lib/corpus.ts'

export const GET: APIRoute = () => {
  const rows = manifest()
  return new Response(
    JSON.stringify({
      schema: 'oiml-certificates-api/1',
      count: rows.length,
      certificates: rows,
    }, null, 2),
    {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
      },
    },
  )
}
