import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openBrowser } from '../utils.js';

const { platform, execFile } = vi.hoisted(() => ({
  platform: vi.fn(),
  execFile: vi.fn((_file: string, _args: string[], _options: object, done: (err: Error | null) => void) => done(null)),
}));
vi.mock('node:os', () => ({ platform }));
vi.mock('node:child_process', () => ({ execFile }));

describe('openBrowser', () => {
  beforeEach(() => { execFile.mockClear(); });

  it.each([
    { os: 'darwin', file: 'open', prefix: [] },
    { os: 'linux', file: 'xdg-open', prefix: [] },
    { os: 'win32', file: 'rundll32', prefix: ['url.dll,FileProtocolHandler'] },
  ])('passes the address as one argument on $os', async ({ os, file, prefix }) => {
    platform.mockReturnValue(os);
    const url = 'https://example.org/sign-in?name=a "label"&next=/home';
    await expect(openBrowser(url)).resolves.toBe(true);
    expect(execFile).toHaveBeenCalledWith(file, [...prefix, url], { timeout: 5000 }, expect.any(Function));
  });

  it.each(['file:///example', 'mailto:example@example.org', 'javascript:void(0)', 'https://', 'relative'])(
    'declines %s before starting a program', async (url) => {
      await expect(openBrowser(url)).resolves.toBe(false);
      expect(execFile).not.toHaveBeenCalled();
    },
  );

  it('reports a failed launch for an HTTP address', async () => {
    platform.mockReturnValue('linux');
    execFile.mockImplementationOnce((_file, _args, _options, done) => done(new Error('no display')));
    await expect(openBrowser('http://localhost/')).resolves.toBe(false);
    expect(execFile).toHaveBeenCalledOnce();
  });
});
