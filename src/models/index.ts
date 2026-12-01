/** models 模块的公共出口；仅重导出本模块实现。 */

export { fetchModelsFromServer } from "./discovery.js";
export type { DiscoveredModel } from "./discovery.js";
export { buildCredentialEndpointTree } from "./picker/credential-tree.js";
export { toCommandPickerOptions } from "./picker/labels.js";
export { buildModelPickerTree } from "./picker/model-tree.js";
export type { ModelPickerTreeContext } from "./picker/types.js";
export { describeModel, getCurrentModelDescriptor } from "./presentation.js";
export type { ModelDescriptor } from "./presentation.js";
export { applyPersistedModelSelectionToSession } from "./restore.js";
export { hasProviderApiKey, parseProviderModelTarget, readModelEntries, resolveModelSelection, resolvePersistedModelSelection } from "./selection.js";
export type { PersistedModelSelection, ResolvedModelSelection } from "./selection.js";
export { resolveStartupModelSelection, resolveTemplateFallbackModel } from "./startup-selection.js";
