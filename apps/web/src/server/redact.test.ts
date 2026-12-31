import { expect, it } from 'vitest';
import { redact } from './redact.js';

it('strips terminal controls and masks common credentials before display', () => {
  const sample = `\x1b[34mok\x1b[0m https://user:private@example.org/repo\n` +
    `{"password":"private value"} Authorization: Bearer private\n` +
    `glpat-private ghp_private0123456789123456789 api_key='private value'\n` +
    '-----BEGIN OPENSSH PRIVATE KEY-----\nprivate';
  expect(redact(sample)).toContain('ok https://example.org/repo');
  expect(redact(sample)).not.toMatch(/private|\x1b/);
});
