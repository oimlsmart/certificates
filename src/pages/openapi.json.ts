import type { APIRoute } from 'astro'
import openapi from '../../worker/openapi.json'

export const GET: APIRoute = () => new Response(
  JSON.stringify(openapi, null, 2),
  {
    headers: {
      'Content-Type': 'application/vnd.oai.openapi+json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  },
)
