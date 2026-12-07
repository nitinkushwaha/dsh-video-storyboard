/**
 * define-tool.test.mjs - the built-in `defineTool` fallback (storyboard edition).
 *
 * The host's `@deepseek-ai/dsh-tools` lives inside `app.asar`, so plugins often cannot
 * import it (community reports). When the fallback mistranslates a schema, the symptom is
 * "args silently swallowed by the host", with no error - so this suite both tests the
 * conversion rules and **actually compiles every tool definition** to prove they all build.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { defineToolCompat } from '../src/define-tool.js';
import { storyboardTools } from '../src/storyboard/register.js';

test('type:"json" degrades to annotations and never emits type:"json"', () => {
  const tool = defineToolCompat({
    name: 't', description: 'd', parameters: {},
    output: { schema: { type: 'object', properties: { meta: { type: 'json', description: 'anything' } } }, render: () => '' },
    execute: () => ({}),
  });
  assert.equal(JSON.stringify(tool.output.schema).includes('"json"'), false);
  assert.equal(tool.output.schema.properties.meta.description, 'anything');
});

test('required:true hoists into the parent required array and is removed from the property', () => {
  const tool = defineToolCompat({
    name: 't', description: 'd', parameters: { a: { type: 'string', required: true }, b: { type: 'string' } },
    output: { schema: {}, render: () => '' }, execute: () => ({}),
  });
  assert.deepEqual(tool.parameters.required, ['a']);
  assert.equal(tool.parameters.properties.a.required, undefined);
});

test('parameters without required:true are optional', () => {
  const tool = defineToolCompat({
    name: 't', description: 'd', parameters: { a: { type: 'string' }, b: { type: 'number' } },
    output: { schema: {}, render: () => '' }, execute: () => ({}),
  });
  assert.equal(tool.parameters.required, undefined);
});

test('missing output.render / execute throws immediately', () => {
  assert.throws(() => defineToolCompat({ name: 't', description: 'd', parameters: {}, output: {}, execute: () => ({}) }), /output\.render/);
  assert.throws(() => defineToolCompat({ name: 't', description: 'd', parameters: {}, output: { render: () => '' } }), /execute/);
});

test('execute is forwarded unchanged', async () => {
  const tool = defineToolCompat({
    name: 't', description: 'd', parameters: {},
    output: { schema: {}, render: () => '' }, execute: async (args) => ({ got: args }),
  });
  assert.deepEqual(await tool.execute({ x: 1 }, {}), { got: { x: 1 } });
});

test('with the fallback defineTool, every tool still compiles (the community "installed but no tools" repro)', () => {
  const tools = storyboardTools(defineToolCompat, {});
  assert.ok(tools.length >= 5, `expected at least 5 tools, got ${tools.length}`);
  for (const t of tools) {
    assert.equal(typeof t.name, 'string');
    assert.ok(t.name.length > 0);
    assert.equal(t.parameters.type, 'object', `${t.name} parameters must be an object`);
    assert.equal(typeof t.output.render, 'function', `${t.name} missing render`);
    assert.equal(typeof t.output.schema, 'object', `${t.name} missing output.schema`);
    assert.equal(typeof t.execute, 'function', `${t.name} missing execute`);
  }
});