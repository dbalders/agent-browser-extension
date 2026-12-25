import { describe, expect, it, vi } from 'vitest';
import { WebsiteAccess } from '../extension/access.js';
import { installHostAccess } from '../extension/host-access.js';

const origin = 'https://site.example:8100';
const sessionId = 'example-task';
function setup() {
  const access = new WebsiteAccess({ approvalApp: 'Desktop' });
  const messages = [];
  const controller = { stop: vi.fn(), execute: vi.fn(), session: vi.fn() };
  const host = installHostAccess(controller, access, data => { messages.push(JSON.parse(data)); return true; });
  const wait = (capability = 'ordinary') => {
    try { access.check(origin, sessionId, capability, 'Check hours'); }
    catch (error) { return access.waitForDecision(error, Date.now() + 10000); }
    throw new Error('expected access to require approval');
  };
  const decide = decision => host.change({ action: 'decide', requestId: messages.at(-1).state.pending[0].requestId, decision });
  return { access, controller, host, messages, wait, decide };
}

describe('paired desktop approvals', () => {
  it('binds a single-use decision to the actual task, origin and capability', async () => {
    const { access, host, messages, wait, decide } = setup();
    const pending = wait();
    const [request] = messages.at(-1).state.pending;
    expect(request).toMatchObject({ origin, sessionId, capability: 'ordinary', taskName: 'Check hours' });
    await host.change({ action: 'decide', decision: 'once', requestId: request.requestId, origin: 'https://wrong.example', sessionId: 'wrong' });
    await pending;
    expect(access.allows(origin, sessionId)).toBe(true);
    expect(access.allows(origin, 'other')).toBe(false);
    expect(access.allows(origin, sessionId, 'debug')).toBe(false);
    await expect(host.change({ action: 'decide', decision: 'always', requestId: request.requestId })).rejects.toMatchObject({ code: 'ACCESS_CHANGED' });
    const debug = wait('debug');
    await decide('deny');
    await expect(debug).rejects.toMatchObject({ code: 'SITE_ACCESS_DENIED' });
    expect(access.allows(origin, sessionId, 'debug')).toBe(false);
    host.clear();
    expect(access.allows(origin, sessionId)).toBe(false);
  });

  it('distinguishes debug-only revocation from revoking browsing under allow-all', async () => {
    const { access, host, wait, messages, decide } = setup();
    await host.change({ action: 'allowAll', enabled: true });
    await access.grant({ origin, capability: 'debug', scope: 'always' });
    await host.change({ action: 'revoke', origin, capability: 'debug' });
    const debug = wait('debug');
    expect(messages.at(-1).state.pending[0].canRemember).toBe(true);
    await decide('always'); await debug;
    await host.change({ action: 'revoke', origin, capability: 'ordinary' });
    const ordinary = wait();
    await decide('once'); await ordinary;
    const temporary = wait('debug');
    expect(messages.at(-1).state.pending[0].canRemember).toBe(false);
    await expect(decide('always')).rejects.toMatchObject({ code: 'SITE_ACCESS_REQUIRED' });
    await decide('once'); await temporary;
  });

  it('removes a saved site from the desktop', async () => {
    const { access, host } = setup(); await access.grant({ origin: 'https://saved.test', scope: 'always' });
    await host.change({ action: 'forget', origin: 'https://saved.test' }); expect(access.snapshot().sites).toEqual([]);
  });
  it('shares one prompt, respects saved blocks, and allows revoking a saved grant', async () => {
    const { access, host, messages, wait, decide } = setup();
    const first = wait(), second = wait();
    expect(messages).toHaveLength(1);
    await decide('always');
    await Promise.all([first, second]);
    expect(access.allows(origin, 'other')).toBe(true);
    await host.change({ action: 'revoke', origin, capability: 'ordinary' });
    expect(access.allows(origin, 'other')).toBe(false);
    const third = wait();
    await decide('block');
    await expect(third).rejects.toMatchObject({ code: 'SITE_ACCESS_DENIED' });
    expect(() => access.check(origin, 'other')).toThrow(/blocked/);
  });

  it.each(['disconnect', 'stop', 'end'])('cancels outstanding decisions on %s', async action => {
    const { access, host, controller, messages, wait } = setup();
    const pending = wait();
    const { requestId } = messages.at(-1).state.pending[0];
    if (action === 'stop') controller.stop();
    else if (action === 'end') controller.execute({ type: 'command', operation: 'session.end', sessionId });
    else host.clear();
    await expect(pending).rejects.toMatchObject({ code: 'SITE_ACCESS_DENIED' });
    await expect(host.change({ action: 'decide', decision: 'once', requestId })).rejects.toMatchObject({ code: 'ACCESS_CHANGED' });
    expect(access.allows(origin, sessionId)).toBe(false);
  });
});
