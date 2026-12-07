/**
 * define-tool.js - the **offline fallback** for `@deepseek-ai/dsh-tools`.
 *
 * ## Why it exists (community report, 2026-11-06)
 *
 * The plugin's tool definitions need the host's `defineTool()`: it compiles the author spec
 * into JSON Schema and wraps execute with args validation. But `@deepseek-ai/dsh-tools`
 * **is packed into the host's `app.asar`**, and when the plugin resolves upward from its own
 * `node_modules` it **cannot find that package** -> `import()` throws -> the throw is
 * swallowed by apply()'s catch -> **the whole plugin silently registers zero tools**.
 *
 * Community report, verbatim: "the root cause is unchanged - it calls
 * `import('@deepseek-ai/dsh-tools')`, the host's copy is packed into `app.asar`, the plugins
 * side cannot resolve it, and loading throws before any tool is registered".
 *
 * ## What the fallback does and does not do
 *
 * **Does**: compile the author spec into the JSON Schema the host `register()` accepts.
 * Rules are copied line-by-line from `runSchemaCompiler` in `dsh-tools/lib/index.js`:
 *   - `property-map`: each property's `required: true` is hoisted into the parent `required`
 *     array and removed from the property; a property without `required: true` = optional
 *     (the host treats **all params as optional by default**).
 *   - `type: 'json'` is an author-only node -> degrades to `{}` (any JSON; annotations like
 *     description are kept).
 *   - `properties` / `items` recurse; other keys (`description` / `enum` /
 *     `additionalProperties`) pass through verbatim.
 *
 * **Does not**: runtime args validation (the host's `validateJsonSchemaValue` layer is out
 * of reach). The cost: when the model passes bad args there is no `ToolArgsError`; instead
 * each handler's own defaults kick in - real failures show up as "the parameter did
 * nothing", which is why the static audits in `schema-audit.test.mjs` matter all the more.
 *
 * **The host version remains first choice**: `loadDefineTool()` tries the import, then
 * `DSH_TOOLS_PATH`; only when both fail does it land here, emitting a warn so the user
 * knows about the downgrade.
 */

const AUTHOR_ONLY_JSON = 'json';

/**
 * Compile a property table (`parameters`, or the `properties` of an object node).
 * @param {object} map - property name -> author value spec
 * @param {string} path - path prefix used in errors
 * @returns {{properties: object, required?: string[]}}
 */
function compilePropertyMap(map, path) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw new Error(`${path} must be an object (property name -> value schema)`);
  }
  const properties = {};
  const required = [];
  for (const [key, spec] of Object.entries(map)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error(`${path}.${key} must be a value schema object`);
    }
    const { required: mark, ...rest } = spec;
    if (mark !== undefined && mark !== true) throw new Error(`${path}.${key}.required may only be true when present`);
    if (mark === true) required.push(key);
    properties[key] = compileValue(rest, `${path}.${key}`);
  }
  return required.length > 0 ? { properties, required } : { properties };
}

/**
 * Compile a value schema. `type: 'json'` degrades to annotations (no `type` written).
 * @param {object} spec
 * @param {string} path
 * @returns {object}
 */
function compileValue(spec, path) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error(`${path} must be a value schema object`);
  }
  const out = {};
  for (const [key, value] of Object.entries(spec)) {
    if (key === 'required') continue; // hoisted away by compilePropertyMap
    if (key === 'properties') {
      const compiled = compilePropertyMap(value, `${path}.properties`);
      out.properties = compiled.properties;
      if (compiled.required) out.required = compiled.required;
      continue;
    }
    if (key === 'items') {
      out.items = compileValue(value, `${path}.items`);
      continue;
    }
    // author-only: any JSON. The host turns it into a schema "with annotations only, no type"
    if (key === 'type' && value === AUTHOR_ONLY_JSON) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Compile `parameters`: an implicitly open object; no root-level `required` unless a
 * property explicitly marked it.
 * @param {object} spec
 * @returns {object}
 */
export function parametersToJsonSchema(spec) {
  const { properties, required } = compilePropertyMap(spec, 'parameters');
  return { type: 'object', properties, ...(required ? { required } : {}) };
}

/**
 * Compile `output.schema`.
 * @param {object} spec
 * @returns {object}
 */
export function outputSchemaToJsonSchema(spec) {
  return compileValue(spec, 'schema');
}

/**
 * Fallback implementation of `defineTool`: **same signature and return shape as the host,
 * just without runtime args validation**.
 * @param {object} options - same inputs as the host's `defineTool`
 * @returns {object} registry-ready definition
 */
export function defineToolCompat(options) {
  if (!options || typeof options !== 'object') throw new Error('defineTool: options must be an object');
  const { name, description, parameters, output, execute } = options;
  if (typeof name !== 'string' || !name) throw new Error('defineTool: name must be a non-empty string');
  if (!output || typeof output !== 'object') throw new Error(`defineTool(${name}): missing output`);
  if (typeof output.render !== 'function') throw new Error(`defineTool(${name}): output.render must be a function`);
  if (typeof execute !== 'function') throw new Error(`defineTool(${name}): execute must be a function`);
  if (options.timeoutMs !== undefined
    && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error(`defineTool(${name}): timeoutMs must be a positive number`);
  }

  const tool = {
    name,
    description,
    parameters: parametersToJsonSchema(parameters ?? {}),
    output: {
      schema: outputSchemaToJsonSchema(output.schema ?? {}),
      render: output.render,
      ...(typeof output.presentationMeta === 'function' ? { presentationMeta: output.presentationMeta } : {}),
    },
    ...(options.deferLoading === true ? { deferLoading: true } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    async execute(args, exec) {
      return execute(args, exec);
    },
  };
  if (typeof options.projectContent === 'function') tool.projectContent = options.projectContent;
  if (typeof options.finalizeContent === 'function') tool.finalizeContent = options.finalizeContent;
  if (typeof options.presentCall === 'function') tool.presentCall = options.presentCall;
  if (typeof options.presentResult === 'function') tool.presentResult = options.presentResult;
  if (typeof options.isConcurrencySafe === 'function') tool.isConcurrencySafe = options.isConcurrencySafe;
  return tool;
}
