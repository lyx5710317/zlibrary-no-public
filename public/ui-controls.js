export function icon(name) {
  return `<svg class="ui-icon" aria-hidden="true" focusable="false"><use href="/icons.svg#${name}"></use></svg>`;
}

export function moreButton(label) {
  return `<button class="book-menu-trigger icon-button" type="button" aria-haspopup="menu" aria-expanded="false"
    aria-label="${label}" title="${label}">${icon('more')}</button>`;
}

let dismissMenu;

export function openMenu(trigger, entries, point) {
  const toggle = trigger.getAttribute('aria-expanded') === 'true' && !point;
  dismissMenu?.(toggle);
  if (toggle) return;
  const menu = document.createElement('div');
  menu.className = 'command-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', trigger.getAttribute('aria-label'));
  const events = new AbortController();
  const options = { signal: events.signal };
  const close = (returnFocus = true) => {
    events.abort();
    observer.disconnect();
    menu.remove();
    trigger.setAttribute('aria-expanded', 'false');
    if (returnFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    dismissMenu = undefined;
  };
  const observer = new MutationObserver(() => {
    if (!trigger.isConnected || trigger.closest('[hidden]')) close(false);
  });
  for (const entry of entries) {
    if (!entry) {
      const rule = document.createElement('hr');
      rule.setAttribute('role', 'separator');
      menu.append(rule);
      continue;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.tabIndex = -1;
    button.setAttribute('role', 'menuitem');
    button.disabled = !!entry.disabled;
    button.innerHTML = icon(entry.icon);
    button.append(document.createTextNode(entry.label));
    button.onclick = () => { close(); entry.run(); };
    menu.append(button);
  }
  document.body.append(menu);
  const box = trigger.getBoundingClientRect();
  const width = menu.offsetWidth, height = menu.offsetHeight;
  const x = point?.x ?? box.left;
  const y = point?.y ?? box.bottom + 4;
  const above = point?.y ?? box.top;
  menu.style.left = Math.max(4, Math.min(x, innerWidth - width - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(y + height > innerHeight ? above - height - 4 : y, innerHeight - height - 4)) + 'px';
  trigger.setAttribute('aria-expanded', 'true');
  const buttons = [...menu.querySelectorAll('button:enabled')];
  buttons[0]?.focus({ preventScroll: true });
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault();
      close();
      return;
    }
    const current = buttons.indexOf(document.activeElement);
    const indices = { ArrowDown: current + 1, ArrowUp: current - 1, Home: 0, End: buttons.length - 1 };
    if (!Object.hasOwn(indices, event.key)) return;
    event.preventDefault();
    buttons[(indices[event.key] + buttons.length) % buttons.length]?.focus();
  }, options);
  document.addEventListener('pointerdown', event => {
    if (!menu.contains(event.target) && !trigger.contains(event.target)) close(false);
  }, options);
  const pageX = window.scrollX, pageY = window.scrollY;
  document.addEventListener('scroll', event => {
    if (menu.contains(event.target)) return;
    // Chromium may deliver an earlier scroll after the context menu has opened.
    // Dismiss only when the page or the anchor actually moved since placement.
    const anchor = trigger.getBoundingClientRect();
    if (pageX !== window.scrollX || pageY !== window.scrollY || anchor.left !== box.left || anchor.top !== box.top) close(false);
  }, { ...options, capture: true });
  window.addEventListener('resize', () => close(false), options);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  dismissMenu = close;
}

export function bindBookMenus(container, selector, getEntries) {
  function show(event, keyboard = false) {
    const card = event.target.closest(selector);
    if (!card) return;
    const trigger = card.querySelector('.book-menu-trigger');
    const entries = getEntries(card);
    if (!trigger || !entries?.length) return;
    event.preventDefault();
    const point = !keyboard && event.type === 'contextmenu' && (event.clientX || event.clientY)
      ? { x: event.clientX, y: event.clientY } : undefined;
    if (event.type === 'click' && trigger.getAttribute('aria-expanded') === 'true') dismissMenu?.();
    else openMenu(trigger, entries, point);
  }
  container.addEventListener('contextmenu', show);
  container.addEventListener('click', event => { if (event.target.closest('.book-menu-trigger')) show(event); });
  container.addEventListener('keydown', event => {
    if (event.key === 'F10' && event.shiftKey || event.key === 'ContextMenu') show(event, true);
  });
}
