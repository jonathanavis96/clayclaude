import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { FORWARDER, WslBridge, bridgeFor, defaultRoute, networkingMode, startRelay, wslAddr } from '../src/wsl-bridge.js';

/** /proc/net/route from WSL (NAT), 2026-11-30: default via 172.17.80.1 on eth0. */
const ROUTE = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n'
  + 'eth0\t00000000\t015011AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n'
  + 'eth0\t005011AC\t00000000\t0001\t0\t0\t0\t00F0FFFF\t0\t0\t0\n';

const free = () => new Promise<number>((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
/** A server on 127.0.0.1 that answers each connection with `reply` and closes. */
const answer = (port: number, reply: string) => new Promise<net.Server>((res) => { const s = net.createServer((c) => c.end(reply)); s.listen(port, '127.0.0.1', () => res(s)); });
/** Connects, returns all the bytes until the far end closes (or '' on a reset). */
const fetchAll = (port: number, host = '127.0.0.1') => new Promise<string>((res) => {
  const c = net.connect(port, host); let got = '';
  c.on('data', (d) => { got += d; }); c.on('close', () => res(got)); c.on('error', () => res(got));
});

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

describe('wslAddr', () => {
  it('reads the default route: the gateway is the Windows host', () => {
    expect(defaultRoute(ROUTE)).toEqual({ iface: 'eth0', gateway: '172.17.80.1' });
  });
  it('pairs it with the interface address', () => {
    const ifaces = () => ({ eth0: [{ address: '172.17.83.162', family: 'IPv4', internal: false }] }) as never;
    expect(wslAddr(() => ROUTE, ifaces)).toEqual({ ip: '172.17.83.162', gateway: '172.17.80.1' });
  });
  it('gives up without a default route', () => {
    expect(wslAddr(() => ROUTE.split('\n').filter((l) => !l.includes('015011AC')).join('\n'))).toBeUndefined();
  });
});

describe('startRelay', () => {
  /** Connects, sends `first`, returns all the bytes until the far end closes. */
  const send = (port: number, first: string) => new Promise<string>((res) => {
    const c = net.connect(port, '127.0.0.1', () => c.write(first)); let got = '';
    c.on('data', (d) => { got += d; }); c.on('close', () => res(got)); c.on('error', () => res(got));
  });
  it('relays a connection that opens with the secret, passing on only what follows it', async () => {
    const [port, target] = [await free(), await free()];
    let seen = '';
    const daemon = net.createServer((c) => c.on('data', (d) => { seen += d; if (seen.includes('\r\n\r\n')) c.end('board'); }));
    await new Promise<void>((r) => daemon.listen(target, '127.0.0.1', r)); cleanup.push(() => daemon.close());
    const relay = await startRelay('127.0.0.1', port, '127.0.0.1', 'k'.repeat(32), target); cleanup.push(() => relay.close());
    expect(await send(port, `${'k'.repeat(32)}\nGET / HTTP/1.1\r\n\r\n`)).toBe('board');
    expect(seen).toBe('GET / HTTP/1.1\r\n\r\n');
  });
  it('closes a connection with the wrong secret, or none, without touching the daemon', async () => {
    const [port, target] = [await free(), await free()];
    let reached = false;
    const daemon = net.createServer((c) => { reached = true; c.end('board'); });
    await new Promise<void>((r) => daemon.listen(target, '127.0.0.1', r)); cleanup.push(() => daemon.close());
    const relay = await startRelay('127.0.0.1', port, '127.0.0.1', 'k'.repeat(32), target); cleanup.push(() => relay.close());
    expect(await send(port, `${'x'.repeat(32)}\nGET / HTTP/1.1\r\n\r\n`)).toBe('');
    expect(await send(port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')).toBe('');
    expect(reached).toBe(false);
  });
  it('closes a connection from any other address without touching the daemon', async () => {
    const [port, target] = [await free(), await free()];
    let reached = false;
    const daemon = net.createServer((c) => { reached = true; c.end('board'); });
    await new Promise<void>((r) => daemon.listen(target, '127.0.0.1', r)); cleanup.push(() => daemon.close());
    const relay = await startRelay('127.0.0.1', port, '172.17.80.1', 'k'.repeat(32), target); cleanup.push(() => relay.close());
    expect(await fetchAll(port)).toBe('');
    expect(reached).toBe(false);
  });
});

describe('FORWARDER (the script node.exe runs)', () => {
  it('forwards 127.0.0.1 to the target behind the secret from its stdin, and exits when its stdin closes', async () => {
    const [listen, target] = [await free(), await free()];
    let seen = '';
    const daemon = net.createServer((c) => c.on('data', (d) => { seen += d; if (seen.includes('hello')) c.end('through'); }));
    await new Promise<void>((r) => daemon.listen(target, '127.0.0.1', r)); cleanup.push(() => daemon.close());
    const child = spawn(process.execPath, ['-e', FORWARDER, String(listen), '127.0.0.1', String(target)], { stdio: ['pipe', 'pipe', 'pipe'] });
    cleanup.push(() => child.kill());
    child.stdin.write('s3cret\n');
    await new Promise<void>((r) => child.stdout.on('data', (d) => { if (String(d).includes('listening')) r(); }));
    const got = await new Promise<string>((res) => { const c = net.connect(listen, '127.0.0.1', () => c.write('hello')); let g = ''; c.on('data', (d) => { g += d; }); c.on('close', () => res(g)); });
    expect(got).toBe('through');
    expect(seen).toBe('s3cret\nhello');
    const exited = new Promise<number | null>((r) => child.on('exit', r));
    child.stdin.end();
    expect(await exited).toBe(0);
  });
  it('exits 2 when the port is taken', async () => {
    const taken = await free();
    const holder = await answer(taken, ''); cleanup.push(() => holder.close());
    const child = spawn(process.execPath, ['-e', FORWARDER, String(taken), '127.0.0.1', '1'], { stdio: ['pipe', 'pipe', 'pipe'] });
    cleanup.push(() => child.kill());
    child.stdin.write('s3cret\n');
    expect(await new Promise((r) => child.on('exit', r))).toBe(2);
  });
});

/** A fake node.exe: emits what the test says, records kills. */
function fakeChild() {
  const c = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; stdin: { end: () => void }; kill: () => boolean; killed: boolean; secret?: string };
  c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.killed = false;
  c.stdin = { end: () => {}, on: () => {}, write: (d: string) => { c.secret = d; } } as never; c.kill = () => { c.killed = true; return true; };
  return c;
}

describe('WslBridge', () => {
  const addr = { ip: '172.17.83.162', gateway: '172.17.80.1' };
  function make(o: { addr?: () => typeof addr | undefined; relayFails?: boolean } = {}) {
    const children: ReturnType<typeof fakeChild>[] = [];
    const relays: { ip: string; closed: boolean }[] = [];
    const logs: string[] = [];
    const secrets: string[] = [];
    const b = new WslBridge({
      port: 8420, winPort: 8423, nodeExe: 'node.exe', log: (m) => logs.push(m), startTimeoutMs: 0,
      addr: o.addr ?? (() => addr),
      spawnNode: (args) => { expect(args.slice(2)).toEqual(['8423', (o.addr?.() ?? addr).ip, '8423']); const c = fakeChild(); children.push(c); return c as unknown as ChildProcess; },
      relay: async (ip, port, _allow, secret) => { expect(port).toBe(8423); secrets.push(secret); if (o.relayFails) throw new Error('EADDRNOTAVAIL'); const r = { ip, closed: false }; relays.push(r); return { close: () => { r.closed = true; } }; },
    });
    return { b, children, relays, logs, secrets };
  }
  it('is up once the relay listens and node.exe says it is listening', async () => {
    const { b, children, relays, secrets } = make();
    await b.tick();
    expect(secrets[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(children[0]!.secret).toBe(`${secrets[0]}\n`);    // on stdin, the same one the relay wants
    expect(relays).toHaveLength(1); expect(children).toHaveLength(1);
    expect(b.up).toBe(false);
    children[0]!.stdout.emit('data', Buffer.from('listening\n'));
    expect(b.up).toBe(true);
  });
  it('starts node.exe again after it exits, logging the failure once', async () => {
    const { b, children, logs } = make();
    await b.tick();
    children[0]!.stdout.emit('data', Buffer.from('listening\n'));
    children[0]!.stderr.emit('data', Buffer.from('listen EADDRINUSE 127.0.0.1:8423'));
    children[0]!.emit('exit', 2);
    expect(b.up).toBe(false);
    await b.tick();
    children[1]!.emit('exit', 2);
    await b.tick();
    expect(children).toHaveLength(3);
    expect(logs.filter((l) => l.includes('exited'))).toHaveLength(1);
    expect(logs.find((l) => l.includes('exited'))).toContain('EADDRINUSE');
  });
  it('starts node.exe again when it never says listening (a hung interop socket)', async () => {
    const { b, children } = make();
    await b.tick();
    await new Promise((r) => setTimeout(r, 2));
    await b.tick();
    expect(children[0]!.killed).toBe(true);
    expect(children).toHaveLength(2);
  });
  it('moves both ends when the WSL address changes', async () => {
    let cur = addr;
    const { b, children, relays } = make({ addr: () => cur });
    await b.tick();
    children[0]!.stdout.emit('data', Buffer.from('listening\n'));
    cur = { ip: '172.20.1.5', gateway: '172.20.0.1' };
    await b.tick();
    expect(relays[0]!.closed).toBe(true); expect(relays[1]!.ip).toBe('172.20.1.5');
    expect(children[0]!.killed).toBe(true); expect(children).toHaveLength(2);
  });
  it('stays down, and starts no node.exe, while the relay cannot listen', async () => {
    const { b, children, logs } = make({ relayFails: true });
    await b.tick(); await b.tick();
    expect(children).toHaveLength(0); expect(b.up).toBe(false);
    expect(logs.filter((l) => l.includes('cannot listen'))).toHaveLength(1);
  });
  it('stop() ends node.exe and closes the relay', async () => {
    const { b, children, relays } = make();
    await b.tick();
    b.stop();
    expect(children[0]!.killed).toBe(true); expect(relays[0]!.closed).toBe(true);
  });
});

describe('bridgeFor', () => {
  const base = { windowsAdb: true, enabled: true, nodeExe: '/mnt/c/node.exe', port: 8420, winPort: 8423, log: () => {} };
  it('applies only to a Windows adb under WSL, when on, with node.exe present', () => {
    expect(bridgeFor(base, () => true)).toBeInstanceOf(WslBridge);
    expect(bridgeFor({ ...base, windowsAdb: false }, () => true)).toBeUndefined();
    expect(bridgeFor({ ...base, enabled: false }, () => true)).toBeUndefined();
    expect(bridgeFor(base, () => false)).toBeUndefined();
  });

  it('applies only under NAT networking: mirrored or bridged has no gateway that is the Windows host', () => {
    // Mirrored: the default gateway is the LAN router, so the relay would refuse the Windows forwarder while the bridge
    // reported itself up and the reverse moved off a localhost path that works (mirrored forwards localhost itself).
    const logs: string[] = [];
    const o = { ...base, log: (m: string) => logs.push(m) };
    expect(bridgeFor(o, () => true, () => 'nat')).toBeInstanceOf(WslBridge);
    expect(bridgeFor(o, () => true, () => 'mirrored')).toBeUndefined();
    expect(bridgeFor(o, () => true, () => 'bridged')).toBeUndefined();
    expect(logs.join('\n')).toMatch(/WSL bridge off: WSL networking is mirrored/);
    // No wslinfo (WSL from before mirrored networking existed): NAT was the only mode.
    expect(bridgeFor(o, () => true, () => undefined)).toBeInstanceOf(WslBridge);
  });
});

describe('networkingMode', () => {
  it('reads wslinfo, lower-cased; undefined when wslinfo is missing or fails', () => {
    expect(networkingMode(() => 'NAT\n')).toBe('nat');
    expect(networkingMode(() => 'mirrored\n')).toBe('mirrored');
    expect(networkingMode(() => { throw new Error('ENOENT'); })).toBeUndefined();
    expect(networkingMode(() => '')).toBeUndefined();
  });
});
