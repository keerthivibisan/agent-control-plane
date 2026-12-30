/* Old links to the guide looked like /#engine. The guide now lives at /docs/, so a known chapter
   id in the hash goes to /docs/#<id>. The roadmap moved to /roadmap/, so #roadmap goes there, and
   the old roadmap anchors (#shipped, #next, #also-planned) keep their id on the new page. Landing
   sections use other ids, so they are never forwarded.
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
  const roadmap = ['shipped', 'next', 'also-planned'];
  const id = location.hash.slice(1);
  const folder = location.pathname.replace(/[^/]*$/, '');
  if (chapters.includes(id)) location.replace(`${folder}docs/#${id}`);
  else if (id === 'roadmap') location.replace(`${folder}roadmap/`);
  else if (roadmap.includes(id)) location.replace(`${folder}roadmap/#${id}`);
})();
