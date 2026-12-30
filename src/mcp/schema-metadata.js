// Cache only immutable schema metadata, never validation results or request state.
// The SDK's public Standard Schema interface still validates every call.
const prepared = new WeakMap();
const target = 'draft-2020-12';

export function prepareMcpSchema(schema, io) {
  if (!schema) return schema;
  let entry = prepared.get(schema);
  if (!entry) {
    const standard = schema['~standard'];
    const converted = new Map();
    const jsonSchema = {...standard.jsonSchema};
    for (const direction of ['input', 'output']) {
      jsonSchema[direction] = options => {
        // Do not reuse metadata across other conversion targets or options.
        if (options?.target !== target || Object.keys(options).length !== 1) {
          return standard.jsonSchema[direction](options);
        }
        if (!converted.has(direction)) {
          converted.set(direction, standard.jsonSchema[direction](options));
        }
        return converted.get(direction);
      };
    }
    const adapter = {'~standard': {...standard, jsonSchema}};
    entry = {adapter, jsonSchema};
    prepared.set(schema, entry);
    prepared.set(adapter, entry);
  }
  // Prepare the advertised direction during module initialization. Input-only
  // schemas need not support conversion to an output schema.
  entry.jsonSchema[io]({target});
  return entry.adapter;
}
