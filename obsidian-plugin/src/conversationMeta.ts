import { type ClaudianSessionMetadataReader, type ConversationMeta, conversationSortKey } from './claudianTypes';

/** Caches Claudian's device-aware session listing for the bridge's read-only commands. */
export class ConversationMetaStore {
  private cache: { at: number; metas: ConversationMeta[] } | null = null;
  private static readonly CACHE_TTL_MS = 5000;

  constructor(private readonly getReader: () => ClaudianSessionMetadataReader | undefined) {}

  invalidate(): void {
    this.cache = null;
  }

  /** Lets synchronous callers reuse the most recent list without triggering a scan. */
  peekCached(): ConversationMeta[] | null {
    return this.cache?.metas ?? null;
  }

  async load(id: string): Promise<ConversationMeta | null> {
    // A previously listed session may have been moved or deleted before /goto.
    return (await this.getReader()?.loadMetadata(id)) ?? null;
  }

  async readAll(): Promise<ConversationMeta[]> {
    if (this.cache && Date.now() - this.cache.at < ConversationMetaStore.CACHE_TTL_MS) {
      return this.cache.metas;
    }

    const reader = this.getReader();
    if (!reader) return [];

    const metas = [...await reader.listMetadata()];
    metas.sort((a, b) => conversationSortKey(b) - conversationSortKey(a));
    this.cache = { at: Date.now(), metas };
    return metas;
  }
}
