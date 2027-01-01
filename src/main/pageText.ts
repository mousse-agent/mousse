/**
 * Reads bounded visible page text in Mousse's isolated world without raw debugger access, with what its fields hold in
 * brackets, passwords included. Leaves out scripts, styles, hidden elements and frames. What may hold part of a saved
 * password Mousse typed reads as `[hidden]`: anything typed in the page it went to, until that page is loaded anew
 * (`MARK_SIGNED_IN`), and every password field on a site it was typed on (`signInSite`).
 */
export const pageTextScript = (maxChars: number, signInSite: boolean): string => `(() => {
  const MAX_CHARS = ${maxChars};
  const SIGNED_IN = !!globalThis.__mousseSignedIn;
  const SIGN_IN_SITE = ${signInSite};
  const MAX_DEPTH = 32;
  const MAX_NODES = 4000;
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE',
    'SVG', 'MATH', 'IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'CANVAS', 'AUDIO', 'VIDEO', 'DATALIST'
  ]);
  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DETAILS', 'DIALOG',
    'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV',
    'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TD', 'TH', 'TR', 'UL'
  ]);
  const out = [];
  let len = 0;
  let nodes = 0;
  let truncated = false;
  let pendingSpace = false;
  let pendingBreak = false;
  const pushText = (raw, asTyped) => {
    if (truncated) return;
    const clean = asTyped ? raw : String(raw || '').replace(/\\s+/g, ' ');
    if (!clean) return;
    const trimmedStart = clean.startsWith(' ');
    const trimmedEnd = clean.endsWith(' ');
    const body = clean.trim();
    if (!body) {
      if (len > 0) pendingSpace = true;
      return;
    }
    let prefix = '';
    if (len > 0) {
      if (pendingBreak) prefix = '\\n';
      else if (pendingSpace || trimmedStart) prefix = ' ';
    }
    const piece = prefix + body;
    if (len + piece.length > MAX_CHARS) {
      const room = MAX_CHARS - len;
      if (room > 0) out.push(piece.slice(0, room));
      len = MAX_CHARS;
      truncated = true;
      return;
    }
    out.push(piece);
    len += piece.length;
    pendingBreak = false;
    pendingSpace = trimmedEnd;
  };
  const hidden = (el) => {
    if (el.hidden) return true;
    const ariaHidden = el.getAttribute && el.getAttribute('aria-hidden');
    if (ariaHidden === 'true') return true;
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return true;
    } catch (error) {
      return false;
    }
    return false;
  };
  const pushField = (text) => {
    pendingSpace = len > 0;
    pushText('[' + text + ']', true);
    pendingSpace = true;
  };
  const readField = (field) => {
    const type = field.tagName === 'INPUT' ? field.type : '';
    if (type === 'hidden') return;
    if (type === 'checkbox' || type === 'radio') return pushField(field.checked ? 'x' : ' ');
    const chosen = field.tagName === 'SELECT';
    const value = chosen ? Array.from(field.selectedOptions, (each) => each.label).join(', ') : field.value;
    const typed = !chosen && type !== 'submit' && type !== 'button' && type !== 'reset';
    const secret = (SIGNED_IN && typed) || (SIGN_IN_SITE && type === 'password');
    if (value.trim()) pushField(secret ? 'hidden' : value);
  };
  const walk = (node, depth) => {
    if (!node || truncated || depth > MAX_DEPTH || ++nodes > MAX_NODES) {
      if (nodes > MAX_NODES) truncated = true;
      return;
    }
    if (node.nodeType === 3) {
      pushText(node.nodeValue);
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      const tag = node.tagName;
      if (SKIP_TAGS.has(tag)) return;
      if (hidden(node)) return;
      if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && 'value' in node) {
        readField(node);
        return;
      }
      if (SIGNED_IN && node.isContentEditable) {
        if (node.textContent.trim()) pushField('hidden');
        return;
      }
      const block = BLOCK_TAGS.has(tag);
      if (block && len > 0) pendingBreak = true;
      if (tag === 'BR' || tag === 'HR') return;
      if (tag === 'DETAILS' && !node.open) {
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.nodeType === 1 && child.tagName === 'SUMMARY') { walk(child, depth + 1); break; }
        }
        if (block && len > 0) pendingBreak = true;
        return;
      }
      if (node.shadowRoot) walk(node.shadowRoot, depth + 1);
      for (let child = node.firstChild; child; child = child.nextSibling) {
        walk(child, depth + 1);
        if (truncated) break;
      }
      if (block && len > 0) pendingBreak = true;
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      walk(child, depth + 1);
      if (truncated) break;
    }
  };
  if (document.body) walk(document.body, 0);
  return { text: out.join('').trimEnd(), truncated };
})()`
