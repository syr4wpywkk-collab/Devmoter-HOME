export type ChatDraftProvider = "codex" | "opencode" | "api-chat" | "deepseek-chat" | "qwen";
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export const CHAT_DRAFT_PREFIX: string;
export const CHAT_DRAFT_MAX_CHARS: number;
export const CHAT_DRAFT_TTL_MS: number;
export const CHAT_DRAFT_PROVIDERS: readonly ChatDraftProvider[];
export const CHAT_DRAFT_LOGOUT_GENERATION_KEY: string;
export function chatDraftKey(provider: ChatDraftProvider, projectId: string | null | undefined): string;
export function readChatDraft(storage: DraftStorage | null | undefined, provider: ChatDraftProvider, projectId: string | null | undefined, now?: number): string;
export function writeChatDraft(storage: DraftStorage | null | undefined, provider: ChatDraftProvider, projectId: string | null | undefined, text: string, now?: number): boolean;
export function pruneChatDrafts(storage: DraftStorage | null | undefined, now?: number): number;
export function clearChatDrafts(storage: DraftStorage | null | undefined): number;
export function syncChatDraftLogout(storage: DraftStorage | null | undefined, logoutStorage: DraftStorage | null | undefined): boolean;
export function markChatDraftsLoggedOut(storage: DraftStorage | null | undefined, logoutStorage: DraftStorage | null | undefined, now?: number): boolean;
export function createChatDraftBinding<Extras = unknown>(options: {
  provider: ChatDraftProvider;
  input: HTMLTextAreaElement;
  storage: DraftStorage | null | undefined;
  getProjectId: () => string | null | undefined;
  takeExtras?: () => Extras;
  restoreExtras?: (extras: Extras | undefined) => void;
  onRestore?: () => void;
  logoutStorage?: DraftStorage | null;
}): {
  /** Stores the input's current text for the bound project. */
  capture(): void;
  /** Swaps drafts when the active project changed. True when a swap happened. */
  sync(): boolean;
};
