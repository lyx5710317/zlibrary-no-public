// Also bundled as a plain script for Android WebView. Keep it self-contained.
export function accessScreen(title = '', body = '', httpStatus) {
  // Require a denial or matching interstitial context. A reference number,
  // a book mentioning DiamWall, or a transient verification page is insufficient.
  const intro = body.slice(0, 1600).replace(/\s+/g, ' ').trim();
  const reference = /\bDW(?:\s*-\s*[A-Z0-9]{4}){4}\b/i.test(intro);
  const interstitial = /即将前往|正在打开|contact (?:this|the) website|联系该网站|reference (?:id|number)|参考编号/i.test(intro);
  const authorizationFailed = /无法授权此次访问|(?:cannot|unable to) authori[sz]e (?:this |your )?(?:request|access)|(?:request|access) (?:could not|cannot) be authori[sz]ed/i.test(intro);
  const denied = /^(?:403(?:\s*[-:|])?\s*)?(?:access denied|forbidden|拒绝访问|无法授权此次访问)(?:[。！\s]*$|\s*[-:|·])/i.test(title.trim())
    || /^(?:access denied|forbidden)\b/i.test(intro)
    || /^(?:无法授权此次访问|拒绝访问)(?:[。！\s]|$)/.test(intro)
    || (interstitial && authorizationFailed);
  const verification = /just a moment|checking your browser|verify you are human|attention required|验证您是真人|安全验证/i.test(`${title}\n${intro}`);
  if (!denied && verification) return 'verification';
  if (httpStatus === 429) return 'rate-limited';
  if (denied || httpStatus === 403 || (interstitial && reference) || /\bdiamwall\b/i.test(title)) return 'denied';
  return null;
}
