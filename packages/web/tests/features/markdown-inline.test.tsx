import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderInline } from '../../src/features/skills/markdown';

/*
 * The inline Markdown the chat shows lead replies with (React elements only, never HTML). A reply
 * about code names identifiers and paths with underscores, and links that cannot be followed.
 */

function html(text: string): string {
  const { container } = render(<p>{renderInline(text)}</p>);
  return container.innerHTML;
}

describe('inline Markdown in the chat', () => {
  it('leaves underscores inside identifiers and paths alone', () => {
    const out = html('set `my_var` and other_var, then open src/my_file_name.ts');
    expect(out).not.toContain('<em>');
    expect(out).toContain('other_var');
    expect(out).toContain('my_file_name.ts');
  });

  it('still italicises words set apart by underscores or asterisks, and bold', () => {
    expect(html('this is _very_ plain')).toContain('<em>very</em>');
    expect(html('this is *very* plain')).toContain('<em>very</em>');
    expect(html('this is __very__ plain')).toContain('<strong>very</strong>');
    expect(html('this is **very** plain')).toContain('<strong>very</strong>');
    // At the edges of the text, too.
    expect(html('_start_')).toContain('<em>start</em>');
  });

  it('shows a link as plain text with where it points, and never as a link', () => {
    const { container } = render(
      <p>{renderInline('see [the docs](https://example.com/a_b) first')}</p>,
    );
    expect(container.textContent).toBe('see the docs (https://example.com/a_b) first');
    expect(container.querySelector('a')).toBeNull();
    expect(container.innerHTML).not.toContain('underline');
  });

  it('a link with no address shows just its label', () => {
    const { container } = render(<p>{renderInline('[only a label]()')}</p>);
    expect(container.textContent).toBe('only a label');
  });
});
