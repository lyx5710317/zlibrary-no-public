// Runs only on the interactive, verified page. Keep the site's form, handlers and session intact.
function loginLayout(site, open) {
  if (window.top !== window || location.origin !== site) return 'blocked';
  const id = 'zlibraryno-login-layout';
  const modal = () => document.getElementById('zlibrary-modal-auth');
  const visible = node => node && node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden';
  const form = () => document.querySelector('#auth_modal_login #loginForm, #loginForm');
  if (!document.getElementById(id)) {
    const css = document.createElement('style');
    css.id = id;
    // The desktop dialog can sit above the visible part of the WebView when the keyboard opens.
    css.textContent = `
      #zlibrary-modal-auth:not([hidden]):not([aria-hidden="true"]) {
        position: fixed !important;
        top: 8px !important; bottom: auto !important;
        left: 0 !important; right: 0 !important;
        margin: 0 auto !important;
        box-sizing: border-box !important;
        width: calc(100% - 16px) !important;
        max-height: calc(100% - 16px) !important;
        overflow-y: auto !important;
        overscroll-behavior: contain;
        transform: none !important;
        z-index: 2147483646 !important;
      }
      #zlibrary-modal-auth .modal-dialog {
        margin: 0 auto !important;
        transform: none !important;
        min-height: 0 !important;
      }
    `;
    (document.head || document.documentElement).appendChild(css);
    const reveal = () => {
      const box = modal();
      if (!visible(box) || !visible(form())) return;
      const field = document.activeElement;
      if (field && box.contains(field) && field.matches('input')) {
        field.scrollIntoView({block: 'nearest', inline: 'nearest'});
      }
    };
    window.addEventListener('resize', reveal);
    document.addEventListener('focusin', () => requestAnimationFrame(reveal));
  }
  if (!open) return 'ready';
  if (visible(form())) {
    const box = modal();
    if (box) box.scrollTop = 0;
    form().scrollIntoView({block: 'nearest'});
    return 'visible';
  }
  // Only activate a visible sign-in entry point, never a submit button or a form control.
  const trigger = [...document.querySelectorAll('a, button, [role="button"]')].find(node => {
    if (!visible(node) || node.closest('form, #zlibrary-modal-auth') || node.form || node.disabled) return false;
    if (!/^(登录|登陆|log\s*in|sign\s*in)$/i.test(node.textContent.trim())) return false;
    const href = node.getAttribute('href');
    if (!href || /^javascript:\s*void\(0\);?$/i.test(href)) return true;
    try { return new URL(href, document.baseURI).origin === site; } catch { return false; }
  });
  if (!trigger) return 'missing';
  trigger.click();
  return 'opened';
}
