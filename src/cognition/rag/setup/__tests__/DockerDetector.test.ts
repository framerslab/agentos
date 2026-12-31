import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DockerDetector } from '../DockerDetector.js';

const execFileSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync }));

describe('DockerDetector', () => {
  const name = 'demo "container"';
  const image = 'local/test:latest';
  const options = { stdio: 'pipe', timeout: 5000 };

  beforeEach(() => { execFileSync.mockReset(); });

  it('passes the container name and internal port as separate arguments', () => {
    expect(DockerDetector.isDockerAvailable()).toBe(true);
    execFileSync.mockReturnValueOnce(Buffer.from('true\n'));
    expect(DockerDetector.getContainerState(name)).toBe('running');
    DockerDetector.startContainer(name);
    execFileSync.mockReturnValueOnce(Buffer.from('0.0.0.0:16333\n'));
    expect(DockerDetector.getHostPort(name, 6333)).toBe(16333);

    expect(execFileSync.mock.calls).toEqual([
      ['docker', ['info'], options],
      ['docker', ['inspect', '--format={{.State.Running}}', name], options],
      ['docker', ['start', name], { ...options, timeout: 15000 }],
      ['docker', ['port', name, '6333'], options],
    ]);
  });

  it('keeps each port, mount and environment entry together when starting an image', () => {
    const mount = '/data/"shared files":/data';
    DockerDetector.pullAndRun({
      name, image, ports: ['80:80', '443:443'], volumes: [mount], env: { LABEL: 'a "label"', EMPTY: '' },
    });
    expect(execFileSync.mock.calls).toEqual([
      ['docker', ['pull', image], { ...options, timeout: 120000 }],
      ['docker', [
        'run', '-d', '--name', name, '-p', '80:80', '-p', '443:443', '-v', mount,
        '-e', 'LABEL=a "label"', '-e', 'EMPTY=', image,
      ], { ...options, timeout: 30000 }],
    ]);
  });

  it('reports failed lookups and propagates failures to start or pull', () => {
    const error = new Error('Docker unavailable');
    execFileSync.mockImplementation(() => { throw error; });
    expect(DockerDetector.isDockerAvailable()).toBe(false);
    expect(DockerDetector.getContainerState(name)).toBe('not_found');
    expect(DockerDetector.getHostPort(name, 6333)).toBeNull();
    expect(() => DockerDetector.startContainer(name)).toThrow(error);
    expect(() => DockerDetector.pullAndRun({ name, image, ports: [], volumes: [] })).toThrow(error);
  });

  it('reports a stopped container and an unreadable port', () => {
    execFileSync.mockReturnValueOnce(Buffer.from('false\n')).mockReturnValueOnce(Buffer.from(''));
    expect(DockerDetector.getContainerState(name)).toBe('stopped');
    expect(DockerDetector.getHostPort(name, 6333)).toBeNull();
  });

  it('propagates a run failure after a successful pull without optional flags', () => {
    const error = new Error('Start failed');
    execFileSync.mockReturnValueOnce(Buffer.from('')).mockImplementationOnce(() => { throw error; });
    expect(() => DockerDetector.pullAndRun({ name, image, ports: [], volumes: [] })).toThrow(error);
    expect(execFileSync).toHaveBeenLastCalledWith(
      'docker', ['run', '-d', '--name', name, image], { ...options, timeout: 30000 },
    );
  });
});
