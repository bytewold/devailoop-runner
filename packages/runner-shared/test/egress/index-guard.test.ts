import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// @devailoop/core re-exports the main index and the web app imports core: nothing in it may use Node's network modules.
describe('the main index', () => {
  it('does not reach the egress modules or Node networking', () => {
    const src = join(__dirname, '../../src');
    const files = readdirSync(src).filter((name) => name.endsWith('.ts'));
    for (const file of files) {
      const text = readFileSync(join(src, file), 'utf8');
      expect(text, file).not.toMatch(/from '(node:(net|http|https|dns|dns\/promises|tls)|\.\/egress[^']*)'/);
    }
  });
});
