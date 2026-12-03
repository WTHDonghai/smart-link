import { describe, expect, it } from 'vitest';
import { shouldUploadRelease, skipReleaseUploadKey } from '../../scripts/releaseUploadPolicy.mjs';

describe('release upload policy', () => {
  it('publishes artifacts after a distributable build', () => {
    expect(shouldUploadRelease(['--win', '--x64'], {})).toBe(true);
  });

  it('never publishes a --dir build: it has no latest.yml and is not an update feed', () => {
    expect(shouldUploadRelease(['--win', '--x64', '--dir'], {})).toBe(false);
  });

  it('skips publishing when the release upload opt-out is set', () => {
    expect(shouldUploadRelease(['--win', '--x64'], { [skipReleaseUploadKey]: '1' })).toBe(false);
  });

  it('treats any value other than exactly "1" as no opt-out', () => {
    expect(shouldUploadRelease(['--win', '--x64'], { [skipReleaseUploadKey]: 'true' })).toBe(true);
    expect(shouldUploadRelease(['--win', '--x64'], { [skipReleaseUploadKey]: '' })).toBe(true);
  });
});
