import assert from 'node:assert/strict'
import { FakeVaultStore, FAKE_ENTRY_IDS } from '../lib/fake.js'
import { TOOL_NAMES, toolJSONSchemas, parseRef } from '../lib/contract.js'
import { apply, registerExtensions } from '../lib/index.js'
assert.equal(typeof apply, 'function')
assert.equal(typeof registerExtensions, 'function')
assert.equal(TOOL_NAMES.length, 3)
assert.equal(Object.keys(toolJSONSchemas()).length, 3)
const store = new FakeVaultStore()
const list = await store.list()
assert.equal(list.items.length, 3)
assert.ok(!JSON.stringify(list).includes('FAKE-API-KEY'))
const ref = `vault://${FAKE_ENTRY_IDS.api}/api_key`
assert.equal(parseRef(ref).entryId, FAKE_ENTRY_IDS.api)
assert.ok((await store.readFields({ entryId: FAKE_ENTRY_IDS.api, fieldIds: ['api_key'] })).values.api_key.startsWith('FAKE-'))
await store.dispose()
console.log(JSON.stringify({ artifactImport: 'PASS', entries: list.items.length, toolSchemas: TOOL_NAMES.length, fakeRead: true, noExternalIO: true }))
