import { describe, expect, it } from 'vitest';
import {
  defaultBranchCheckoutOf,
  MAX_ENVIRONMENT_LENGTH,
  environmentImageTag,
  environmentProblem,
  isEnvironmentImageOf,
} from '../src';

const godot = [
  'FROM devailoop-agent-base',
  'USER root',
  'RUN apt-get update && apt-get install -y --no-install-recommends unzip',
  'USER agent',
].join('\n');

describe("an Environment's Dockerfile", () => {
  it.each([
    ['the usual form', godot],
    ['comments and blank lines first', `# Godot for the tests\n\n${godot}`],
    ['the latest tag, in any case', 'from devailoop-agent-base:latest\nRUN true'],
    ['a continued instruction', 'FROM devailoop-agent-base\nRUN apt-get update \\\n # a comment\n && true'],
    ['files from another image', 'FROM devailoop-agent-base\nCOPY --from=golang:1.24 /usr/local/go /usr/local/go'],
  ])('accepts %s', (_name, dockerfile) => {
    expect(environmentProblem(dockerfile)).toBeNull();
  });

  it.each([
    ['nothing', ''],
    ['another base', 'FROM ubuntu:24.04'],
    ['an argument before FROM', 'ARG BASE=devailoop-agent-base\nFROM ${BASE}'],
    ['a platform', 'FROM --platform=linux/amd64 devailoop-agent-base'],
    ['a named stage', 'FROM devailoop-agent-base AS tools'],
    ['the base by another tag', 'FROM devailoop-agent-base:old'],
  ])('refuses one that does not start with FROM devailoop-agent-base: %s', (_name, dockerfile) => {
    expect(environmentProblem(dockerfile)).toMatch(/must start with "FROM devailoop-agent-base"/);
  });

  it('refuses a FROM after a line ending in an escaped backslash, which does not continue', () => {
    expect(environmentProblem(`${godot}\nRUN echo \\\\\nFROM ubuntu:24.04`)).toMatch(/only one FROM/);
    expect(environmentProblem(`${godot}\nRUN echo \\\\\\\n  && true`)).toBeNull();
  });
  it('refuses a second FROM, which would make the image something else', () => {
    expect(environmentProblem(`${godot}\nFROM ubuntu:24.04`)).toMatch(/only one FROM/);
    expect(environmentProblem(`${godot}\nRUN true \\\n  && true\n  from ubuntu`)).toMatch(/only one FROM/);
  });

  // Each of these is a second stage, on ubuntu, to BuildKit's parser (checked against v0.35.2).
  it.each([
    ['split over two lines', 'FR\\\nOM ubuntu'],
    ['split with an empty line between, which BuildKit skips', 'FR\\\n\nOM ubuntu'],
    ['split with a space and a tab after the backslash', 'FR\\ \t\r\nOM ubuntu'],
    ['split over lines with more than one carriage return', 'FR\\\r\r\nOM ubuntu'],
    ['after three backslashes, which do not continue', 'RUN echo \\\\\\\nFROM ubuntu'],
    ['after a backslash and a form feed, which do not continue', 'RUN echo \\\f\nFROM ubuntu'],
    ['after a backslash and a no-break space, which do not continue', 'RUN echo \\\u00a0\nFROM ubuntu'],
    ['behind a U+0085, which BuildKit trims', '\u0085FROM ubuntu'],
    ['after a line that only looks like a comment, behind a U+FEFF', 'RUN echo \\\n\ufeff# x\nFROM ubuntu'],
    ['after a heredoc that ends in a line like a comment', 'RUN <<#E\nx \\\n#E\nFROM ubuntu'],
    ['after a heredoc that ends in a backslash', "RUN <<'E\\'\nE\\\nFROM ubuntu"],
    ['split, after a heredoc', 'RUN <<#E\nx \\\n#E\nFR\\\nOM ubuntu'],
    ['after a backslash alone on a line', '\\\nFROM ubuntu'],
    ['behind an em space, which BuildKit trims', '\u2003FROM ubuntu'],
    ['followed by a tab', 'FROM\tubuntu'],
    ['split after its third letter', 'FRO\\\nM ubuntu'],
  ])('refuses a second FROM %s', (_name, rest) => {
    expect(environmentProblem(`${godot}\n${rest}`)).toMatch(/only one FROM/);
  });

  it.each([
    ['a first FROM split over two lines', 'FR\\\nOM devailoop-agent-base\nRUN true'],
    ['"from" in a continued instruction', `${godot}\nRUN echo taken \\\n  from here`],
    ['"from" after an empty line in a continued instruction', `${godot}\nRUN echo taken \\\n\n  from here`],
    ['a heredoc', `${godot}\nRUN <<EOF\necho from here\nEOF`],
  ])('accepts %s', (_name, dockerfile) => {
    expect(environmentProblem(dockerfile)).toBeNull();
  });

  it('refuses a line starting with "from" after a "<", which may have opened a heredoc, and says why', () => {
    const problem = environmentProblem(`${godot}\nRUN cat < a \\\n  from b`);
    expect(problem).toMatch(/only one FROM/);
    expect(problem).toMatch(/After a "<", no line may start with "from"/);
  });

  it('does not speak of a "<" when none comes before the second FROM', () => {
    const problem = environmentProblem(`${godot}\n# a < b\nFROM ubuntu\nRUN cat < a`);
    expect(problem).toMatch(/only one FROM/);
    expect(problem).not.toMatch(/After a "<"/);
  });

  it('judges a long hostile Dockerfile quickly', () => {
    const chain = `${godot}\nRUN <\n${'F\\\n'.repeat(5)}${'\\\n'.repeat(30_000)}`;
    const returns = `${godot}\n${'\r'.repeat(60_000)}x`;
    const started = performance.now();
    expect(environmentProblem(chain)).toBeNull();
    expect(environmentProblem(returns)).toBeNull();
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('refuses a directive hidden behind a U+0085, which BuildKit trims', () => {
    expect(environmentProblem(`#\u0085syntax=attacker/frontend\n${godot}`)).toMatch(/parser directive/);
    expect(environmentProblem(`#\u0085escape=\`\n${godot}\nFR\`\nOM ubuntu`)).toMatch(/parser directive/);
    expect(environmentProblem(`\u0085# syntax=attacker/frontend\n${godot}`)).toMatch(/parser directive/);
  });

  it('refuses a parser directive, such as a BuildKit frontend of its own choosing', () => {
    expect(environmentProblem(`# syntax=docker/dockerfile:1\n${godot}`)).toMatch(/parser directive/);
    expect(environmentProblem(`#escape=\`\n${godot}`)).toMatch(/parser directive/);
  });

  it('refuses a directive that BuildKit finds after a shebang line or on a later comment line', () => {
    expect(environmentProblem(`#!/bin/sh\n# syntax=attacker/frontend:latest\n${godot}`)).toMatch(/"#!" line/);
    expect(environmentProblem(`#!/bin/sh\n${godot}`)).toMatch(/"#!" line/);
    expect(environmentProblem(`# a comment\n# syntax=attacker/frontend\n${godot}`)).toMatch(/parser directive/);
    expect(environmentProblem(`\n\n# escape=\`\n${godot}`)).toMatch(/parser directive/);
  });

  it('judges a byte-order mark as BuildKit does', () => {
    expect(environmentProblem(`﻿# syntax=attacker/frontend\n${godot}`)).toMatch(/parser directive/);
    expect(environmentProblem(`﻿#!/bin/sh\n# syntax=attacker/frontend\n${godot}`)).toMatch(/"#!" line/);
    expect(environmentProblem(`﻿# just a comment\n${godot}`)).toBeNull();
  });

  it('accepts an ordinary leading comment and a blank first line', () => {
    expect(environmentProblem(`# Tools for the build\n${godot}`)).toBeNull();
    expect(environmentProblem(`\n${godot}`)).toBeNull();
    expect(environmentProblem(`${godot}\n# syntax=not a directive here`)).toBeNull();
  });

  it('refuses one that is too long', () => {
    expect(environmentProblem(`${godot}\n# ${'x'.repeat(MAX_ENVIRONMENT_LENGTH)}`)).toMatch(/at most 65536 characters/);
  });
});

describe("an Environment's image", () => {
  it('is tagged with the Project id and the hash of the Dockerfile', () => {
    expect(environmentImageTag(42, '0123456789ab')).toBe('devailoop-env-42:0123456789ab');
  });

  it('is recognised only in the exact form the runner gives it, for its own Project', () => {
    expect(isEnvironmentImageOf(42, 'devailoop-env-42:0123456789ab')).toBe(true);
    for (const image of [
      'devailoop-env-43:0123456789ab',
      'devailoop-env-4:0123456789ab',
      'devailoop-env-shop:0123456789ab',
      'devailoop-env-42:candidate-0123456789ab',
      'devailoop-env-42:0123456789AB',
      'devailoop-env-42',
      'evil.example/devailoop-env-42:0123456789ab',
      'devailoop-agent-base',
      'devailoop-env-42:0123456789ab:x',
    ]) {
      expect(isEnvironmentImageOf(42, image), image).toBe(false);
    }
  });
});

describe('defaultBranchCheckoutOf', () => {
  it('ignores trailing slashes of the data directory', () => {
    expect(defaultBranchCheckoutOf('/data/', 'SHOP', 7)).toBe('/data/relevance-checks/SHOP/7');
    expect(defaultBranchCheckoutOf('/data', 'SHOP', 7)).toBe('/data/relevance-checks/SHOP/7');
  });
});
