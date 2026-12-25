import { vi } from 'vitest';
import { BrowserController } from '../extension/controller.js';
import { PageAdapter } from '../extension/pages.js';
import { WebsiteAccess } from '../extension/access.js';
import { installAccessControl } from '../extension/access-control.js';

// A small model of how Chrome identifies documents, measured in Chromium 148:
// numeric context IDs and node numbers restart in every document, unique context
// IDs and object handles do not, and events can lag behind the browser.
export async function browserFixture({ allowed = ['https://main.test'], url = 'https://main.test/start' } = {}) {
  let serial = 0, late = false; const queue = [], hooks = [], reached = [];
  const tabs = new Map([[1, { id: 1, windowId: 1, url, title: 'Main', groupId: -1 }]]);
  const originOf = value => /^https?:/.test(value) ? new URL(value).origin : undefined;
  const deliver = (method, params) => { if (late) queue.push([method, params]); else pages.event({ tabId: 1 }, method, params); };
  const make = (frameId, address, parentId, origin = originOf(address) || '') => ({ frameId, parentId, url: address, origin, loaderId: `loader-${++serial}`, worlds: new Map(), nextWorld: 1, children: [] });
  const addWorld = (doc, isDefault) => {
    const item = { id: doc.nextWorld++, uniqueId: `world-${++serial}`, isDefault }; doc.worlds.set(item.uniqueId, item);
    deliver('Runtime.executionContextCreated', { context: { id: item.id, uniqueId: item.uniqueId, origin: doc.origin, auxData: { isDefault, frameId: doc.frameId } } });
    return item;
  };
  let main = make('main', url);
  const documents = (doc = main) => [doc, ...doc.children.flatMap(item => documents(item))];
  const tree = doc => ({ frame: { id: doc.frameId, parentId: doc.parentId, url: doc.url, loaderId: doc.loaderId }, ...(doc.children.length ? { childFrames: doc.children.map(tree) } : {}) });
  const browser = {
    reached, tabs,
    get main() { return main; },
    // Run once, immediately before Chrome executes the next matching command.
    before(method, run) { hooks.push({ method, run }); },
    holdEvents() { late = true; },
    releaseEvents() { late = false; for (const [method, params] of queue.splice(0)) pages.event({ tabId: 1 }, method, params); },
    startNavigation(address, frameId = 'main') {
      const loaderId = `next-${++serial}`;
      deliver('Page.frameStartedNavigating', { frameId, url: address, loaderId, navigationType: 'differentDocument' }); deliver('Page.frameStartedLoading', { frameId });
      deliver('Network.requestWillBeSent', { frameId, requestId: loaderId, loaderId, type: 'Document', request: { url: address, method: 'GET' } });
      return { redirect: next => deliver('Network.requestWillBeSent', { frameId, requestId: loaderId, loaderId, type: 'Document', request: { url: next, method: 'GET' } }), fail: () => { deliver('Network.loadingFailed', { requestId: loaderId }); deliver('Page.frameStoppedLoading', { frameId }); } };
    },
    commit(address, frameId = 'main', origin) {
      const old = documents().find(item => item.frameId === frameId), next = make(frameId, address, old.parentId, origin);
      if (old === main) { main = next; tabs.get(1).url = address; deliver('Runtime.executionContextsCleared', {}); }
      else { const parent = documents().find(item => item.children.includes(old)); parent.children[parent.children.indexOf(old)] = next; for (const item of old.worlds.values()) deliver('Runtime.executionContextDestroyed', { executionContextId: item.id }); }
      deliver('Page.frameNavigated', { frame: { id: frameId, parentId: next.parentId, url: address, loaderId: next.loaderId } });
      addWorld(next, true); deliver('Page.frameStoppedLoading', { frameId }); return next;
    },
    addFrame(frameId, address, origin) { const doc = make(frameId, address, 'main', origin); main.children.push(doc); deliver('Page.frameAttached', { frameId, parentFrameId: 'main' }); deliver('Page.frameNavigated', { frame: { id: frameId, parentId: 'main', url: address, loaderId: doc.loaderId } }); addWorld(doc, true); return doc; },
    inputs: () => reached.filter(item => item.method.startsWith('Input.')),
    origins: () => [...new Set(reached.map(item => item.origin))],
  };
  const touch = (doc, method, args) => { reached.push({ method, origin: doc.origin, type: args.type }); return doc; };
  const owner = id => documents().find(doc => id?.startsWith(`object:${doc.loaderId}:`));
  const worldOf = args => {
    if (args.uniqueContextId !== undefined) {
      const doc = documents().find(item => item.worlds.has(args.uniqueContextId)); if (!doc) throw new Error('uniqueContextId not found'); return doc;
    }
    if (args.contextId === undefined) return main;
    const doc = documents().find(item => [...item.worlds.values()].some(entry => entry.id === args.contextId)); if (!doc) throw new Error('Cannot find context with specified id'); return doc;
  };
  const chrome = {
    tabs: { get: vi.fn(async id => { if (!tabs.has(id)) throw new Error('No tab'); return { ...tabs.get(id) }; }), query: vi.fn(async () => [...tabs.values()]),
      create: vi.fn(async args => { const tab = { id: 1 + tabs.size, windowId: 1, groupId: -1, title: '', ...args }; tabs.set(tab.id, tab); return { ...tab }; }),
      update: vi.fn(async id => ({ ...tabs.get(id) })), group: vi.fn(async () => 1), remove: vi.fn(async id => { tabs.delete(id); }) },
    tabGroups: { get: vi.fn(async () => ({ id: 1 })), update: vi.fn(async () => ({})) }, windows: { update: vi.fn(async () => ({})) },
    debugger: { attach: vi.fn(async () => {}), detach: vi.fn(async () => {}), sendCommand: vi.fn(async (_target, method, args = {}) => {
      await null;
      const index = hooks.findIndex(item => item.method === method); if (index >= 0) await hooks.splice(index, 1)[0].run(args);
      if (method === 'Runtime.enable') { for (const doc of documents()) addWorld(doc, true); return {}; }
      if (method === 'Page.getFrameTree') { const frameTree = tree(main); browser.answered?.(); return { frameTree }; }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: addWorld(documents().find(item => item.frameId === args.frameId), false).id };
      if (method === 'Runtime.evaluate') { const doc = touch(worldOf(args), method, args); return { result: args.returnByValue === false ? { objectId: `object:${doc.loaderId}:${++serial}` } : { value: browser.value?.(doc, args) ?? { ready: 'complete', url: doc.url } } }; }
      if (method === 'Accessibility.getFullAXTree') { const doc = touch(documents().find(item => item.frameId === args.frameId) || main, method, args); return { nodes: [{ role: { value: 'button' }, name: { value: `Button on ${doc.origin}` }, backendDOMNodeId: 7 }] }; }
      if (method === 'DOM.resolveNode') { const doc = worldOf({ contextId: args.executionContextId }); return { object: { objectId: `object:${doc.loaderId}:${++serial}` } }; }
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 7 } };
      if (method === 'Runtime.releaseObject') return {};
      if (method === 'Runtime.callFunctionOn' && args.uniqueContextId) { const doc = worldOf(args); if (args.arguments?.some(item => item.objectId && owner(item.objectId) !== doc)) throw new Error('Argument should belong to the same JavaScript world as target object'); return { result: { value: true } }; }
      if (args.objectId !== undefined) { const doc = owner(args.objectId); if (!doc) throw new Error('Cannot find context with specified id'); touch(doc, method, args); return { result: { value: browser.called?.(doc, args) ?? { ok: true, x: 10, y: 20 } } }; }
      if (method.startsWith('Input.')) { touch(main, method, args); return {}; }
      if (method === 'Page.captureScreenshot') { touch(main, method, args); return { data: Buffer.from(main.origin).toString('base64') }; }
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0, scale: 1 }, cssContentSize: { width: 800, height: 600 } };
      return {};
    }) },
  };
  const pages = new PageAdapter(chrome), controller = new BrowserController(chrome, pages);
  pages.setActivity = async () => {}; // Cosmetic, and tested separately.
  const access = new WebsiteAccess({ onRevoke: change => controller.revokeAccess(change) });
  installAccessControl(controller, pages, access);
  const run = (operation, args = {}, extra = {}) => controller.execute({ type: 'command', id: `c${++serial}`, sessionId: 'a', operation, args: operation.startsWith('page.') ? { tabId: 1, ...args } : args, ...extra });
  await run('session.start', { name: 'Task' });
  for (const origin of allowed) await access.grant({ origin, scope: 'always' });
  await run('tabs.claim', { tabId: 1 }); await run('page.frames');
  return { browser, chrome, pages, controller, access, run };
}
