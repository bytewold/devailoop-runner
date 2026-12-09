import { describe, expect, it } from 'vitest';
import { MAX_SITES, normaliseHost, siteListProblem, siteMatches } from '../src/sites';

describe('siteListProblem', () => {
  it('accepts *, names and *.names', () => {
    expect(siteListProblem(['*', 'example.com', '*.docs.example.org', 'EXAMPLE.com.', 'localhost2.dev'])).toBeNull();
    expect(siteListProblem([])).toBeNull();
  });
  it.each([
    [['1.1.1.1']],
    [['127.0.0.1']],
    [['0x7f.1']],
    [['2130706433']],
    [['[::1]']],
    [['*.']],
    [['*.*.com']],
    [['a b.com']],
    [['https://example.com']],
    [['example.com/path']],
    [['example.com:443']],
    [['-a.com']],
    [[42]],
    [['']],
  ])('refuses %j', (list) => {
    expect(siteListProblem(list)).not.toBeNull();
  });
  it('refuses a non-list and a list that is too long', () => {
    expect(siteListProblem('example.com')).not.toBeNull();
    expect(siteListProblem(Array<string>(MAX_SITES + 1).fill('a.com'))).not.toBeNull();
  });
});

describe('siteMatches', () => {
  it('compares as the proxy does', () => {
    expect(normaliseHost(' Example.COM. ')).toBe('example.com');
    expect(siteMatches('*.example.com', 'a.example.com')).toBe(true);
    expect(siteMatches('*.example.com', 'example.com')).toBe(false);
    expect(siteMatches('*.example.com', 'badexample.com')).toBe(false);
    expect(siteMatches('example.com', 'example.com')).toBe(true);
    expect(siteMatches('*', 'x.y')).toBe(true);
  });
});
