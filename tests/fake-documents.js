// Chrome announces every execution context with a browser-unique ID next to a
// small numeric one, which it reuses between documents and sites.
let serial = 0;
export const world = (frameId, id, { isDefault = true, origin = '', uniqueId = `unique-${++serial}` } = {}) => ({
  context: { id, uniqueId, origin, name: '', auxData: { isDefault, frameId, type: isDefault ? 'default' : 'isolated' } },
});
// Announce the default context of each document in a frame tree.
export function announce(emit, source, tree, id = 1) {
  if (!tree?.frame) return;
  const visit = (node, inheritedOrigin) => {
    const origin = /^https?:/.test(node.frame.url) ? new URL(node.frame.url).origin : inheritedOrigin;
    emit(source, 'Runtime.executionContextCreated', world(node.frame.id, id++, { origin }));
    for (const child of node.childFrames || []) visit(child, origin);
  };
  visit(tree, '');
}
