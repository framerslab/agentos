import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { KeyValueStore } from '@framers/sql-storage-adapter/kv';
import { errorFields } from '../../../../core/logging/events.js';
import { createLogger } from '../../../../core/logging/loggerFactory.js';

const DEFAULT_TEMPLATE = `# Working Memory

## User Profile
- **Name**:
- **Preferences**:

## Current Context
- **Active Topics**:
- **Recent Requests**:

## Notes
`;

export interface WriteResult {
  success: boolean;
  truncated: boolean;
  tokensUsed: number;
  error?: string;
}

type WorkingMemoryResult<Backend, Result> = Backend extends string ? Result : Promise<Result>;

type WorkingMemoryStorage = { filePath: string } | { store: KeyValueStore; key: string };

/** Persistent Markdown working memory backed by a key-value store or a local file. */
export class MarkdownWorkingMemory<Backend extends string | KeyValueStore = string> {
  private readonly storage: WorkingMemoryStorage;
  private readonly template: string;
  private readonly maxTokens: number;

  /** @deprecated Use a key-value store and key for persistence. */
  constructor(filePath: Backend & string, template?: string, maxTokens?: number);
  /**
   * Opens the Markdown value at key, using the template when the key is absent.
   * `Backend` is inferred as the store's own type, so a value typed as the
   * `KeyValueStore` interface needs no type argument; `object` rejects a path.
   */
  constructor(store: Backend & object, key: string, maxTokens?: number, template?: string);
  constructor(backend: Backend, templateOrKey?: string, maxTokens = 2000, template = DEFAULT_TEMPLATE) {
    if (typeof backend === 'string') {
      this.storage = { filePath: backend };
      this.template = templateOrKey ?? DEFAULT_TEMPLATE;
    } else {
      if (templateOrKey === undefined) throw new TypeError('Working memory requires a key.');
      this.storage = { store: backend, key: templateOrKey };
      this.template = template;
    }
    this.maxTokens = maxTokens;
  }

  /** Creates the legacy file with the template. A missing store key reads as the template. */
  ensureFile(): void {
    if (!('filePath' in this.storage)) return;
    const { filePath } = this.storage;
    if (existsSync(filePath)) return;
    const dir = dirname(filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, this.template, 'utf8');
  }

  /** Reads the Markdown. A missing legacy file returns an empty string. */
  read(): WorkingMemoryResult<Backend, string>;
  read(): string | Promise<string> {
    if ('store' in this.storage) {
      return this.storage.store.get(this.storage.key).then((value) => {
        if (value === undefined) return this.template;
        if (typeof value !== 'string') throw new TypeError('Working memory expects a Markdown string.');
        return value;
      });
    }
    if (!existsSync(this.storage.filePath)) return '';
    try {
      return readFileSync(this.storage.filePath, 'utf8');
    } catch {
      return '';
    }
  }

  /** Replaces the Markdown, truncating when the estimated token count exceeds maxTokens. */
  write(content: string): WorkingMemoryResult<Backend, WriteResult>;
  write(content: string): WriteResult | Promise<WriteResult> {
    const truncated = this.estimateTokenCount(content) > this.maxTokens;
    if (truncated) {
      content = content.slice(0, this.maxTokens * 4) + '\n\n<!-- truncated: exceeded token limit -->';
    }
    const result = { success: true, truncated, tokensUsed: this.estimateTokenCount(content) };
    if ('store' in this.storage) {
      return this.storage.store.set(this.storage.key, content).then(
        () => result,
        (error: unknown) => {
          createLogger('MarkdownWorkingMemory').warn('Could not save working memory.', errorFields(error));
          return { success: false, truncated: false, tokensUsed: 0, error: 'Could not save working memory.' };
        },
      );
    }
    try {
      const dir = dirname(this.storage.filePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(this.storage.filePath, content, 'utf8');
      return result;
    } catch (err: any) {
      return { success: false, truncated: false, tokensUsed: 0, error: err?.message };
    }
  }

  /** Copies a Markdown file into working memory, applying the normal token limit. */
  async importMarkdown(filePath: string): Promise<WriteResult> {
    return Promise.resolve<WriteResult>(this.write(await readFile(filePath, 'utf8')));
  }

  /** Writes a copy of the current Markdown to a new file. */
  async exportMarkdown(filePath: string): Promise<void> {
    const content = 'filePath' in this.storage
      ? await readFile(this.storage.filePath, 'utf8')
      : await this.read();
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' });
  }

  /** Estimates token count using the supplied Markdown or the current stored value. */
  estimateTokens(): WorkingMemoryResult<Backend, number>;
  estimateTokens(content: string): number;
  estimateTokens(content?: string): number | Promise<number> {
    const text = content ?? this.read();
    return typeof text === 'string' ? this.estimateTokenCount(text) : text.then((value) => this.estimateTokenCount(value));
  }

  private estimateTokenCount(text: string): number {
    return Math.ceil(text.length / 4);
  }

  /** Returns the path of a file-backed instance. */
  getFilePath(): Backend extends string ? string : undefined;
  getFilePath(): string | undefined {
    return 'filePath' in this.storage ? this.storage.filePath : undefined;
  }
}
