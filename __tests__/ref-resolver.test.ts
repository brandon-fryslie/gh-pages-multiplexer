// [LAW:behavior-not-structure] Tests assert behavior (sanitization outputs, pattern matching, context shape), not implementation details.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { refName, sanitizeRef, matchesPatterns, resolveContext, prNumberOfSlot, isPrSlot } from '../src/ref-resolver.js';
import type { DeployConfig } from '../src/types.js';
import { ROOT_ENTRIES } from '../src/root-entries.js';

const baseConfig = (overrides: Partial<DeployConfig> = {}): DeployConfig => ({
  sourceDir: 'dist',
  targetBranch: 'gh-pages',
  refPatterns: [],
  basePathMode: 'base-tag',
  basePathPrefix: '',
  token: 'x',
  repo: 'owner/my-repo',
  ref: 'refs/heads/main',
  version: '',
  widgetIcon: '',
  widgetLabel: '',
  widgetPosition: '',
  widgetColor: '',
  prBaseRef: '',
  cleanupVersions: [],
  namespaceStorage: false,
  ...overrides,
});

describe('sanitizeRef', () => {
  it('strips refs/tags/ prefix', () => {
    expect(sanitizeRef('refs/tags/v2.1.0')).toBe('v2.1.0');
  });

  it('converts refs/heads/feature/auth to feature-auth', () => {
    expect(sanitizeRef('refs/heads/feature/auth')).toBe('feature-auth');
  });

  it('converts deeply nested heads to hyphenated', () => {
    expect(sanitizeRef('refs/heads/feature/deep/nested')).toBe('feature-deep-nested');
  });

  it('converts refs/pull/42/merge to pr-42', () => {
    expect(sanitizeRef('refs/pull/42/merge')).toBe('pr-42');
  });

  it('returns bare main branch name', () => {
    expect(sanitizeRef('refs/heads/main')).toBe('main');
  });

  it('strips .. path traversal segments', () => {
    // [LAW:single-enforcer] ref sanitization is the single enforcement point for filesystem-safe names (T-01-01).
    const out = sanitizeRef('refs/heads/../etc/passwd');
    expect(out).not.toContain('..');
    expect(out).toBe('etc-passwd');
  });

  it('strips null bytes and control characters', () => {
    const out = sanitizeRef('refs/heads/foo\u0000bar\u0001baz');
    expect(out).not.toContain('\u0000');
    expect(out).not.toContain('\u0001');
    expect(out).toBe('foobarbaz');
  });

  it('never starts or ends with a hyphen', () => {
    const out = sanitizeRef('refs/heads/-weird-');
    expect(out.startsWith('-')).toBe(false);
    expect(out.endsWith('-')).toBe(false);
  });

  it('result never contains a slash', () => {
    expect(sanitizeRef('refs/heads/a/b/c/d')).not.toContain('/');
  });

  it('collapses multiple hyphens', () => {
    expect(sanitizeRef('refs/heads/foo///bar')).toBe('foo-bar');
  });

  it('escapes every character a URL path segment cannot carry raw as ~XX per UTF-8 byte', () => {
    expect(sanitizeRef('refs/tags/v1#rc')).toBe('v1~23rc');
    expect(sanitizeRef('refs/heads/a&b%c d?e')).toBe('a~26b~25c~20d~3Fe');
    expect(sanitizeRef("refs/heads/x$y'z(1)é")).toBe('x~24y~27z~281~29~C3~A9');
  });

  it('keeps a ref made only of non-ASCII characters, distinct from its neighbours', () => {
    expect(sanitizeRef('refs/heads/日本')).toBe('~E6~97~A5~E6~9C~AC');
    expect(sanitizeRef('refs/heads/fix/日本語')).not.toBe(sanitizeRef('refs/heads/fix/中文'));
  });

  it('keeps the URL-safe characters a tag commonly carries', () => {
    expect(sanitizeRef('refs/tags/@scope/pkg@1.2.0+build.5~rc')).toBe('@scope-pkg@1.2.0+build.5~rc');
  });

  it('never starts with a dot, so a slot is never hidden or the current directory', () => {
    expect(sanitizeRef('.well-known')).toBe('well-known');
    expect(() => sanitizeRef('.')).toThrow();
  });

  it('maps a slot name to itself', () => {
    const refs = ['refs/tags/v1#rc', 'refs/heads/feature/a&b', 'refs/pull/7/merge', 'refs/tags/@s/p@1+b', 'refs/heads/-.x-', 'refs/heads/café-日本'];
    for (const ref of refs) {
      const slot = sanitizeRef(ref);
      expect(sanitizeRef(slot)).toBe(slot);
    }
  });

  it('escapes the first character of a root entry the action owns, in any case, so a slot never lands on one', () => {
    for (const name of Object.values(ROOT_ENTRIES).filter((n) => !n.startsWith('.'))) {
      const slot = sanitizeRef(name);
      expect(slot).toMatch(/^~[0-9A-F]{2}/);
      expect(slot.toLowerCase()).not.toBe(name.toLowerCase());
      expect(sanitizeRef(slot)).toBe(slot);
    }
    expect(sanitizeRef('refs/tags/_versions')).toBe('~5Fversions');
    expect(sanitizeRef('Versions.JSON')).toBe('~56ersions.JSON');
    expect(sanitizeRef('cname')).toBe('~63name');
    expect(sanitizeRef('versions')).toBe('versions');
    expect(sanitizeRef('.nojekyll')).toBe('nojekyll');
  });

  it('throws on empty result', () => {
    expect(() => sanitizeRef('refs/heads/---')).toThrow();
  });
});

describe('matchesPatterns', () => {
  it('matches v2.1.0 against v*', () => {
    expect(matchesPatterns('v2.1.0', ['v*'])).toBe(true);
  });

  it('does not match feature-auth against v*', () => {
    expect(matchesPatterns('feature-auth', ['v*'])).toBe(false);
  });

  it('* stops at / and ** crosses it, as in workflow branches: filters', () => {
    expect(matchesPatterns('feature/auth', ['*'])).toBe(false);
    expect(matchesPatterns('feature/auth', ['feature/*'])).toBe(true);
    expect(matchesPatterns('feature/auth/oauth', ['feature/*'])).toBe(false);
    expect(matchesPatterns('feature/auth/oauth', ['**'])).toBe(true);
  });

  it('matches if any pattern matches', () => {
    expect(matchesPatterns('v2.1.0', ['v*', 'release-*'])).toBe(true);
  });

  it('empty patterns matches all', () => {
    expect(matchesPatterns('pr-42', [])).toBe(true);
  });
});

describe('refName', () => {
  it.each([
    ['refs/heads/feature/auth', 'feature/auth'],
    ['refs/tags/v1.2.3', 'v1.2.3'],
    ['refs/tags/_versions', '_versions'],
    ['refs/pull/42/merge', 'pr-42'],
    ['refs/notes/commits', 'refs/notes/commits'],
    ['refs/heads/refs/pull/5/merge', 'refs/pull/5/merge'],
    ['refs/tags/refs/heads/main', 'refs/heads/main'],
  ])('%s -> %s', (ref, name) => {
    expect(refName(ref)).toBe(name);
  });
});

describe('prNumberOfSlot', () => {
  it.each([
    ['pr-42', 42],
    ['pr-0', 0],
    ['pr-', null],
    ['pr-4x', null],
    ['xpr-4', null],
    ['PR-4', null],
    ['main', null],
    ['v1.0.0', null],
  ])('%s -> %s', (slot, number) => {
    expect(prNumberOfSlot(slot)).toBe(number);
    expect(isPrSlot(slot)).toBe(number !== null);
  });

  it('the slot of every PR merge ref is a PR slot', () => {
    expect(prNumberOfSlot(sanitizeRef('refs/pull/1330/merge'))).toBe(1330);
  });
});

describe('resolveContext', () => {
  beforeEach(() => {
    process.env.GITHUB_SHA = 'deadbeef';
  });
  afterEach(() => {
    delete process.env.GITHUB_SHA;
  });

  it('computes versionSlot and basePath for project site', () => {
    const ctx = resolveContext(baseConfig({ ref: 'refs/tags/v2.1.0' }));
    expect(ctx.versionSlot).toBe('v2.1.0');
    expect(ctx.basePath).toBe('/my-repo/v2.1.0/');
    expect(ctx.originalRef).toBe('refs/tags/v2.1.0');
    expect(ctx.sha).toBe('deadbeef');
    expect(ctx.timestamp).toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it('uses basePathPrefix override when provided', () => {
    const ctx = resolveContext(
      baseConfig({ ref: 'refs/tags/v1', basePathPrefix: 'custom-prefix' })
    );
    expect(ctx.basePath).toBe('/custom-prefix/v1/');
  });

  it('user site (*.github.io) computes basePath without repo prefix', () => {
    const ctx = resolveContext(
      baseConfig({ ref: 'refs/tags/v1', repo: 'owner/owner.github.io' })
    );
    expect(ctx.basePath).toBe('/v1/');
  });

  it('custom domain (cname=true) computes basePath without repo prefix', () => {
    const ctx = resolveContext(
      baseConfig({ ref: 'refs/tags/v1' }),
      true
    );
    expect(ctx.basePath).toBe('/v1/');
  });

  it('throws naming the ref name when the ref does not match patterns', () => {
    expect(() =>
      resolveContext(baseConfig({ ref: 'refs/heads/feature/x', refPatterns: ['v*'] }))
    ).toThrow('Ref refs/heads/feature/x (name feature/x) does not match any deployment pattern: v*');
  });

  it.each([
    ['refs/heads/feature/auth', 'feature/*', 'feature-auth'],
    ['refs/tags/_versions', '_*', '~5Fversions'],
    ['refs/pull/7/merge', 'pr-*', 'pr-7'],
    ['refs/tags/v2.1.0', 'v*', 'v2.1.0'],
  ])('ref %s matches pattern %s and deploys to slot %s', (ref, pattern, slot) => {
    expect(resolveContext(baseConfig({ ref, refPatterns: [pattern] })).versionSlot).toBe(slot);
  });

  it('patterns match the ref name, not the sanitized slot', () => {
    expect(() =>
      resolveContext(baseConfig({ ref: 'refs/heads/feature/auth', refPatterns: ['feature-*'] }))
    ).toThrow(/does not match/);
  });

  it('empty patterns deploy every ref', () => {
    const ctx = resolveContext(baseConfig({ ref: 'refs/heads/feature/auth', refPatterns: [] }));
    expect(ctx.versionSlot).toBe('feature-auth');
  });

  it('explicit version overrides ref-derived slot', () => {
    const ctx = resolveContext(
      baseConfig({ ref: 'refs/heads/main', version: 'v1.2.3' })
    );
    expect(ctx.versionSlot).toBe('v1.2.3');
    expect(ctx.basePath).toBe('/my-repo/v1.2.3/');
    expect(ctx.originalRef).toBe('refs/heads/main');
  });

  it('explicit version bypasses ref-pattern filtering', () => {
    // Ref is main, patterns only allow v* — would normally throw.
    // Explicit version short-circuits the filter.
    const ctx = resolveContext(
      baseConfig({
        ref: 'refs/heads/main',
        refPatterns: ['v*'],
        version: 'explicit-slot',
      })
    );
    expect(ctx.versionSlot).toBe('explicit-slot');
  });

  it('explicit version is still sanitized for path safety', () => {
    // Even though the caller claims ownership, path-traversal is a hard invariant.
    const ctx = resolveContext(
      baseConfig({ ref: 'refs/heads/main', version: '../../../etc/passwd' })
    );
    expect(ctx.versionSlot).toBe('etc-passwd');
    expect(ctx.versionSlot).not.toContain('..');
    expect(ctx.versionSlot).not.toContain('/');
  });

  it('a URL-unsafe ref yields a base path that names the slot as written', () => {
    const ctx = resolveContext(baseConfig({ ref: 'refs/tags/v1#rc' }));
    expect(ctx.versionSlot).toBe('v1~23rc');
    expect(ctx.basePath).toBe('/my-repo/v1~23rc/');
  });

  it('empty version field falls back to ref-derived slot', () => {
    const ctx = resolveContext(
      baseConfig({ ref: 'refs/tags/v3.0.0', version: '' })
    );
    expect(ctx.versionSlot).toBe('v3.0.0');
  });
});
