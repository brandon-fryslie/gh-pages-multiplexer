// [LAW:single-enforcer] Ref sanitization is the single enforcement point for slot names: a slot name is
//   a string sanitizeRef maps to itself, so it is filesystem-safe (T-01-01) and URL-safe by construction.
// [LAW:dataflow-not-control-flow] resolveContext always runs the same steps; basePath variability lives in the data (config + cname flag).
import picomatch from 'picomatch';
import type { DeployConfig, DeploymentContext } from './types.js';
import { ROOT_ENTRIES } from './root-entries.js';

// Everything a slot name may not contain. What remains (RFC 3986 unreserved characters plus `@` and `+`)
// is a URL path segment as written: it needs no percent-encoding, no escaping in HTML, XML or JS
// strings, and means nothing to String.prototype.replace, so every output path writes a slot raw.
const NON_SLOT_CHARS = /[^A-Za-z0-9._~@+-]/gu;

// Root entry names folded to lower case: on a case-insensitive filesystem `CNAME` and `cname` are one entry.
const ROOT_ENTRY_NAMES = new Set(Object.values(ROOT_ENTRIES).map((name) => name.toLowerCase()));

/**
 * `~XX` for each UTF-8 byte of `char`: percent-encoding with `~` as the escape character, so the
 * escape is itself made of slot characters and a ref loses nothing (`v1#rc` -> `v1~23rc`,
 * `日` -> `~E6~97~A5`). Git refs cannot contain `~`, so an escape never reads as characters a ref wrote literally.
 */
function escapeSlotChar(char: string): string {
  return [...new TextEncoder().encode(char)].map((byte) => `~${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('');
}

/**
 * The short name of a git ref: the branch or tag name with its well-known prefix stripped
 * (`refs/heads/feature/auth` -> `feature/auth`), and a PR merge ref named `pr-<N>`. Any other ref
 * passes through whole. ref-patterns match this name, and the slot is sanitized from it.
 * One anchored match strips one prefix: a branch named `refs/pull/5/merge` stays that name rather than
 * becoming `pr-5` and landing in PR #5's slot.
 */
export function refName(ref: string): string {
  return ref.replace(
    /^refs\/(?:(?:heads|tags)\/(.+)|pull\/(\d+)\/merge)$/s,
    (_, name: string | undefined, pr: string) => name ?? `pr-${pr}`
  );
}

/**
 * The pull request number of a PR preview slot (`pr-42` -> 42), or null for any other slot. refName
 * names every PR merge ref this way, so this is the one place that says which slots are PR previews.
 */
export function prNumberOfSlot(slot: string): number | null {
  const match = /^pr-(\d+)$/.exec(slot);
  return match ? Number(match[1]) : null;
}

export function isPrSlot(slot: string): boolean {
  return prNumberOfSlot(slot) !== null;
}

/**
 * Sanitize a git ref into a slot name: a single path segment that is safe as a directory name and as
 * a URL, and never the name of a root entry the action owns. Implements D-04/D-06 and mitigates
 * T-01-01 (path traversal via ref name). Idempotent: a slot name sanitizes to itself.
 */
export function sanitizeRef(ref: string): string {
  // Remove control characters and null bytes entirely.
  // eslint-disable-next-line no-control-regex
  const noControl = refName(ref).replace(/[\x00-\x1f\x7f]/g, '');

  // Split into segments, drop any `..` segments (path traversal defense), then rejoin with hyphens.
  const segments = noControl.split('/').filter((seg) => seg !== '..' && seg.length > 0);
  const joined = segments.join('-');

  // Escape every other non-slot character. A leading dot would make a hidden or relative (`.`)
  // directory, so leading dots go with leading hyphens.
  const safe = joined
    .replace(NON_SLOT_CHARS, escapeSlotChar)
    .replace(/-+/g, '-')
    .replace(/^[-.]+|-$/g, '');

  if (safe.length === 0) {
    throw new Error(`Ref "${ref}" sanitized to an empty string`);
  }
  // A name the action owns at the root has its first character escaped (`_versions` -> `~5Fversions`),
  // so the slot directory sits beside the root entry instead of on it.
  return ROOT_ENTRY_NAMES.has(safe.toLowerCase()) ? escapeSlotChar(safe[0]) + safe.slice(1) : safe;
}

/**
 * Test a ref name against a list of picomatch globs. Empty list matches everything. `*` stops at `/`
 * and `**` crosses it, so `feature/*` matches `feature/auth` but not `feature/auth/oauth`.
 */
export function matchesPatterns(name: string, patterns: string[]): boolean {
  if (patterns.length === 0) return true;
  return patterns.some((p) => picomatch.isMatch(name, p));
}

/**
 * Derive a DeploymentContext from config. Throws if the ref fails pattern filtering.
 * `cname` indicates a custom domain is configured on the gh-pages branch (Pitfall 6).
 */
export function resolveContext(config: DeployConfig, cname = false): DeploymentContext {
  // [LAW:dataflow-not-control-flow] version is data: when present, it IS the slot; when absent,
  //   the slot is derived from ref. sanitizeRef() is applied unconditionally to whichever input
  //   wins, because path-safety is an invariant we enforce regardless of the source (T-01-01).
  // Ref-pattern filtering is also data-driven: it exists to stop accidental deploys from the
  //   wrong ref. An explicit version is an explicit decision to deploy, so filtering is bypassed
  //   by encoding "explicit version deploys always match" in the match input.
  const hasExplicitVersion = config.version.length > 0;
  const versionName = hasExplicitVersion ? config.version : config.ref;
  const versionSlot = sanitizeRef(versionName);

  // Patterns match the ref name the user wrote them against, never the slot: sanitizing turns
  //   `feature/auth` into `feature-auth` and `_versions` into `~5Fversions`, which no ref glob names.
  const name = refName(config.ref);
  if (!hasExplicitVersion && !matchesPatterns(name, config.refPatterns)) {
    throw new Error(
      `Ref ${config.ref} (name ${name}) does not match any deployment pattern: ${config.refPatterns.join(', ')}. ` +
        'Patterns match the branch or tag name, or pr-<number>; `*` stops at `/` and `**` crosses it.'
    );
  }

  const repoName = config.repo.includes('/') ? config.repo.split('/')[1] : config.repo;
  const isUserSite = /\.github\.io$/i.test(repoName);

  let basePath: string;
  if (config.basePathPrefix && config.basePathPrefix.length > 0) {
    basePath = `/${config.basePathPrefix}/${versionSlot}/`;
  } else if (isUserSite || cname) {
    basePath = `/${versionSlot}/`;
  } else {
    basePath = `/${repoName}/${versionSlot}/`;
  }
  // Normalize leading/trailing slashes and collapse duplicates.
  basePath = ('/' + basePath.replace(/^\/+|\/+$/g, '') + '/').replace(/\/+/g, '/');

  return {
    versionSlot,
    versionName,
    originalRef: config.ref,
    sha: process.env.GITHUB_SHA ?? '',
    timestamp: new Date().toISOString(),
    basePath,
  };
}
