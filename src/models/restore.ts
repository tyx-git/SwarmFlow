import type { PersistedModelSelection, ResolvedModelSelection } from "./selection.js";
import type { SessionLike } from "../session/contract.js";
import { resolvePersistedModelSelection } from "./selection.js";

export function applyPersistedModelSelectionToSession(
  session: SessionLike,
  selection: PersistedModelSelection,
): ResolvedModelSelection {
  const resolved = resolvePersistedModelSelection(session, selection);
  session.switchModel(resolved.selectedConfigName);
  session.setPersistedModelSelection?.({
    modelConfigName: resolved.selectedConfigName,
    modelProvider: resolved.modelProvider,
    modelSelectionKey: resolved.modelSelectionKey,
    modelId: resolved.modelId,
  });
  return resolved;
}
