import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkIntegrationClosingKeyword,
  findClosingKeywords,
} from '../check-integration-closing-keyword.mjs';

// paperclip#450: closing keywords close the issue on merge, before the gates.

for (const body of [
  'Closes #435',
  'closes #1',
  'closed #2',
  'Close #3',
  'Fixes #421',
  'fix #4',
  'fixed #5',
  'Resolves #6',
  'resolve #7',
  'resolved #8',
  'Fixes: #9',
  'Closes ControleOnline/paperclip#435',
  'Fixes https://github.com/ControleOnline/paperclip/issues/435',
  'Resumo\n\nEste PR corrige o bug.\n\nCloses #441\n',
]) {
  test(`fails on ${JSON.stringify(body)}`, () => {
    const result = checkIntegrationClosingKeyword(body, 'fix: something');
    assert.equal(result.passed, false);
    assert.match(result.failures[0], /Refs #N/);
  });
}

test('fails when the closing keyword is in the title', () => {
  assert.equal(checkIntegrationClosingKeyword('Refs #450', 'fix: thing (closes #450)').passed, false);
});

for (const body of [
  'Refs #450',
  'refs #450',
  'See #450',
  'Relates to https://github.com/ControleOnline/paperclip/issues/450',
  'Fixes the closing-keyword bug described in the issue (Refs #450)',
  'prefixes #12',
  'suffixes #12',
  'unresolved #12',
  '',
]) {
  test(`passes on ${JSON.stringify(body)}`, () => {
    assert.equal(checkIntegrationClosingKeyword(body, 'fix: something').passed, true);
  });
}

test('ignores closing keywords inside HTML comments (PR template examples)', () => {
  assert.equal(checkIntegrationClosingKeyword('<!-- Fixes: #123 -->\nRefs #450', 'fix: x').passed, true);
});

test('findClosingKeywords returns every offending match', () => {
  assert.deepEqual(findClosingKeywords('Closes #1 and fixes #2; refs #3'), ['Closes #1', 'fixes #2']);
});
