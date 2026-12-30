/* Landing page: adds a Copy button to each command block. Static, no network, no storage. */
/* global document, window */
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

/* Demo video: each chapter button seeks to its time and plays, and the chapter that is playing is
   marked (aria-current) with a thin progress bar. The video never starts by itself. */
{
  const video = document.querySelector('#demo video');
  const chapters = [...document.querySelectorAll('#demo .chap')];
  if (video && chapters.length) {
    const starts = chapters.map((c) => Number(c.dataset.t));
    const go = (t) => {
      const seek = () => {
        video.currentTime = t;
        const played = video.play();
        if (played) played.catch(() => {});
      };
      if (video.readyState >= 1) seek();
      else {
        video.addEventListener('loadedmetadata', seek, { once: true });
        video.load();
      }
    };
    const mark = () => {
      const now = video.currentTime;
      const started = now > 0 || !video.paused;
      let active = -1;
      if (started && !video.ended) starts.forEach((t, i) => (now >= t ? (active = i) : 0));
      chapters.forEach((c, i) => {
        if (i === active) {
          const end = starts[i + 1] ?? (video.duration || starts[i] + 1);
          c.setAttribute('aria-current', 'true');
          c.style.setProperty(
            '--p',
            Math.min(1, Math.max(0, (now - starts[i]) / (end - starts[i]))),
          );
        } else {
          c.removeAttribute('aria-current');
          c.style.removeProperty('--p');
        }
      });
    };
    chapters.forEach((c, i) => c.addEventListener('click', () => go(starts[i])));
    for (const ev of ['timeupdate', 'seeked', 'play', 'pause', 'ended', 'loadedmetadata']) {
      video.addEventListener(ev, mark);
    }
  }
}
