import { describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain script with no type declarations.
import * as vendor from '../licences/vendor.mjs';

const page = (body: string) => `<!doctype html><html><head><title>Credits</title></head><body>${body}</body></html>`;

describe('cleanCreditsHtml', () => {
  it('removes scripts, including an unclosed one', () => {
    const out = vendor.cleanCreditsHtml(page('<p>MIT</p><script>alert(1)</script><p>BSD</p><script>evil('));
    expect(out).not.toContain('script');
    expect(out).not.toContain('alert');
    expect(out).toContain('<p>MIT</p><p>BSD</p>');
  });

  it('removes inline event handlers and javascript: URLs but keeps the text', () => {
    const out = vendor.cleanCreditsHtml(
      page('<a href="javascript:alert(1)" onclick="x()" class="a">Licence text</a><div ONLOAD=x>kept</div>'),
    );
    expect(out).toContain('<a class="a">Licence text</a>');
    expect(out).toContain('<div>kept</div>');
    expect(out).not.toMatch(/javascript|onclick|onload/i);
  });

  it('removes frames, objects and embeds with their content', () => {
    const out = vendor.cleanCreditsHtml(
      page('<iframe src="https://x.test"></iframe><object data="a">fallback</object><embed src="b"><p>text</p>'),
    );
    expect(out).not.toMatch(/iframe|object|embed|fallback/);
    expect(out).toContain('<p>text</p>');
  });

  it('removes anything that loads a remote resource', () => {
    const out = vendor.cleanCreditsHtml(
      page(
        '<link rel="stylesheet" href="https://x.test/a.css"><img src="https://x.test/a.png" alt="a"><img src="//x.test/b.png">' +
          '<style>@import url(https://x.test/c.css); p { background: url(https://x.test/d.png) }</style>' +
          '<div style="background:url(http://x.test/e.png)">t</div><meta http-equiv="refresh" content="0;url=http://x.test">',
      ),
    );
    expect(out).not.toContain('x.test');
    expect(out).toContain('<img alt="a">');
    expect(out).toContain('<div>t</div>');
  });

  it('keeps plain links, fragments and inline images', () => {
    const out = vendor.cleanCreditsHtml(
      page('<a href="https://example.org/x">site</a><a href="#top">top</a><img src="data:image/png;base64,AAAA">'),
    );
    expect(out).toContain('href="https://example.org/x"');
    expect(out).toContain('href="#top"');
    expect(out).toContain('data:image/png;base64,AAAA');
  });

  it('fails on a page over the size cap', () => {
    expect(() => vendor.cleanCreditsHtml(page('a'.repeat(33 << 20)))).toThrow(/cap/);
  });
});

describe('screenshot manifest and index', () => {
  const manifest = vendor.screenshotManifest({
    playwrightCore: '1.54.2',
    browserRevision: 'chromium_headless_shell-1181',
    chromiumVersion: '139.0.7258.5',
  });

  it('writes the manifest with its schema version', () => {
    expect(manifest).toEqual({
      schemaVersion: 1,
      playwrightCore: '1.54.2',
      browserRevision: 'chromium_headless_shell-1181',
      chromiumVersion: '139.0.7258.5',
    });
  });

  it('writes a plain-ASCII index with the docker steps', () => {
    const index: string = vendor.renderScreenshotIndex(manifest);
    expect(index).toMatch(/^[\x20-\x7e\n]*$/);
    expect(index).toContain('docker create');
    expect(index).toContain('docker cp "$id":/app/licences ./licences');
    expect(index).toContain('docker rm "$id"');
    expect(index).toContain('139.0.7258.5');
    expect(index).toContain('chromium/credits.html');
  });
});

describe('compareScreenshot', () => {
  const manifest = { playwrightCore: '1.54.2', browserRevision: 'chromium_headless_shell-1181' };

  it('reports nothing when the image matches', () => {
    expect(
      vendor.compareScreenshot(
        { playwrightCore: '1.54.2', browserRevisions: ['chromium_headless_shell-1181'] },
        manifest,
      ),
    ).toEqual([]);
  });

  it('names a different playwright-core version and browser revision', () => {
    const differences: string[] = vendor.compareScreenshot(
      { playwrightCore: '1.55.0', browserRevisions: ['chromium_headless_shell-1190'] },
      manifest,
    );
    expect(differences).toHaveLength(2);
    expect(differences[0]).toContain('1.55.0');
    expect(differences[0]).toContain('1.54.2');
    expect(differences[1]).toContain('chromium_headless_shell-1190');
  });
});
