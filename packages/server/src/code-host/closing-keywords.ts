/**
 * GitHub closes an issue when a pull request's body says "closes", "fixes" or "resolves" (and their
 * other forms) followed by a reference to it, once the pull request merges. The body of a pull
 * request ACP opens holds text that an agent wrote from a ticket, and a ticket can be imported from
 * an issue whose author chose its words (0.7.0 P9 review): such a sentence must never close an
 * issue. The only closing line is the one the app adds from a ticket's stored link (ADR-0048 §5).
 *
 * A zero-width space between the keyword and what follows breaks the match and is invisible; the
 * words stay as written. Plain, local, no network.
 */

const KEYWORD = '(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)';
const REFERENCE = [
  '(?:[\\w.-]+\\/[\\w.-]+)?#\\d+', // #12 and owner/repo#12
  'GH-\\d+',
  'https?:\\/\\/(?:www\\.)?github\\.com\\/[\\w.-]+\\/[\\w.-]+\\/(?:issues|pull)\\/\\d+',
].join('|');
const CLOSING = new RegExp(`\\b(${KEYWORD})(\\s*:?\\s*)(${REFERENCE})`, 'gi');

const BREAK = '\u200b';

/** The text with every "closes <reference>" pair broken so GitHub no longer reads it as one. */
export function breakClosingKeywords(text: string): string {
  return text.replace(CLOSING, `$1${BREAK}$2$3`);
}
