// Deterministic samples for Designer schema nodes. Wraps protocol-designer/wire sampleValue, which stops at a
// fixed ref depth and returns {} for deeper model references; sampleDeep re-samples those placeholders with a
// fresh depth so required fields of deeply nested models (e.g. OrderList.items[].items[].unitPrice: Money) are
// present. Recursive models are still cut (a model already on the current path stays {}).
import { sampleValue as designerSample } from 'protocol-designer/wire';

const MAX_DEPTH = 40;

const isEmptyObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0;

function repair(node, value, models, name, path, depth) {
  if (!node || depth > MAX_DEPTH || value === undefined || value === null) return value;
  switch (node.type) {
    case 'ref': {
      const model = models.find((m) => m.name === node.ref);
      if (!model || path.has(node.ref)) return value;
      const next = new Set([...path, node.ref]);
      let v = value;
      if (isEmptyObject(v) && model.schema && (model.schema.type !== 'object' || (model.schema.properties || []).length)) {
        v = designerSample(model.schema, models, name, new Set(next));
      }
      return repair(model.schema, v, models, name, next, depth + 1);
    }
    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) return value;
      for (const p of node.properties || []) {
        if (p.name && p.name in value) value[p.name] = repair(p.schema, value[p.name], models, p.name, path, depth + 1);
      }
      return value;
    }
    case 'array':
      return Array.isArray(value) ? value.map((el) => repair(node.items, el, models, name, path, depth + 1)) : value;
    default:
      return value;
  }
}

/**
 * Sample value for a Designer schema node (same signature as protocol-designer/wire sampleValue).
 * @param {object} node Designer schema node.
 * @param {Array<{name: string, schema: object}>} [models]
 * @param {string} [name] Property name hint.
 */
export function sampleDeep(node, models = [], name = '', seen = new Set(), depth = 0) {
  const value = designerSample(node, models, name, seen, depth);
  return repair(node, value, models, name, new Set(seen), 0);
}

export { sampleDeep as sampleValue };
