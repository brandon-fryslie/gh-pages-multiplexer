import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readManifest, updateManifest, removeVersions, renameUnsafeSlots, writeManifest, expiredPrSlots } from '../src/manifest-manager.js';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Manifest, ManifestEntry } from '../src/types.js';

let workdir: string;

beforeEach(async () => {
  workdir = await mkdtemp(path.join(tmpdir(), 'mnfst-'));
});
afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

const entry = (version: string, ts = '2026-04-06T00:00:00Z'): ManifestEntry => ({
  version,
  ref: `refs/tags/${version}`,
  sha: 'abc',
  timestamp: ts,
});

describe('readManifest', () => {
  it('returns empty manifest when file missing', async () => {
    const m = await readManifest(workdir);
    expect(m).toEqual({ schema: 2, versions: [] });
  });

  it('parses existing valid JSON', async () => {
    const existing: Manifest = { schema: 1, versions: [entry('v1')] };
    await writeFile(path.join(workdir, 'versions.json'), JSON.stringify(existing));
    const m = await readManifest(workdir);
    expect(m.versions).toHaveLength(1);
    expect(m.versions[0].version).toBe('v1');
  });

  it('throws on invalid schema', async () => {
    await writeFile(path.join(workdir, 'versions.json'), JSON.stringify({ schema: 99, versions: [] }));
    await expect(readManifest(workdir)).rejects.toThrow();
  });
});

describe('expiredPrSlots', () => {
  const now = '2026-04-06T00:00:00.000Z';

  it('names the PR slots last deployed more than 30 days before now', () => {
    const m: Manifest = {
      schema: 2,
      versions: [
        entry('pr-1', '2026-04-05T23:59:59Z'),
        entry('pr-2', '2026-03-07T00:00:00Z'), // exactly 30 days: kept
        entry('pr-3', '2026-03-06T23:59:59Z'),
        entry('pr-4', '2025-01-01T00:00:00Z'),
      ],
    };
    expect(expiredPrSlots(m, now)).toEqual(['pr-3', 'pr-4']);
  });

  it('never names a branch or tag slot, however old', () => {
    const m: Manifest = { schema: 2, versions: [entry('main', '2020-01-01T00:00:00Z'), entry('v1.0.0', '2020-01-01T00:00:00Z'), entry('pr-x', '2020-01-01T00:00:00Z')] };
    expect(expiredPrSlots(m, now)).toEqual([]);
  });

  it('keeps a PR slot whose deploy time cannot be read', () => {
    expect(expiredPrSlots({ schema: 2, versions: [entry('pr-1', 'not a time')] }, now)).toEqual([]);
  });
});

describe('updateManifest', () => {
  it('prepends new entry (newest first)', () => {
    const m: Manifest = { schema: 1, versions: [entry('v1')] };
    const updated = updateManifest(m, entry('v2'));
    expect(updated.versions[0].version).toBe('v2');
    expect(updated.versions[1].version).toBe('v1');
  });

  it('replaces existing entry with same version (idempotent)', () => {
    const m: Manifest = { schema: 1, versions: [entry('v1', '2026-01-01T00:00:00Z')] };
    const updated = updateManifest(m, entry('v1', '2026-04-06T00:00:00Z'));
    expect(updated.versions).toHaveLength(1);
    expect(updated.versions[0].timestamp).toBe('2026-04-06T00:00:00Z');
  });

  it('does not mutate input manifest', () => {
    const m: Manifest = { schema: 1, versions: [entry('v1')] };
    const snapshot = JSON.stringify(m);
    updateManifest(m, entry('v2'));
    expect(JSON.stringify(m)).toBe(snapshot);
  });

  it('always emits schema: 2', () => {
    const m: Manifest = { schema: 1, versions: [] };
    expect(updateManifest(m, entry('v1')).schema).toBe(2);
  });

  it('preserves commits[] on the inserted entry', () => {
    const m: Manifest = { schema: 2, versions: [] };
    const withCommits: ManifestEntry = {
      ...entry('v1'),
      commits: [
        { sha: 'c1', author_name: 'a', author_email: 'a@x', message: 'm', timestamp: '2026-04-06T00:00:00Z' },
      ],
    };
    const updated = updateManifest(m, withCommits);
    expect(updated.schema).toBe(2);
    expect(updated.versions[0].commits).toHaveLength(1);
    expect(updated.versions[0].commits?.[0].sha).toBe('c1');
  });

  it('accepts schema 2 on read', async () => {
    await writeFile(
      path.join(workdir, 'versions.json'),
      JSON.stringify({ schema: 2, versions: [entry('v1')] }),
    );
    const m = await readManifest(workdir);
    expect(m.schema).toBe(2);
  });
});

describe('removeVersions', () => {
  it('removes specified versions from manifest', () => {
    const m: Manifest = { schema: 2, versions: [entry('pr-42'), entry('v1'), entry('pr-7')] };
    const result = removeVersions(m, ['pr-42', 'pr-7']);
    expect(result.versions).toHaveLength(1);
    expect(result.versions[0].version).toBe('v1');
  });

  it('returns manifest unchanged when removal list is empty', () => {
    const m: Manifest = { schema: 2, versions: [entry('pr-42'), entry('v1')] };
    const result = removeVersions(m, []);
    expect(result.versions).toHaveLength(2);
    expect(result.versions).toEqual(m.versions);
  });

  it('handles removing non-existent versions gracefully', () => {
    const m: Manifest = { schema: 2, versions: [entry('v1')] };
    const result = removeVersions(m, ['pr-99']);
    expect(result.versions).toHaveLength(1);
    expect(result.versions[0].version).toBe('v1');
  });

  it('does not mutate input manifest', () => {
    const m: Manifest = { schema: 2, versions: [entry('pr-42'), entry('v1')] };
    const snapshot = JSON.stringify(m);
    removeVersions(m, ['pr-42']);
    expect(JSON.stringify(m)).toBe(snapshot);
  });

  it('always emits schema: 2', () => {
    const m: Manifest = { schema: 1, versions: [entry('pr-1')] };
    expect(removeVersions(m, ['pr-1']).schema).toBe(2);
  });
});

describe('writeManifest', () => {
  it('writes formatted JSON', async () => {
    const m: Manifest = { schema: 1, versions: [entry('v1')] };
    await writeManifest(workdir, m);
    const content = await readFile(path.join(workdir, 'versions.json'), 'utf8');
    expect(content).toContain('\n  '); // 2-space indented
    expect(JSON.parse(content)).toEqual(m);
  });
});

describe('renameUnsafeSlots', () => {
  it('returns a manifest of slot names as is, with no renames', () => {
    const manifest: Manifest = { schema: 2, versions: [entry('v2.0.0'), entry('pr-3')] };
    expect(renameUnsafeSlots(manifest)).toEqual({ manifest, renames: [] });
  });

  it('renames slots that predate the slot-name rule in place, keeping every other field', () => {
    const legacy = { ...entry('v1#rc'), ref: 'refs/tags/v1#rc', sha: 'def' };
    const { manifest, renames } = renameUnsafeSlots({ schema: 1, versions: [entry('v2.0.0'), legacy] });
    expect(renames).toEqual([{ from: 'v1#rc', to: 'v1~23rc' }]);
    expect(manifest).toEqual({ schema: 1, versions: [entry('v2.0.0'), { ...legacy, version: 'v1~23rc' }] });
  });

  it('renames a slot deployed onto a root entry the action owns', () => {
    const { renames } = renameUnsafeSlots({ schema: 2, versions: [entry('v2.0.0'), entry('_versions')] });
    expect(renames).toEqual([{ from: '_versions', to: '~5Fversions' }]);
  });

  it('throws naming both slots when a rename lands on a slot another entry holds', () => {
    expect(() => renameUnsafeSlots({ schema: 2, versions: [entry('v1~23rc'), entry('v1#rc')] })).toThrow(
      /"v1~23rc" and "v1#rc" both become slot "v1~23rc"/,
    );
  });
});
