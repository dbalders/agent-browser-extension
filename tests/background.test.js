import { describe, expect, it, vi } from 'vitest';

describe('extension connection lifecycle', () => {
  it('cancels a stale connection attempt after Disconnect and allows a new explicit connection', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const token = 'x'.repeat(32);
    let settings = { enabled: true, port: 43187, token };
    let releaseSettings; const staleSettings = new Promise(resolve => { releaseSettings = resolve; });
    let settingsRead; const began = new Promise(resolve => { settingsRead = resolve; });
    let reads = 0; let messageListener;
    const event = () => ({ addListener: vi.fn() });
    const chrome = {
      storage: {
        session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
        local: {
          get: vi.fn(key => {
            if (key !== 'bridgeSettings') return Promise.resolve({});
            if (++reads === 1) { settingsRead(); return staleSettings; }
            return Promise.resolve({ bridgeSettings: { ...settings } });
          }),
          set: vi.fn(async value => { if (value.bridgeSettings) settings = { ...value.bridgeSettings }; }),
        },
      },
      runtime: {
        id: 'a'.repeat(32), getURL: file => `chrome-extension://${'a'.repeat(32)}/${file}`,
        onMessage: { addListener: listener => { messageListener = listener; } },
        onInstalled: event(), onStartup: event(),
      },
      action: { setBadgeText: vi.fn(async () => {}), setBadgeBackgroundColor: vi.fn(async () => {}) },
      alarms: { create: vi.fn(async () => {}), onAlarm: event() },
      tabs: { onCreated: event(), onRemoved: event(), onUpdated: event() },
      debugger: { onEvent: event(), onDetach: event() },
      webNavigation: { onCreatedNavigationTarget: event() },
      downloads: { onCreated: event() },
    };
    const sockets = [];
    class Socket {
      static OPEN = 1; static CONNECTING = 0;
      constructor() { this.readyState = Socket.CONNECTING; this.sent = []; sockets.push(this); }
      send(data) { this.sent.push(JSON.parse(data)); }
      close() { this.readyState = 3; this.onclose?.(); }
      open() { this.readyState = Socket.OPEN; this.onopen(); }
    }
    const send = message => new Promise(resolve => messageListener(message, { id: chrome.runtime.id, url: chrome.runtime.getURL('options.html') }, resolve));
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('WebSocket', Socket);
    try {
      await import('../extension/background.js');
      await began;
      const stale = { ...settings };
      expect(await send({ type: 'disconnect' })).toMatchObject({ ok: true, value: { state: 'disconnected' } });
      expect(settings.enabled).toBe(false);
      releaseSettings({ bridgeSettings: stale });
      await staleSettings;
      expect(sockets).toHaveLength(0);
      expect(await send({ type: 'status' })).toMatchObject({ ok: true, value: { state: 'disconnected' } });

      expect(await send({ type: 'connect', port: 43187, token })).toMatchObject({ ok: true, value: { state: 'connecting' } });
      expect(sockets).toHaveLength(1);
      sockets[0].open();
      await sockets[0].onmessage({ data: JSON.stringify({ type: 'command', id: 'new-task', sessionId: 'new-task', operation: 'session.start', args: { name: 'New task' } }) });
      expect(sockets[0].sent.at(-1)).toMatchObject({ type: 'result', id: 'new-task', result: { sessionId: 'new-task' } });
      expect(await send({ type: 'disconnect' })).toMatchObject({ ok: true, value: { state: 'disconnected' } });
    } finally {
      vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules();
    }
  });

  it.each(['', 'Companion'])('auto-pairs with a single-use ticket, handles 4409 and respects Disconnect (approval app %s)', async approvalApp => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.doMock('../extension/build-config.js', () => ({
      APPROVAL_APP: approvalApp,
      DISPLAY_NAME: 'Companion Browser',
      DEFAULT_PORT: 43188,
      BRAND_COLOR: '#123456',
      NATIVE_HOST_NAME: 'org.example.companion.browser',
    }));
    let settings;
    let messageListener;
    const ticket = 't'.repeat(43);
    const sendNativeMessage = vi.fn(async () => ({ version: 1, type: 'pair', status: 'ready', port: 43188, ticket, expiresInMs: 30000 }));
    const event = () => ({ addListener: vi.fn() });
    const chrome = {
      storage: {
        session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
        local: {
          get: vi.fn(async key => (key === 'bridgeSettings' && settings ? { bridgeSettings: { ...settings } } : {})),
          set: vi.fn(async value => { if (value.bridgeSettings) settings = { ...value.bridgeSettings }; }),
        },
      },
      runtime: {
        id: 'a'.repeat(32), getURL: file => `chrome-extension://${'a'.repeat(32)}/${file}`,
        onMessage: { addListener: listener => { messageListener = listener; } },
        onInstalled: event(), onStartup: event(),
        sendNativeMessage,
      },
      action: { setBadgeText: vi.fn(async () => {}), setBadgeBackgroundColor: vi.fn(async () => {}) },
      alarms: { create: vi.fn(async () => {}), onAlarm: event() },
      tabs: { onCreated: event(), onRemoved: event(), onUpdated: event() },
      debugger: { onEvent: event(), onDetach: event() },
      webNavigation: { onCreatedNavigationTarget: event() },
      downloads: { onCreated: event() },
    };
    const sockets = [];
    class Socket {
      static OPEN = 1; static CONNECTING = 0;
      constructor(url) { this.url = url; this.readyState = Socket.CONNECTING; this.sent = []; sockets.push(this); }
      send(data) { this.sent.push(JSON.parse(data)); }
      close(code) { this.readyState = 3; this.onclose?.({ code }); }
      open() { this.readyState = Socket.OPEN; this.onopen(); }
    }
    const send = message => new Promise(resolve => messageListener(message, { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') }, resolve));
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('WebSocket', Socket);
    try {
      await import('../extension/background.js');
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      expect(sendNativeMessage).toHaveBeenCalledWith('org.example.companion.browser', { version: 1, type: 'pair' });
      expect(sockets[0].url).toBe('ws://127.0.0.1:43188/extension');
      sockets[0].open();
      if (approvalApp) {
        const { hostProof } = await import('../extension/host-access.js');
        await vi.waitFor(() => expect(sockets[0].sent[0]?.type).toBe('host.hello'));
        expect(sockets[0].sent[0]).not.toHaveProperty('profileId');
        const { nonce } = sockets[0].sent[0];
        // A program relaying from another port cannot reuse this proof.
        expect(sockets[0].sent[0].proof).toBe(await hostProof(ticket, 43188, 'identify', nonce, ''));
        expect(sockets[0].sent[0].proof).not.toBe(await hostProof(ticket, 43189, 'identify', nonce, ''));
        const serverNonce = crypto.randomUUID();
        const proof = await hostProof(ticket, 43188, 'desktop', nonce, serverNonce);
        await sockets[0].onmessage({ data: JSON.stringify({ type: 'host.challenge', nonce: serverNonce, proof }) });
        expect(sockets[0].sent.at(-1)).toMatchObject({ type: 'hello', proof: await hostProof(ticket, 43188, 'extension', nonce, serverNonce) });
        const { profileId } = sockets[0].sent.at(-1);
        expect(profileId).toMatch(/^[0-9a-f-]{36}$/);
        expect(chrome.storage.local.set).toHaveBeenCalledWith({ hostProfileId: profileId });
        expect(JSON.stringify(await send({ type: 'status' }))).not.toContain(profileId);
        expect(JSON.stringify(sockets[0].sent)).not.toContain(ticket);
      } else expect(sockets[0].sent[0]).toEqual({ type: 'hello', version: 1, browser: 'Chrome', ticket });
      // Still connecting until hello_ack confirms ticket authentication.
      expect(await send({ type: 'status' })).toMatchObject({ ok: true, value: { state: 'connecting', mode: 'auto', nativePairing: true } });
      await sockets[0].onmessage({ data: JSON.stringify({ type: 'hello_ack', version: 1 }) });
      expect(await send({ type: 'status' })).toMatchObject({ ok: true, value: { state: 'connected', port: 43188, mode: 'auto' } });
      if (approvalApp) {
        expect(sockets[0].sent.at(-1)).toMatchObject({ type: 'access.state', state: { pending: [], allowAll: false } });
        for (const type of ['access.grant', 'access.block', 'access.allowAll', 'access.revoke']) {
          expect(await send({ type, origin: 'https://example.org', scope: 'always', enabled: true })).toMatchObject({ ok: false });
        }
      }
      // Ticket is never persisted to extension storage.
      expect(JSON.stringify(settings ?? {})).not.toContain(ticket);

      // Multi-profile conflict (4409) transitions to busy and avoids 5s retry storms.
      sockets[0].close(4409);
      expect(await send({ type: 'status' })).toMatchObject({ ok: true, value: { state: 'busy' } });
      await vi.advanceTimersByTimeAsync(15000);
      expect(sendNativeMessage).toHaveBeenCalledTimes(1);

      // Explicit Disconnect persists off and suppresses further retries.
      expect(await send({ type: 'disconnect' })).toMatchObject({ ok: true, value: { state: 'disconnected', mode: 'off' } });
      expect(settings).toMatchObject({ enabled: false, mode: 'off' });

      // Disconnect must be able to cancel a user-initiated pairing while the host is still busy.
      let finishPairing;
      sendNativeMessage.mockImplementationOnce(() => new Promise(resolve => { finishPairing = resolve; }));
      const reconnect = send({ type: 'connect.auto' });
      await vi.waitFor(() => expect(finishPairing).toBeTypeOf('function'));
      const stopping = send({ type: 'disconnect' });
      await vi.waitFor(() => expect(settings).toMatchObject({ enabled: false, mode: 'off' }));
      expect(await stopping).toMatchObject({ ok: true, value: { state: 'disconnected' } });
      finishPairing({ status: 'ready', port: 43188, ticket });
      expect(await reconnect).toMatchObject({ ok: true, value: { state: 'disconnected', mode: 'off' } });
      expect(sockets).toHaveLength(1);
    } finally {
      vi.doUnmock('../extension/build-config.js');
      vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules();
    }
  });
});
