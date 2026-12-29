// Playwright routes the first request in a redirect chain. CDP also pauses the
// destination request, before Chromium sends it to that destination.
export async function createSiteNavigation(context, canNavigate, onBlocked) {
  const admitted = new WeakSet();
  const sessions = new WeakMap();
  const blocked = new WeakSet();

  await context.route('**/*', async route => {
    const request = route.request();
    if (request.isNavigationRequest()) {
      let page;
      try { page = request.frame().page(); } catch { /* The first request in a new popup may have no frame. */ }
      if (!page || !admitted.has(page)) return route.abort('blockedbyclient').catch(() => {});
    }
    await route.fallback().catch(() => {});
  });

  async function protect(page) {
    if (sessions.has(page)) return sessions.get(page);
    const pending = (async () => {
      const session = await context.newCDPSession(page);
      try {
        const { frameTree } = await session.send('Page.getFrameTree');
        const mainFrameId = frameTree.frame.id;
        session.on('Fetch.requestPaused', ({ requestId, request, frameId }) => {
          const allowed = frameId !== mainFrameId || canNavigate(request.url);
          if (!allowed) blocked.add(page);
          void session.send(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', {
            requestId, ...(allowed ? {} : { errorReason: 'BlockedByClient' }),
          }).catch(() => {});
          if (!allowed) onBlocked?.(request.method === 'GET' ? request.url : null);
        });
        await session.send('Network.setBypassServiceWorker', { bypass: true });
        await session.send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] });
        admitted.add(page);
        return session;
      } catch (error) {
        await session.detach().catch(() => {});
        throw error;
      }
    })();
    sessions.set(page, pending);
    try { return await pending; }
    catch (error) { sessions.delete(page); throw error; }
  }

  async function allowFileTransfer(page) {
    const session = await sessions.get(page);
    if (!session) return;
    await session.send('Fetch.disable');
    await session.detach();
    sessions.delete(page);
  }

  return { protect, allowFileTransfer, wasBlocked: page => blocked.delete(page) };
}
