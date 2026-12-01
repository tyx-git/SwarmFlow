import type { ConversationEntry } from "../../../src/ui/index.js";

export interface ReconciledConversationEntry {
  id: string;
  entry: ConversationEntry;
  contentVersion: number;
}
