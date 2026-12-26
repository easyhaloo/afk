import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Manus-style restraint: radius, weight and size come from a fixed scale defined once in console.css.
const stylesheets = [
  ...readdirSync(new URL('./', import.meta.url)).filter(name => name.endsWith('.css')).map(name => `./${name}`),
  ...readdirSync(new URL('./cards/', import.meta.url)).filter(name => name.endsWith('.css')).map(name => `./cards/${name}`),
].map(path => ({ path, css: readFileSync(new URL(path, import.meta.url), 'utf8') }));

const offScale = (pattern: RegExp, allowed: string[] = []) => stylesheets.flatMap(({ path, css }) =>
  [...css.matchAll(pattern)].map(match => match[0]).filter(value => !allowed.some(token => value.includes(token))).map(value => `${path}: ${value}`));

describe('console design tokens', () => {
  it('defines the scale tokens once on :root with the shared font stack', () => {
    const css = readFileSync(new URL('./console.css', import.meta.url), 'utf8');
    for (const token of ['--r-xs', '--r-sm', '--r-md', '--r-lg', '--r-xl', '--r-pill', '--fw-regular', '--fw-medium', '--fw-semibold', '--fs-xs', '--fs-sm', '--fs-md', '--fs-base', '--fs-lg', '--fs-xl', '--font-sans']) {
      expect(css.match(new RegExp(`${token}:`, 'g'))).toHaveLength(1);
    }
    expect(css).toContain('--terminal-bg: light-dark(');
    expect(css).toContain('--brand: light-dark(#34322d, #f0eee9);');
  });

  it('uses scale tokens instead of ad-hoc single-value radius, weight and size literals', () => {
    // 2px (progress bars) and 50% (dots) are intentional shapes, not scale steps.
    expect(offScale(/border-radius:\s*\d+(?:\.\d+)?px\s*(?=[;}!])/g, ['2px'])).toEqual([]);
    expect(offScale(/font-weight:\s*\d{3}\b/g)).toEqual([]);
    expect(offScale(/font-size:\s*\d+(?:\.\d+)?px\s*(?=[;}!])/g, ['22px'])).toEqual([]);
  });

  it('keeps decorative colour out of execution mode, issue links and the terminal', () => {
    const console = readFileSync(new URL('./console.css', import.meta.url), 'utf8');
    const run = readFileSync(new URL('./run.css', import.meta.url), 'utf8');
    expect(console).not.toContain(".afk-execution-mode[data-mode='hitl']");
    expect(console).toContain(".afk-execution-mode[data-eligible='false']");
    expect(console).not.toContain(".afk-issue-link[data-kind='merge']");
    expect(console).not.toContain('#67558d');
    expect(run).toContain('.afk-terminal { background: var(--terminal-bg); color: var(--terminal-fg);');
    expect(run).not.toContain('system-ui');
  });
});
