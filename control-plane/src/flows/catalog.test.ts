import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Value } from '@sinclair/typebox/value'
import { type CatalogField, type CatalogValue, nodeKinds } from './catalog.ts'
import { NODE_SCHEMAS } from './document.ts'

// Why: the web editor builds its forms only from the catalog. If the catalog said a field was optional when the check
// requires it, or gave a shape the check refuses, the editor would make documents the plan refuses with no control to
// fix them, and nothing would say the two drifted. A node of each kind built from the catalog alone, with every field
// it lists, must pass the check; without a field the catalog calls required, it must not.

// Values that fit the patterns of the schemas: a node id, a label, a link kind, a field of a branch case, an env name,
// a hub tool name.
const WORDS = ['end', 'label', 'a', 'b', 'c', 'tool_name']

function words(pattern: string | undefined, n: number): string[] {
  const fits = WORDS.filter((w) => pattern === undefined || new RegExp(pattern).test(w))
  assert.ok(fits.length >= n, `no ${n} sample values fit ${pattern}`)
  return fits.slice(0, n)
}

function sample(value: CatalogValue, siblings: Record<string, unknown> = {}): unknown {
  switch (value.type) {
    case 'text':
      return value.const ?? words(value.pattern, 1)[0]
    case 'choice':
      return value.options[0]
    case 'integer':
    case 'number':
      return value.minimum ?? 1
    case 'boolean':
      return true
    case 'literal':
      return 'x'
    case 'list': {
      if (value.keysOf !== undefined) return Object.keys(siblings[value.keysOf] as object)
      return Array.from({ length: Math.max(1, value.minItems ?? 1) }, () => sample(value.of))
    }
    case 'map':
      return Object.fromEntries(
        words(value.keyPattern, Math.max(1, value.minEntries ?? 1)).map((key) => [key, sample(value.of)]),
      )
    case 'object':
      return build(value.fields, () => true)
    case 'json':
      return assert.fail('the editor has no control for this shape; teach catalog.ts describe() it')
  }
}

// An object of the fields `keep` picks, filled in order so a list of keys sees the map it names.
function build(fields: CatalogField[], keep: (f: CatalogField) => boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of fields) if (keep(f)) out[f.name] = sample(f.value, out)
  return out
}

test('a node built from the catalog alone passes the check, and fails it without a required field', () => {
  const kinds = nodeKinds()
  assert.deepEqual(
    kinds.map((k) => k.kind),
    Object.keys(NODE_SCHEMAS),
  )
  for (const { kind, fields, help } of kinds) {
    const schema = NODE_SCHEMAS[kind]
    assert.ok(help.length > 0, `${kind} has no help`)
    const full = { kind, ...build(fields, () => true) }
    assert.ok(Value.Check(schema, full), `${kind} with every field: ${JSON.stringify(full)}`)
    const least: Record<string, unknown> = { kind, ...build(fields, (f) => f.required) }
    assert.ok(Value.Check(schema, least), `${kind} with its required fields: ${JSON.stringify(least)}`)
    for (const f of fields.filter((field) => field.required)) {
      const without: Record<string, unknown> = { ...least }
      delete without[f.name]
      assert.equal(Value.Check(schema, without), false, `${kind} without ${f.name} passed`)
    }
  }
})
