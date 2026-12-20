import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dispatch } from '../src/index.ts'
import { handleMcpMessage, MCP_TOOLS } from '../src/mcp.ts'
import { memoryStore } from '../src/store.ts'
import { sampleRows } from './fixtures.ts'

const store = memoryStore(sampleRows())

function rpc(method: string, params?: Record<string, unknown>, id: number | string = 1) {
  return handleMcpMessage({ jsonrpc: '2.0', id, method, params }, store)
}

async function parse(response: Response): Promise<any> {
  return JSON.parse(await response.text())
}

test('MCP initialize returns server info and tool capability', async () => {
  const response = await rpc('initialize', { protocolVersion: '2025-03-26' })
  assert.ok(response)
  assert.equal(response!.jsonrpc, '2.0')
  assert.equal(response!.id, 1)
  const result = response!.result as Record<string, any>
  assert.equal(result.protocolVersion, '2025-03-26')
  assert.deepEqual(result.capabilities, { tools: { listChanged: false } })
  assert.equal(result.serverInfo.name, 'oiml-certificates')
  assert.ok(typeof result.instructions === 'string')
})

test('MCP initialize defaults the protocol version', async () => {
  const response = await rpc('initialize', {})
  const result = response!.result as Record<string, any>
  assert.equal(result.protocolVersion, '2025-06-18')
})

test('MCP tools/list advertises search_certificates and get_certificate', async () => {
  const response = await rpc('tools/list')
  const tools = (response!.result as { tools: Array<Record<string, any>> }).tools
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['search_certificates', 'get_certificate'],
  )
  assert.deepEqual(tools.map((tool) => tool.name), MCP_TOOLS.map((tool) => tool.name))
  const searchProps = Object.keys(tools[0]!.inputSchema.properties)
  for (const key of ['q', 'recommendation', 'issuer', 'ia', 'applicant', 'year', 'status', 'limit', 'offset']) {
    assert.ok(searchProps.includes(key), `missing ${key}`)
  }
  assert.deepEqual(tools[1]!.inputSchema.required, ['id'])
})

test('MCP ping returns an empty result', async () => {
  const response = await rpc('ping')
  assert.deepEqual(response!.result, {})
})

test('MCP tools/call search_certificates returns rows, facets, and structuredContent', async () => {
  const response = await rpc('tools/call', {
    name: 'search_certificates',
    arguments: { recommendation: 'R060', limit: 1 },
  })
  const result = (response!.result as Record<string, any>)
  assert.equal(result.isError, undefined)
  assert.equal(result.content[0].type, 'text')
  const textPayload = JSON.parse(result.content[0].text)
  assert.deepEqual(textPayload, result.structuredContent)
  assert.equal(result.structuredContent.schema, 'oiml-certificates-api/2')
  assert.equal(result.structuredContent.total, 2)
  assert.equal(result.structuredContent.certificates.length, 1)
  assert.equal(result.structuredContent.certificates[0].id, 1)
  assert.equal(result.structuredContent.facets.recommendation[0].value, 'R60')
})

test('MCP search_certificates accepts ia and q', async () => {
  const byIa = await rpc('tools/call', {
    name: 'search_certificates',
    arguments: { ia: 'nl1' },
  })
  const iaResult = byIa!.result as Record<string, any>
  assert.deepEqual(
    iaResult.structuredContent.certificates.map((cert: any) => cert.id),
    [2],
  )

  const byQ = await rpc('tools/call', {
    name: 'search_certificates',
    arguments: { q: 'industrial' },
  })
  const qResult = byQ!.result as Record<string, any>
  assert.deepEqual(
    qResult.structuredContent.certificates.map((cert: any) => cert.id),
    [1],
  )
})

test('MCP search_certificates reports invalid arguments as a tool error', async () => {
  const response = await rpc('tools/call', {
    name: 'search_certificates',
    arguments: { limit: 0 },
  })
  const result = response!.result as Record<string, any>
  assert.equal(result.isError, true)
  assert.deepEqual(JSON.parse(result.content[0].text), { error: 'invalid_limit' })

  const badType = await rpc('tools/call', {
    name: 'search_certificates',
    arguments: { recommendation: { nested: true } },
  })
  const typeResult = badType!.result as Record<string, any>
  assert.equal(typeResult.isError, true)
  assert.deepEqual(JSON.parse(typeResult.content[0].text), { error: 'invalid_recommendation' })
})

test('MCP tools/call get_certificate returns the full record', async () => {
  const byId = await rpc('tools/call', {
    name: 'get_certificate',
    arguments: { id: 1 },
  })
  const result = byId!.result as Record<string, any>
  assert.equal(result.isError, undefined)
  assert.equal(result.structuredContent.schema, 'oiml-certificates-api/2')
  assert.equal(result.structuredContent.certificate.id, 1)
  assert.equal(result.structuredContent.certificate.digitalized.certId, 1)
  assert.ok(result.structuredContent.certificate.digitalized.body.includes('Bending beam'))
  assert.equal(result.structuredContent.certificate.document.certified_type.type_designations[0], 'LP600')

  const byNum = await rpc('tools/call', {
    name: 'get_certificate',
    arguments: { id: 'R60/2017-A-NL1-23.36 Rev. 0' },
  })
  const numResult = byNum!.result as Record<string, any>
  assert.equal(numResult.structuredContent.certificate.id, 2)
})

test('MCP get_certificate marks missing and invalid ids as tool errors', async () => {
  const missing = await rpc('tools/call', {
    name: 'get_certificate',
    arguments: { id: 'R99/missing' },
  })
  const missingResult = missing!.result as Record<string, any>
  assert.equal(missingResult.isError, true)
  assert.deepEqual(JSON.parse(missingResult.content[0].text), {
    error: 'not_found',
    id: 'R99/missing',
  })

  const invalid = await rpc('tools/call', {
    name: 'get_certificate',
    arguments: {},
  })
  const invalidResult = invalid!.result as Record<string, any>
  assert.equal(invalidResult.isError, true)
  assert.deepEqual(JSON.parse(invalidResult.content[0].text), { error: 'invalid_id' })
})

test('MCP JSON-RPC errors for unknown tools and methods', async () => {
  const unknownTool = await rpc('tools/call', { name: 'nope', arguments: {} })
  assert.equal(unknownTool!.error?.code, -32602)
  assert.equal(unknownTool!.error?.message, 'Unknown tool: nope')

  const badArgs = await rpc('tools/call', { name: 'search_certificates', arguments: 'nope' })
  assert.equal(badArgs!.error?.code, -32602)
  assert.equal(badArgs!.error?.message, 'Invalid params: arguments must be an object')

  const unknownMethod = await rpc('resources/list')
  assert.equal(unknownMethod!.error?.code, -32601)
  assert.equal(unknownMethod!.error?.message, 'Method not found: resources/list')

  const invalid = await handleMcpMessage({ jsonrpc: '1.0', id: 3, method: 'ping' }, store)
  assert.equal(invalid!.error?.code, -32600)
  assert.equal(invalid!.id, 3)

  const notObject = await handleMcpMessage(null, store)
  assert.equal(notObject!.error?.code, -32600)
  assert.equal(notObject!.id, null)
})

test('MCP notifications return null (no response)', async () => {
  assert.equal(
    await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, store),
    null,
  )
  assert.equal(
    await handleMcpMessage({ jsonrpc: '2.0', method: 'unknown/notification' }, store),
    null,
  )
})

test('POST /mcp handles single messages, notifications, batches, and parse errors', async () => {
  const single = await dispatch(
    new Request('https://api.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
    }),
    store,
  )
  assert.equal(single.status, 200)
  const singlePayload = await parse(single)
  assert.equal(singlePayload.id, 7)
  assert.equal(singlePayload.result.tools.length, 2)

  const notification = await dispatch(
    new Request('https://api.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }),
    store,
  )
  assert.equal(notification.status, 202)
  assert.equal(await notification.text(), '')

  const batch = await dispatch(
    new Request('https://api.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
      ]),
    }),
    store,
  )
  assert.equal(batch.status, 200)
  const batchPayload = await parse(batch)
  assert.equal(batchPayload.length, 2)
  assert.deepEqual(batchPayload.map((entry: any) => entry.id), [1, 2])

  const emptyBatch = await dispatch(
    new Request('https://api.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '[]',
    }),
    store,
  )
  assert.equal((await parse(emptyBatch)).error.code, -32600)

  const parseError = await dispatch(
    new Request('https://api.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    }),
    store,
  )
  assert.equal(parseError.status, 400)
  const parsePayload = await parse(parseError)
  assert.equal(parsePayload.jsonrpc, '2.0')
  assert.equal(parsePayload.error.code, -32700)
})
