import * as schemas from './v1.js';

const definitions = Object.fromEntries(Object.entries(schemas).filter(([, value]) => typeof value !== 'function'));
console.log(JSON.stringify({
  $schema: 'http://json-schema.org/draft-07/schema#', definitions,
}, null, 2));
