import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it('clears a connection error after reconnecting but keeps an error about an action', async () => {
  const elements = new Map(); let poll;
  const element = id => { if (!elements.has(id)) elements.set(id, { id, hidden: true, textContent: '', listeners: {}, addEventListener(name, run) { this.listeners[name] = run; }, replaceChildren() {}, append() {} }); return elements.get(id); };
  let status = { state: 'connected', port: 43187, mode: 'manual', sessions: [] };
  const sendMessage = vi.fn(async message => message.type === 'stop' ? { ok: false, error: 'Could not stop.' } : { ok: true, value: message.type === 'settings' ? { port: 43187, mode: 'manual' } : status });
  vi.stubGlobal('document', { getElementById: element, createElement: () => element(Symbol('new')) });
  vi.stubGlobal('chrome', { runtime: { sendMessage } }); vi.stubGlobal('setInterval', run => { poll = async () => { run(); await new Promise(resolve => setTimeout(resolve)); }; });
  await import('../extension/ui.js'); const shown = () => element('error').hidden ? '' : element('error').textContent;
  status = { ...status, state: 'disconnected', error: 'Cannot reach the local bridge.' }; await poll(); expect(shown()).toBe('Cannot reach the local bridge.');
  status = { ...status, state: 'connected', error: '' }; await poll(); expect(shown()).toBe('');
  sendMessage.mockImplementationOnce(async () => { throw new Error('The extension is unavailable.'); }); await poll(); expect(shown()).toBe('The extension is unavailable.');
  await poll(); expect(shown()).toBe('');
  await element('stop-all').listeners.click(); expect(shown()).toBe('Could not stop.'); await poll(); expect(shown()).toBe('Could not stop.');
});
