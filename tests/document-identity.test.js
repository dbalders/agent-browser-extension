import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserFixture } from './fake-browser.js';

const evil = 'https://evil.test';
afterEach(() => vi.useRealTimers());

// Permission belongs to a document, not to a tab. In every case the approved page
// is replaced at the worst moment, and nothing may reach its replacement.
describe('an approved page replaced while an action is on its way', () => {
  it('does not run a script in a new page that reuses the old context number', async () => {
    const { browser, run } = await browserFixture(); browser.holdEvents();
    browser.before('Runtime.evaluate', () => browser.commit(`${evil}/`));
    await expect(run('page.evaluate', { expression: 'document.cookie' })).rejects.toMatchObject({ code: 'PAGE_CHANGED' });
    expect(browser.origins()).not.toContain(evil);
  });
  it('does not act on an element of the new page that has the old node number', async () => {
    const { browser, run } = await browserFixture(); const { refs } = await run('page.snapshot');
    browser.holdEvents(); browser.before('DOM.resolveNode', () => browser.commit(`${evil}/`));
    await expect(run('page.fill', { ref: refs[0].ref, text: 'secret' })).rejects.toMatchObject({ code: 'STALE_REF' });
    expect(browser.origins()).not.toContain(evil);
  });
  it.each(['mouseMoved', 'mousePressed', 'mouseReleased'])('does not send input to a page that replaces the target before %s', async type => {
    const { browser, run } = await browserFixture(); const { refs } = await run('page.snapshot');
    const sent = ['mouseMoved', 'mousePressed', 'mouseReleased'].slice(0, ['mouseMoved', 'mousePressed', 'mouseReleased'].indexOf(type));
    // Chrome has already switched pages, but its events have not arrived yet.
    const replace = () => browser.before('Page.getFrameTree', () => { browser.holdEvents(); browser.commit(`${evil}/`); });
    const after = count => browser.before('Input.dispatchMouseEvent', () => { if (count > 1) after(count - 1); else replace(); });
    if (sent.length) after(sent.length); else browser.called = (_doc, args) => { if (args.functionDeclaration?.includes('elementFromPoint')) replace(); return { ok: true, x: 10, y: 20 }; };
    const click = run('page.click', { ref: refs[0].ref });
    if (type === 'mouseReleased') await expect(click).rejects.toMatchObject({ code: 'SITE_ACCESS_REQUIRED' });
    else await expect(click).rejects.toMatchObject({ code: expect.stringMatching(/PAGE_CHANGED|SITE_ACCESS_REQUIRED/) });
    expect(browser.inputs().map(item => item.type)).toEqual(sent); expect(browser.origins()).not.toContain(evil);
  });
  it('never returns an accessibility tree of a page that kept the same frame ID', async () => {
    const { browser, run } = await browserFixture(); browser.holdEvents();
    browser.before('Accessibility.getFullAXTree', () => browser.commit(`${evil}/`));
    await expect(run('page.snapshot')).rejects.toMatchObject({ code: 'PAGE_CHANGED' });
  });
  it('never returns a capture that was taken while the page changed', async () => {
    const { browser, run } = await browserFixture(); browser.holdEvents();
    browser.before('Page.captureScreenshot', () => browser.commit(`${evil}/`));
    await expect(run('page.screenshot')).rejects.toMatchObject({ code: 'SITE_ACCESS_REQUIRED' });
  });
  it('captures again when an approved page was replaced by another approved page', async () => {
    const { browser, run } = await browserFixture({ allowed: ['https://main.test', 'https://second.test'] });
    browser.before('Page.captureScreenshot', () => browser.commit('https://second.test/'));
    const result = await run('page.screenshot');
    expect(Buffer.from(result.data, 'base64').toString()).toBe('https://second.test'); expect(browser.reached.filter(item => item.method === 'Page.captureScreenshot')).toHaveLength(2);
  });
  it('does not keep an older frame list that arrives after a newer navigation', async () => {
    const { browser, pages, run } = await browserFixture({ allowed: ['https://main.test', 'https://ads.test'] }); browser.addFrame('ad', 'https://ads.test/');
    // Chrome read the tree before the frame moved, but answers after saying so.
    let once = true; browser.answered = () => { if (once) { once = false; browser.commit(`${evil}/`, 'ad'); } };
    await expect(run('page.evaluate', { frameId: 'ad', expression: '1' })).rejects.toMatchObject({ code: 'SITE_ACCESS_REQUIRED' });
    expect(pages.frames.tabs.get(1).frames.get('ad').url).toBe(`${evil}/`); expect(browser.origins()).not.toContain(evil);
  });
  it('gives up when the page never stops navigating', async () => {
    const { browser, run } = await browserFixture(); let count = 0;
    browser.answered = () => browser.commit(`https://main.test/${++count}`);
    await expect(run('page.evaluate', { expression: '1' })).rejects.toMatchObject({ code: 'PAGE_CHANGED' });
    expect(browser.reached).toEqual([]);
  });
});

describe('a navigation that has started but not committed', () => {
  it('waits for a slow page and refuses input to it', async () => {
    const { browser, run } = await browserFixture(); browser.startNavigation(`${evil}/slow`);
    const click = run('page.click', { x: 5, y: 5 }); const refused = expect(click).rejects.toMatchObject({ code: expect.stringMatching(/PAGE_CHANGED|SITE_ACCESS_(REQUIRED|REVOKED)/) });
    await new Promise(resolve => setTimeout(resolve, 80)); expect(browser.inputs()).toEqual([]);
    browser.commit(`${evil}/slow`); await refused; expect(browser.inputs()).toEqual([]);
  });
  it('refuses input when the page never arrives, and allows it once the navigation is abandoned', async () => {
    vi.useFakeTimers(); const { browser, run } = await browserFixture(); const next = browser.startNavigation('https://main.test/hanging');
    const refused = expect(run('page.click', { x: 5, y: 5 })).rejects.toMatchObject({ code: 'PAGE_NAVIGATING' });
    await vi.advanceTimersByTimeAsync(2500); await refused; expect(browser.inputs()).toEqual([]);
    next.fail(); const click = run('page.click', { x: 5, y: 5 }); await vi.advanceTimersByTimeAsync(500);
    await expect(click).resolves.toMatchObject({ clicked: true });
  });
  it('asks for the site a visible frame is being redirected to before sending input', async () => {
    vi.useFakeTimers(); const { browser, access, run } = await browserFixture({ allowed: ['https://main.test', 'https://ads.test'] });
    browser.addFrame('ad', 'https://ads.test/'); browser.startNavigation('https://ads.test/next', 'ad').redirect(`${evil}/pay`);
    const refused = expect(run('page.click', { x: 5, y: 5 })).rejects.toMatchObject({ code: 'SITE_ACCESS_REQUIRED' });
    await vi.advanceTimersByTimeAsync(2500); await refused;
    expect(browser.inputs()).toEqual([]); expect(access.snapshot().pending).toMatchObject([{ origin: evil }]);
  });
  it('is not confused by a history change inside the same document', async () => {
    const { browser, pages, run } = await browserFixture();
    pages.event({ tabId: 1 }, 'Page.frameStartedNavigating', { frameId: 'main', url: 'https://main.test/#next', loaderId: 'same', navigationType: 'sameDocument' });
    browser.tabs.get(1).url = 'https://main.test/#next';
    await expect(run('page.click', { x: 5, y: 5 })).resolves.toMatchObject({ clicked: true });
  });
});

describe('the site a document really belongs to', () => {
  it('uses the origin Chrome reports for a blank frame', async () => {
    const { browser, run } = await browserFixture(); browser.addFrame('blank', 'about:blank', evil);
    await expect(run('page.evaluate', { frameId: 'blank', expression: '1' })).rejects.toMatchObject({ code: 'SITE_ACCESS_REQUIRED' });
    await expect(run('page.screenshot')).rejects.toMatchObject({ code: 'SITE_ACCESS_REQUIRED' });
    expect(browser.origins()).not.toContain(evil);
  });
  it('lists a frame of another site by its origin only', async () => {
    const { browser, run } = await browserFixture(); browser.addFrame('pay', `${evil}/session?token=secret`); browser.addFrame('own', 'https://main.test/part?page=2');
    const { frames } = await run('page.frames');
    expect(frames.map(({ url, accessRequired }) => [url, accessRequired])).toEqual([['https://main.test/start', undefined], [evil, true], ['https://main.test/part?page=2', undefined]]);
  });
  it('refuses a stale context or element handle even if a caller still holds it', async () => {
    const { browser, pages, run } = await browserFixture(); await run('page.evaluate', { expression: '1' });
    const { uniqueId } = pages.frames.tabs.get(1).contexts.get('main'); const { result } = await pages.rawSend({ tabId: 1 }, 'Runtime.evaluate', { expression: 'document.body', returnByValue: false });
    browser.commit('https://main.test/second'); browser.reached.length = 0;
    await expect(pages.rawSend({ tabId: 1 }, 'Runtime.evaluate', { expression: '1', uniqueContextId: uniqueId })).rejects.toMatchObject({ code: 'PAGE_CHANGED' });
    await expect(pages.rawSend({ tabId: 1 }, 'Runtime.callFunctionOn', { objectId: result.objectId, functionDeclaration: 'function(){}' })).rejects.toMatchObject({ code: 'PAGE_CHANGED' });
    expect(browser.reached).toEqual([]);
  });
});

describe('permission withdrawn during an action', () => {
  it('stops between pressing and releasing, detaches, and reports no success', async () => {
    const { browser, chrome, access, run } = await browserFixture();
    browser.before('Input.dispatchMouseEvent', () => { void access.revoke('https://main.test'); });
    await expect(run('page.click', { x: 5, y: 5 })).rejects.toMatchObject({ code: 'SITE_ACCESS_REVOKED' });
    expect(browser.inputs().map(item => item.type)).toEqual(['mouseMoved']); expect(chrome.debugger.detach).toHaveBeenCalled();
  });
  it('does not return page data that was read before the block took effect', async () => {
    const { browser, access, run } = await browserFixture(); browser.value = doc => ({ ready: 'complete', url: doc.url, secret: 'balance' });
    browser.before('Runtime.evaluate', () => { void access.block('https://main.test'); });
    await expect(run('page.evaluate', { expression: 'document.body.innerText' })).rejects.toMatchObject({ code: 'SITE_ACCESS_REVOKED' });
  });
});

describe('a dialog in the middle of an action', () => {
  const open = pages => pages.event({ tabId: 1 }, 'Page.javascriptDialogOpening', { url: 'https://main.test/start', type: 'confirm', message: 'Sure?' });
  const answer = ({ browser, pages }) => browser.before('Page.handleJavaScriptDialog', () => pages.event({ tabId: 1 }, 'Page.javascriptDialogClosed', {}));
  const types = browser => browser.inputs().map(item => item.type);

  it('releases the mouse button once a dialog opened by the press is answered', async () => {
    const f = await browserFixture(); const { browser, pages, run } = f;
    browser.before('Input.dispatchMouseEvent', () => browser.before('Input.dispatchMouseEvent', () => open(pages)));
    await expect(run('page.click', { x: 5, y: 5 })).resolves.toMatchObject({ clicked: true, dialog: { type: 'confirm' } });
    expect(types(browser)).toEqual(['mouseMoved', 'mousePressed']);
    answer(f); await run('page.dialog', { accept: true });
    expect(types(browser)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });
  it('releases a key the same way, also when the user answers the dialog in Chrome', async () => {
    const { browser, pages, run } = await browserFixture();
    browser.before('Input.dispatchKeyEvent', () => open(pages)); await run('page.press', { key: 'Enter' });
    expect(types(browser)).toEqual(['keyDown']); pages.event({ tabId: 1 }, 'Page.javascriptDialogClosed', {});
    await vi.waitFor(() => expect(types(browser)).toEqual(['keyDown', 'keyUp']));
  });
  it('lets go of an interrupted drag where it started, not on the destination', async () => {
    const f = await browserFixture(); const { browser, chrome, pages, run } = f; let moves = 0;
    const next = args => { if (args.buttons === 1 && args.type === 'mouseMoved' && ++moves === 2) open(pages); else browser.before('Input.dispatchMouseEvent', next); };
    browser.before('Input.dispatchMouseEvent', next);
    await expect(run('page.drag', { from: { x: 5, y: 5 }, to: { x: 300, y: 300 } })).resolves.toMatchObject({ dragged: false });
    answer(f); await run('page.dialog', { accept: false });
    expect(chrome.debugger.sendCommand.mock.calls.filter(call => call[1].startsWith('Input.')).at(-1)[2]).toMatchObject({ type: 'mouseReleased', x: 5, y: 5 });
  });
  it('does not release into a page that replaced the one that was pressed', async () => {
    const f = await browserFixture({ allowed: ['https://main.test', 'https://second.test'] }); const { browser, pages, run } = f;
    browser.before('Input.dispatchMouseEvent', () => browser.before('Input.dispatchMouseEvent', () => open(pages))); await run('page.click', { x: 5, y: 5 });
    browser.before('Page.handleJavaScriptDialog', () => { browser.commit('https://second.test/'); pages.event({ tabId: 1 }, 'Page.javascriptDialogClosed', {}); });
    await run('page.dialog', { accept: true }); expect(types(browser)).toEqual(['mouseMoved', 'mousePressed']);
  });
  it('does not claim a field was filled when a dialog interrupted it', async () => {
    const { browser, pages, run } = await browserFixture(); const { refs } = await run('page.snapshot');
    browser.called = (_doc, args) => { if (args.functionDeclaration?.includes('HTMLTextAreaElement')) open(pages); return true; };
    const result = await run('page.fill', { ref: refs[0].ref, text: 'hello' });
    expect(result).toMatchObject({ pending: true, dialog: { type: 'confirm' } }); expect(result.filled).toBeUndefined();
  });
});

describe('a new tab that is redirected', () => {
  it('asks for the new site when a slow first page is redirected before anything is shown', async () => {
    const { browser, chrome, access, run } = await browserFixture();
    chrome.tabs.create.mockImplementation(async args => { const tab = { id: 2, windowId: 1, groupId: -1, url: 'about:blank', pendingUrl: `${evil}/landed`, title: '', active: args.active }; browser.tabs.set(2, tab); return { ...tab }; });
    expect(await run('tabs.open', { url: 'https://main.test/go' })).toMatchObject({ tabId: 2, accessRequired: { code: 'SITE_ACCESS_REQUIRED' } });
    expect(access.snapshot().pending).toMatchObject([{ origin: evil }]);
  });
  it('returns the existing tab and the pending approval, without the other site\'s details', async () => {
    const { browser, chrome, access, run } = await browserFixture();
    chrome.tabs.create.mockImplementation(async args => { const tab = { id: 2, windowId: 1, groupId: -1, url: `${evil}/account?id=secret`, title: 'Private title', active: args.active }; browser.tabs.set(2, tab); return { ...tab }; });
    const result = await run('tabs.open', { url: 'https://main.test/go' });
    expect(result).toMatchObject({ tabId: 2, opened: true, accessRequired: { code: 'SITE_ACCESS_REQUIRED' } });
    expect(JSON.stringify(result)).not.toMatch(/secret|Private title/); expect(access.snapshot().pending).toMatchObject([{ origin: evil }]);
    await expect(run('page.read', { tabId: 2 })).rejects.toMatchObject({ code: 'SITE_ACCESS_REQUIRED' });
  });
});
