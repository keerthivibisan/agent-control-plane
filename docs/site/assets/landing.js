/* Landing page: adds a Copy button to each command block. Static, no network, no storage. */
/* global document, navigator, window */
'use strict';

{
  for (const code of document.querySelectorAll('code[data-copy]')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Copy';
    button.setAttribute('aria-label', `Copy the command: ${code.dataset.copy}`);
    let timer = 0;
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code.dataset.copy);
        button.textContent = 'Copied';
        button.toggleAttribute('data-done', true);
      } catch {
        // No clipboard access (an insecure page, or a refusal): select the text so Ctrl+C works.
        window.getSelection()?.selectAllChildren(code);
        button.textContent = 'Press Ctrl+C';
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        button.textContent = 'Copy';
        button.removeAttribute('data-done');
      }, 2000);
    });
    code.after(button);
  }
}
