import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importAgentFromJSON } from '../../src/api/agentExport.js';
import { resetLoggerFactory, setLogger } from '../../src/core/logging/loggerFactory.js';

afterEach(() => {
  vi.restoreAllMocks();
  resetLoggerFactory();
});

describe('wiki memory refusal logging', () => {
  it('logs one listed code when a config import requires supplied protections', () => {
    const userText = 'fixture-content-that-must-stay-out-of-logs';
    const lines: string[] = [];
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    setLogger(pino({ level: 'debug', base: undefined }, { write: (line) => { lines.push(line); } }));
    const document = {
      version: '1.0.0',
      exportedAt: new Date().toISOString(),
      type: 'agent',
      config: { instructions: userText, tombstoneKey: { '<<instance>>': 'WikiTombstoneKey' } },
    };

    expect(() => importAgentFromJSON(JSON.stringify(document))).toThrow(expect.objectContaining({ code: 'WIKI_REQUIRED_VALUE' }));
    const events = lines.map((line) => JSON.parse(line)).filter(({ event }) => event === 'memory.wiki_config_refused');
    expect(events).toEqual([expect.objectContaining({ code: 'WIKI_REQUIRED_VALUE' })]);
    expect(lines.join('\n')).not.toContain(userText);
    for (const consoleMethod of consoles) expect(consoleMethod).not.toHaveBeenCalled();
  });
});
