import type { Memory } from './facade/Memory.js';
import type { SubjectPages } from './forgetUserMemory.js';

type Page = Awaited<ReturnType<SubjectPages['listPages']>>[number];

type PageSelection =
  | { pages?: undefined; store: SubjectPages }
  | { pages: readonly Page[]; store: Pick<SubjectPages, 'deletePage'> };

/**
 * Deletes whole pages that cite a trace being removed. Unless the caller opts out, the next compile reads
 * the other sources by id. Name them before deleting the page so a failed write leaves them on the page.
 * A caller that handles failures can keep going with the next page.
 */
export async function deletePagesBuiltFrom(input: PageSelection & {
  memory: Memory;
  scopeId: string;
  gone: ReadonlySet<string>;
  rebuild?: boolean;
  onPage?: (page: Page) => void;
  onDeleted?: (page: Page) => void;
  onFailure?: (page: Page, error: unknown) => void;
}): Promise<void> {
  const { memory, scopeId, gone, rebuild = true } = input;
  const pages = input.pages === undefined ? await input.store.listPages() : input.pages;
  for (const page of pages) {
    if (!page.sources.some((id) => gone.has(id))) continue;
    try {
      input.onPage?.(page);
      if (rebuild) await memory.addRebuildSources(scopeId, page.sources.filter((id) => !gone.has(id)));
      // False for a page that no longer lists them: it was written again since it was read.
      if ((await input.store.deletePage(page.id, { listing: gone, rebuild })) !== false) input.onDeleted?.(page);
    } catch (error) {
      if (!input.onFailure) throw error;
      input.onFailure(page, error);
    }
  }
}
