import { sha256 } from '../../../memory/core/util/crossPlatformCrypto.js';
import { parseConversationScopeKey } from '../../../memory/retrieval/store/conversationScopeKey.js';
import { memoryLog } from '../../../memory/log.js';
import { errorFields } from '../../../../core/logging/events.js';
import { parsePage, renderCatalog, serializePage } from './WikiPageCodec.js';
import { assertWikiPageId } from './WikiPageId.js';
import type { UserWikiPagesPort } from './UserWikiStore.js';
import type { IndexResult, WikiPage, WikiPageStorePort } from './types.js';

type OperatorPages = Pick<UserWikiPagesPort, 'readPageRow' | 'listPageRows' | 'writePageRow' | 'deletePageRows' | 'reindexPageRow'>;
type PageChunk = { text: string; type: 'episodic' | 'semantic'; entities?: readonly string[] };

/** An operator's pages and their indexed chunks in the operator's own conversation scope. */
export class OperatorWikiStore implements WikiPageStorePort {
  constructor(
    private readonly scopeId: string,
    private readonly pages: OperatorPages,
    private readonly chunk: (text: string) => Array<{ text: string }>,
  ) {
    if (parseConversationScopeKey(scopeId)?.subject.kind !== 'operator') {
      throw new TypeError('OperatorWikiStore needs an operator conversation key');
    }
  }

  async readPage(id: string): Promise<WikiPage | null> {
    assertWikiPageId(id);
    const row = await this.pages.readPageRow(this.scopeId, id);
    return row ? this.parse(id, row.content) : null;
  }

  async listPages(): Promise<WikiPage[]> {
    const rows = await this.pages.listPageRows(this.scopeId);
    return rows.flatMap((row) => {
      const page = this.parse(row.pageId, row.content);
      return page ? [page] : [];
    });
  }

  load(): Promise<WikiPage[]> {
    return this.listPages();
  }

  async getCatalog(): Promise<string> {
    return renderCatalog(await this.listPages());
  }

  async writePage(page: WikiPage): Promise<void> {
    assertWikiPageId(page.id);
    const authored = { ...page, origin: 'operator' as const, sources: [] };
    await this.pages.writePageRow(this.scopeId, {
      pageId: page.id,
      content: serializePage(authored),
      contentHash: await sha256(page.body),
      chunks: this.chunksOf(page),
      keepChunksIfUnchanged: true,
    });
  }

  async deletePage(id: string): Promise<boolean> {
    assertWikiPageId(id);
    return (await this.pages.deletePageRows(this.scopeId, id)).pages > 0;
  }

  /**
   * The pages' chunks are filed with each write, so a plain call files nothing and lists every page as skipped. With
   * `force`, each page's chunks are filed again from its stored row; a page whose row is gone or does not parse is
   * listed as skipped.
   */
  async index(opts?: { force?: boolean }): Promise<IndexResult> {
    const result: IndexResult = { indexed: [], skipped: [], removed: [] };
    const rows = await this.pages.listPageRows(this.scopeId);
    if (!opts?.force) {
      result.skipped.push(...rows.map(({ pageId }) => pageId));
      return result;
    }
    for (const row of rows) {
      const written = await this.pages.reindexPageRow(this.scopeId, row.pageId, (content) => {
        const page = this.parse(row.pageId, content);
        return page ? this.chunksOf(page) : null;
      });
      if (!written) {
        result.skipped.push(row.pageId);
        continue;
      }
      result.indexed.push(row.pageId);
      result.removed.push(...written.removed);
    }
    return result;
  }

  private chunksOf(page: WikiPage): PageChunk[] {
    return this.chunk(page.body).map(({ text }) => ({
      text,
      type: page.type === 'log' ? 'episodic' : 'semantic',
      entities: page.links,
    }));
  }

  private parse(id: string, content: string): WikiPage | null {
    try {
      return parsePage(id, content);
    } catch (error) {
      memoryLog.warn('memory.wiki_step_skipped', { step: 'page_parse', ...errorFields(error) });
      return null;
    }
  }
}
