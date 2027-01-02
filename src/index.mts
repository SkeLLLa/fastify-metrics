import cjs from './index.js';

export type * from './types.js';

// Share the CommonJS implementation, including its client selection and registry.
const plugin = cjs.default;
const metrics = plugin.bind(undefined);

// Copy Fastify's plugin metadata and keep the old plugin.default workaround
// working without adding properties to the CommonJS export.
export default Object.assign(metrics, plugin, { default: plugin });
