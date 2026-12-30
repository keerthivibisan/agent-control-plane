/* Header behaviour shared by the landing page and the guide: the phone menu button and the Docs
   menu. Static, no network, no storage. Load it in <head> without defer so the "js" class is set
   before the first paint (the menu is only collapsed when this script runs). */
/* global document, window, Element, Node */
'use strict';

document.documentElement.classList.add('js');

document.addEventListener('DOMContentLoaded', () => {
  // Theme switch. With no saved choice the page follows the system (CSS: prefers-color-scheme).
  // A click sets :root[data-theme] to the other mode and remembers it; the inline script in <head>
  // applies a saved choice before the first paint.
  const root = document.documentElement;
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const isDark = () => (root.dataset.theme ? root.dataset.theme === 'dark' : system.matches);
  const themeButtons = [...document.querySelectorAll('.theme-btn')];
  const syncTheme = () => {
    for (const b of themeButtons) {
      b.setAttribute('aria-label', isDark() ? 'Switch to light mode' : 'Switch to dark mode');
    }
  };
  for (const b of themeButtons) {
    b.addEventListener('click', () => {
      const next = isDark() ? 'light' : 'dark';
      root.dataset.theme = next;
      try {
        localStorage.setItem('acp-theme', next);
      } catch {
        // Storage can be blocked; the choice then lasts for this page only.
      }
      syncTheme();
    });
  }
  system.addEventListener('change', syncTheme);
  syncTheme();

  const nav = document.getElementById('site-nav');
  const toggle = document.querySelector('.nav-toggle');
  if (!nav || !toggle) return;

  const menuButtons = [...nav.querySelectorAll('.menu-btn')];
  const panelOf = (button) => document.getElementById(button.getAttribute('aria-controls'));

  function setMenu(button, open) {
    button.setAttribute('aria-expanded', String(open));
    panelOf(button).hidden = !open;
  }
  function closeMenus(except) {
    for (const button of menuButtons) if (button !== except) setMenu(button, false);
  }
  function setNav(open) {
    nav.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', String(open));
    if (!open) closeMenus();
  }

  for (const button of menuButtons) {
    setMenu(button, false);
    button.addEventListener('click', () => {
      const open = button.getAttribute('aria-expanded') !== 'true';
      closeMenus(button);
      setMenu(button, open);
    });
    button.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        closeMenus(button);
        setMenu(button, true);
        panelOf(button).querySelector('a')?.focus();
      }
    });
    const panel = panelOf(button);
    panel.addEventListener('keydown', (event) => {
      const links = [...panel.querySelectorAll('a')];
      const at = links.indexOf(document.activeElement);
      let next = -1;
      if (event.key === 'ArrowDown') next = (at + 1) % links.length;
      else if (event.key === 'ArrowUp') next = (at - 1 + links.length) % links.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = links.length - 1;
      if (next >= 0) {
        event.preventDefault();
        links[next].focus();
      }
    });
    // Close when focus leaves the menu (Tab past the last link).
    button.parentElement.addEventListener('focusout', (event) => {
      if (!button.parentElement.contains(event.relatedTarget)) setMenu(button, false);
    });
  }

  toggle.addEventListener('click', () => setNav(!nav.classList.contains('open')));
  nav.addEventListener('click', (event) => {
    // A link that stays on the page (a section anchor) closes the phone menu.
    if (event.target instanceof Element && event.target.closest('a')) setNav(false);
  });
  document.addEventListener('click', (event) => {
    if (
      !(event.target instanceof Node) ||
      nav.contains(event.target) ||
      toggle.contains(event.target)
    )
      return;
    closeMenus();
    setNav(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const open = menuButtons.find((button) => button.getAttribute('aria-expanded') === 'true');
    if (open) {
      setMenu(open, false);
      open.focus();
    } else if (nav.classList.contains('open')) {
      setNav(false);
      toggle.focus();
    }
  });
});
