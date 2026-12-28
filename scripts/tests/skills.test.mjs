import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function frontmatter(skill) {
  const file = fileURLToPath(new URL(`../../skills/${skill}/SKILL.md`, import.meta.url));
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n---\n')[0];
}

test('o Claude pode chamar /deliver e /prd, e só a pedido da pessoa', () => {
  for (const skill of ['deliver', 'prd']) {
    const head = frontmatter(skill);
    assert.doesNotMatch(head, /disable-model-invocation/, skill);
    assert.match(head, /description: .*nunca por iniciativa própria/, skill);
  }
});

test('/setup e /release só rodam digitados', () => {
  for (const skill of ['setup', 'release']) assert.match(frontmatter(skill), /^disable-model-invocation: true$/m, skill);
});
