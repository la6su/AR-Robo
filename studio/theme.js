// Resolve the palette before loading the stylesheet or the Three.js bundle.
(() => {
  const key = 'lumo.theme';
  const system = matchMedia('(prefers-color-scheme: dark)');
  const meta = document.querySelector('meta[name="theme-color"]');
  let mode, updateMenu;

  function apply(value) {
    mode = value === 'light' || value === 'dark' ? value : 'system';
    const dark = mode === 'system' ? system.matches : mode === 'dark';
    document.documentElement.dataset.scheme = dark ? 'dark' : 'light';
    meta.content = dark ? '#11121b' : '#f8f9fc';
    updateMenu?.();
  }
  function restore() {
    let value;
    try {
      value = localStorage.getItem(key);
    } catch {
      // Storage can be disabled. Switching still works for the current page.
    }
    apply(value);
  }
  restore();
  system.addEventListener('change', () => {
    if (mode === 'system') apply(mode);
  });
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) restore();
  });

  document.addEventListener('DOMContentLoaded', () => {
    const trigger = document.getElementById('theme');
    const panel = document.getElementById('themes');
    const options = [...panel.querySelectorAll('button')];
    const autoIcon = trigger.firstElementChild;
    updateMenu = () => {
      const current = options.find((button) => button.dataset.mode === mode);
      for (const button of options) button.setAttribute('aria-pressed', button === current);
      trigger.replaceChildren(
        (mode === 'system' ? autoIcon : current.firstElementChild).cloneNode(true)
      );
      trigger.title = 'Тема оформления · ' + current.textContent.trim();
      trigger.setAttribute('aria-label', trigger.title);
    };
    updateMenu();

    function toggle(open, focus = false) {
      panel.hidden = !open;
      trigger.setAttribute('aria-expanded', open);
      if (focus) (open ? panel.querySelector('[aria-pressed="true"]') : trigger).focus();
    }
    trigger.onclick = () => toggle(panel.hidden, true);
    for (const button of options) {
      button.onclick = () => {
        apply(button.dataset.mode);
        toggle(false, true);
        try {
          if (mode === 'system') localStorage.removeItem(key);
          else localStorage.setItem(key, mode);
        } catch {
          // Keep the in-memory preference.
        }
      };
    }
    for (const event of ['pointerdown', 'focusin'])
      document.addEventListener(event, (e) => {
        if (!panel.hidden && !trigger.parentElement.contains(e.target)) toggle(false);
      });
    trigger.parentElement.addEventListener('keydown', (e) => {
      if (panel.hidden) return;
      if (e.key === 'Escape') toggle(false, true);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = options.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1);
        options[(next + options.length) % options.length].focus();
      }
    });
  });
})();
