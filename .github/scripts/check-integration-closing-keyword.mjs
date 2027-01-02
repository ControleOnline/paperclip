#!/usr/bin/env node
/**
 * check-integration-closing-keyword.mjs
 * paperclip#450: a pull request into the integration branch (`controleonline`)
 * must not carry a GitHub closing keyword ("Closes #N", "Fixes #N",
 * "Resolves owner/repo#N", "Fixes https://github.com/o/r/issues/N"). GitHub
 * closes the linked issue as soon as the PR merges, which moves the card from
 * Working straight to Done before the QA / Security / DevOps gates. Use
 * `Refs #N` instead.
 *
 * Exports:
 *   findClosingKeywords(text) → string[]   (the offending matches)
 *   checkIntegrationClosingKeyword(prBody, prTitle) → { passed, failures }
 */
import { fileURLToPath } from 'node:url';

// Same keyword family GitHub honours (close/closes/closed, fix/fixes/fixed,
// resolve/resolves/resolved), followed by an optional ":" and an issue
// reference: `#N`, `owner/repo#N` or a github.com issue URL.
const CLOSING_KEYWORD_PATTERN =
  /(?<![\w-])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:[\w.-]+\/[\w.-]+)?#\d+\b|(?<![\w-])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+/gi;

// Remove HTML comments. The PR template keeps example links ("Fixes: #123")
// inside comments; GitHub does not act on them either.
function stripHtmlComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

export function findClosingKeywords(text) {
  if (!text) return [];
  return [...stripHtmlComments(text).matchAll(CLOSING_KEYWORD_PATTERN)].map(m => m[0]);
}

export function checkIntegrationClosingKeyword(body, prTitle = '') {
  const matches = [...findClosingKeywords(prTitle), ...findClosingKeywords(body)];
  if (matches.length === 0) return { passed: true, failures: [] };
  return {
    passed: false,
    failures: [
      `Closing keyword found (${matches.map(m => JSON.stringify(m)).join(', ')}). ` +
      'A PR into the integration branch must not close its issue on merge — the issue ' +
      'still has to pass QA, Security and DevOps (paperclip#450). Use `Refs #N` instead.',
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const body = process.env.PR_BODY ?? '';
  const title = process.env.PR_TITLE ?? '';
  const result = checkIntegrationClosingKeyword(body, title);
  console.log(JSON.stringify(result));
  for (const failure of result.failures) console.log(`::error::${failure}`);
  process.exit(result.passed ? 0 : 1);
}
