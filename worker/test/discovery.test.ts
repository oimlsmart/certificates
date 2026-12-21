import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dispatch } from '../src/index.ts'
import { handleMcpMessage, MCP_TOOLS } from '../src/mcp.ts'
import { memoryStore } from '../src/store.ts'
import { sampleRows } from './fixtures.ts'
import openapi from '../openapi.json' with { type: 'json' }
import mcpServerCard from '../mcp-server-card.json' with { type: 'json' }

const store = memoryStore(sampleRows())

function call(path: string, init?: RequestInit): Promise<Response> {
  return dispatch(new Request(`https://api.test${path}`, init), store)
}

/** Collect every `$ref` string in a JSON document. */
function collectRefs(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, out)
  } else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') out.push(value)
      else collectRefs(value, out)
    }
  }
  return out
}

function resolvePointer(doc: any, pointer: string): unknown {
  return pointer
    .replace(/^#\//, '')
    .split('/')
    .reduce((node: any, part) => node?.[part], doc)
}

test('openapi.json is an OpenAPI 3.1 document covering every worker route', () => {
  assert.equal(openapi.openapi, '3.1.0')
  assert.ok(openapi.info.title)
  assert.ok(openapi.info.version)
  const paths = Object.keys(openapi.paths)
  for (const path of [
    '/healthz',
    '/v1/certificates',
    '/v1/certificates/{id}',
    '/pdfs/{key}',
    '/mcp',
    '/openapi.json',
    '/.well-known/mcp',
  ]) {
    assert.ok(paths.includes(path), `missing path ${path}`)
  }
  assert.ok('text/turtle' in openapi.paths['/v1/certificates'].get.responses['200'].content)
  assert.ok('text/turtle' in openapi.paths['/v1/certificates/{id}'].get.responses['200'].content)
  assert.ok('Vary' in openapi.paths['/v1/certificates/{id}'].get.responses['200'].headers)
  for (const ref of collectRefs(openapi)) {
    assert.ok(ref.startsWith('#/'), `unexpected external $ref ${ref}`)
    assert.ok(resolvePointer(openapi, ref) !== undefined, `unresolved $ref ${ref}`)
  }
})

test('GET /openapi.json serves the OpenAPI document', async () => {
  const response = await call('/openapi.json')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(response.headers.get('cache-control'), 'public, max-age=300')
  assert.deepEqual(await response.json(), openapi)
  const post = await call('/openapi.json', { method: 'POST' })
  assert.equal(post.status, 405)
  assert.equal(post.headers.get('allow'), 'GET, HEAD')
})

test('GET /.well-known/mcp serves the MCP server card matching tools/list', async () => {
  const response = await call('/.well-known/mcp')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.deepEqual(await response.json(), mcpServerCard)
  assert.equal(mcpServerCard.endpoint, '/mcp')
  assert.deepEqual(
    mcpServerCard.tools,
    MCP_TOOLS.map((tool) => tool.name),
  )
  const toolsList = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, store)
  const listed = (toolsList!.result as { tools: Array<{ name: string }> }).tools.map(
    (tool) => tool.name,
  )
  assert.deepEqual(mcpServerCard.tools, listed)
})
