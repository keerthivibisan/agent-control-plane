/* Old links to the guide looked like /#engine. The guide now lives at /docs/, so a known chapter
   id in the hash goes to /docs/#<id>. Landing sections use other ids, so they are never forwarded.
   Keep this list the same as `pageLabels` in docs/knowledge-transfer/site/assets/app.js. */
/* global location */
'use strict';

(() => {
  const chapters = [
    'overview',
    'architecture',
    'engine',
    'workflow',
    'conflicts',
    'tokens',
    'issues',
    'future',
    'evidence',
  ];
  const id = location.hash.slice(1);
  if (!chapters.includes(id)) return;
  const folder = location.pathname.replace(/[^/]*$/, '');
  location.replace(`${folder}docs/#${id}`);
})();
