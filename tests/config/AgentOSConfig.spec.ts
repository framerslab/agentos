import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAgentOSConfig, createTestAgentOSConfig } from '../../src/core/config/AgentOSConfig';

describe('AgentOSConfig factory helpers', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('passes runtime tools and externalTools through createAgentOSConfig()', async () => {
    vi.stubEnv('DATABASE_URL', 'file:./test.db');

    const tools = new Map([
      [
        'open_profile',
        {
          description: 'Load a saved profile record by ID.',
          inputSchema: {
            type: 'object',
            properties: {
              profileId: { type: 'string' },
            },
            required: ['profileId'],
          },
          execute: async () => ({
            success: true,
            output: { profile: { id: 'profile-1' } },
          }),
        },
      ],
    ]);

    const externalTools = {
      refresh_cache: async () => ({
        success: true,
        output: { refreshed: true },
      }),
    };

    const config = await createAgentOSConfig({
      tools,
      externalTools,
    });
    expect(config.tools).toBe(tools);
    expect(config.externalTools).toBe(externalTools);
    expect(process.env.DATABASE_URL).toBe('file:./test.db');
    expect(config.prisma).toBeUndefined();
  });

  it('forwards runtime tools through createTestAgentOSConfig()', async () => {
    vi.stubEnv('DATABASE_URL', undefined);
    const tools = [
      {
        name: 'open_profile',
        description: 'Load a saved profile record by ID.',
        inputSchema: {
          type: 'object',
          properties: {
            profileId: { type: 'string' },
          },
          required: ['profileId'],
        },
      },
    ];

    const config = await createTestAgentOSConfig({ tools });
    expect(config.tools).toBe(tools);
    expect(process.env.DATABASE_URL).toBeUndefined();
  });
});
