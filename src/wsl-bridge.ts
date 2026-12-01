/**
 * The tablet's path under WSL (NAT networking) without wslrelay.
 *
 * A Windows adb.exe applies `adb reverse` on Windows, so the tablet's connections arrive at Windows 127.0.0.1. WSL's
 * localhost forwarding (wslrelay.exe) carries those on to the daemon's 127.0.0.1 in WSL, and when wslrelay dies or
 * hangs, every Windows-to-WSL localhost connection is refused and the board shows "Disconnected" with the cable, adb
 * and the daemon all fine (2026-11-30). Only a WSL restart brings wslrelay back.
 *
 * So the daemon carries the tablet's traffic itself, along a path it can watch:
 *   tablet :port  --adb reverse-->  Windows 127.0.0.1:winPort  --node.exe (this file's FORWARDER)-->
 *   WSL eth0 address :winPort  --relay below, Windows host's address only-->  127.0.0.1:port (the daemon)
 * The relay is on winPort, not the daemon's port, so a LAN forward a user points at the WSL address and the daemon's
 * port (README, LAN mode) still reaches the daemon itself and its token check, never this relay.
 * The Windows end is a node.exe the daemon starts through interop. It exits when its stdin closes, so it never
 * outlives the daemon. The WSL end lets a connection through only when it comes from the Windows host (the default
 * gateway) and opens with this start's secret, which the daemon hands node.exe on its stdin. So it lets in no more
 * than wslrelay did (whatever runs on Windows), and under mirrored or bridged networking, where the gateway is the
 * LAN's router, traffic through the router still cannot pass.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { networkInterfaces } from 'node:os';

/** Where Node's Windows installer puts node.exe. */
export const WINDOWS_NODE = '/mnt/c/Program Files/nodejs/node.exe';

/**
 * Runs on Windows under node.exe as `node.exe -e FORWARDER <listenPort> <targetHost> <targetPort>`, the secret as
 * the first line of its stdin. Listens on Windows 127.0.0.1 only, and opens each connection to the target with the
 * secret and a newline. Prints "listening" once bound; exits 2 if it cannot bind, 0 when its stdin closes.
 */
export const FORWARDER = [
  "const net=require('net');const [lp,th,tp]=process.argv.slice(1);let key='';let started=false;",
  "const go=()=>{started=true;",
  'const s=net.createServer((c)=>{const u=net.connect(+tp,th);u.write(key+"\\n");let done=false;',
  'const end=()=>{if(done)return;done=true;c.destroy();u.destroy();};',
  "c.on('error',end);u.on('error',end);c.on('close',end);u.on('close',end);c.pipe(u);u.pipe(c);});",
  "s.on('error',(e)=>{console.error(e.message);process.exit(2);});",
  "s.listen(+lp,'127.0.0.1',()=>console.log('listening'));};",
  "process.stdin.on('data',(d)=>{if(started)return;key+=d;const i=key.indexOf('\\n');if(i>=0){key=key.slice(0,i).trim();go();}});",
  "process.stdin.on('end',()=>process.exit(0));process.stdin.on('error',()=>process.exit(0));process.stdin.resume();",
].join('');

/** The default route's interface and gateway, from /proc/net/route (addresses are little-endian hex). */
export function defaultRoute(table: string): { iface: string; gateway: string } | undefined {
  for (const line of table.split('\n').slice(1)) {
    const [iface, dest, gw, flags] = line.trim().split(/\s+/);
    if (!iface || dest !== '00000000' || !gw || !(parseInt(flags ?? '0', 16) & 2)) continue;
    const n = parseInt(gw, 16);
    return { iface, gateway: [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24].join('.') };
  }
  return undefined;
}

export interface WslAddr { ip: string; gateway: string }

/** This WSL's address on the network Windows reaches it on, and the Windows host's address there (the gateway). */
export function wslAddr(read: () => string = () => readFileSync('/proc/net/route', 'utf8'), ifaces = networkInterfaces): WslAddr | undefined {
  let route;
  try { route = defaultRoute(read()); } catch { return undefined; }
  if (!route) return undefined;
  const ip = ifaces()[route.iface]?.find((a) => a.family === 'IPv4' && !a.internal)?.address;
  return ip ? { ip, gateway: route.gateway } : undefined;
}

const plain = (a: string | undefined) => (a ?? '').replace(/^::ffff:/, '');

/**
 * Listens on ip:port and relays to 127.0.0.1:targetPort each connection that comes from `allow` and opens with
 * `secret` and a newline (the secret is not passed on). Any other connection is closed without reaching the daemon.
 */
export function startRelay(ip: string, port: number, allow: string, secret: string, targetPort = port): Promise<net.Server> {
  const want = Buffer.from(`${secret}\n`);
  const srv = net.createServer((c) => {
    if (plain(c.remoteAddress) !== allow) { c.destroy(); return; }
    c.setTimeout(5000, () => c.destroy());   // the secret comes at once or not at all
    let head = Buffer.alloc(0);
    const onHead = (d: Buffer) => {
      head = Buffer.concat([head, d]);
      if (head.length < want.length) return;
      c.off('data', onHead); c.pause(); c.setTimeout(0);
      if (!timingSafeEqual(head.subarray(0, want.length), want)) { c.destroy(); return; }
      const u = net.connect(targetPort, '127.0.0.1');
      let done = false;
      const end = () => { if (done) return; done = true; c.destroy(); u.destroy(); };
      for (const s of [c, u]) { s.on('error', end); s.on('close', end); }
      const rest = head.subarray(want.length);
      if (rest.length) u.write(rest);
      c.pipe(u); u.pipe(c);
    };
    c.on('data', onHead);
    c.on('error', () => c.destroy());
  });
  return new Promise((res, rej) => { srv.once('error', rej); srv.listen(port, ip, () => { srv.off('error', rej); res(srv); }); });
}

export interface WslBridgeOpts {
  /** The daemon's port: the tablet's end of the reverse, and where the relay delivers. */
  port: number;
  /** The Windows 127.0.0.1 port node.exe listens on (the host end of the reverse), and the relay's port on the WSL address. */
  winPort: number;
  nodeExe: string;
  log?: (msg: string) => void;
  addr?: () => WslAddr | undefined;
  spawnNode?: (args: string[]) => ChildProcess;
  relay?: (ip: string, port: number, allow: string, secret: string) => Promise<{ close: () => void }>;
  /** How long node.exe gets to say "listening" before it is started again (a hung interop socket never answers). */
  startTimeoutMs?: number;
}

/**
 * Keeps both ends up: `tick()` (every 3 s from `start()`) starts whichever is down, and moves both when the WSL
 * address changes. Logs once per stretch of failure, not every tick.
 */
export class WslBridge {
  private timer?: NodeJS.Timeout;
  private child?: ChildProcess;
  private childReady = false;
  private childStarted = 0;
  private relay?: { close: () => void };
  private at?: WslAddr;
  private failing = new Set<string>();
  private busy = false;
  private stopped = false;
  private log: (m: string) => void;
  /** New at each daemon start; node.exe gets it on stdin, never on its command line. */
  private readonly secret = randomBytes(16).toString('hex');

  constructor(private o: WslBridgeOpts) { this.log = o.log ?? ((m) => console.log(m)); }

  /** True once both ends have come up at least once since the last failure. */
  get up() { return !!this.relay && this.childReady; }

  private once(key: string, msg: string) { if (!this.failing.has(key)) { this.failing.add(key); this.log(msg); } }
  private ok(key: string, msg?: string) { if (this.failing.delete(key) && msg) this.log(msg); }

  async tick(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      const addr = (this.o.addr ?? wslAddr)();
      if (!addr) { this.once('addr', 'clayclaude: WSL bridge: cannot find the WSL address; the tablet relies on WSL localhost forwarding'); return; }
      this.ok('addr');
      if (this.at && (this.at.ip !== addr.ip || this.at.gateway !== addr.gateway)) {
        this.log(`clayclaude: WSL bridge: the WSL address moved from ${this.at.ip} to ${addr.ip}; restarting it`);
        this.closeRelay(); this.killChild();
      }
      this.at = addr;
      if (!this.relay) {
        try {
          this.relay = await (this.o.relay ?? ((ip, p, allow, key) => startRelay(ip, p, allow, key, this.o.port)))(addr.ip, this.o.winPort, addr.gateway, this.secret);
          this.ok('relay', `clayclaude: WSL bridge: relay on ${addr.ip}:${this.o.winPort} is back`);
        } catch (e) {
          this.once('relay', `clayclaude: WSL bridge: cannot listen on ${addr.ip}:${this.o.winPort}: ${e instanceof Error ? e.message : String(e)}`);
          return;
        }
      }
      if (this.child && !this.childReady && Date.now() - this.childStarted > (this.o.startTimeoutMs ?? 10_000)) {
        this.once('node', `clayclaude: WSL bridge: ${this.o.nodeExe} did not start listening on Windows 127.0.0.1:${this.o.winPort}; starting it again`);
        this.killChild();
      }
      if (!this.child) this.startChild(addr.ip);
    } finally { this.busy = false; }
  }

  private startChild(ip: string) {
    const args = ['-e', FORWARDER, String(this.o.winPort), ip, String(this.o.winPort)];
    let child: ChildProcess;
    try {
      child = (this.o.spawnNode ?? ((a) => spawn(this.o.nodeExe, a, { stdio: ['pipe', 'pipe', 'pipe'] })))(args);
    } catch (e) {
      this.once('node', `clayclaude: WSL bridge: cannot start ${this.o.nodeExe}: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.child = child; this.childReady = false; this.childStarted = Date.now();
    child.stdin?.on('error', () => { /* it exited; the exit handler starts another */ });
    child.stdin?.write(`${this.secret}\n`);
    let err = '';
    child.stdout?.on('data', (d: Buffer) => {
      if (!this.childReady && d.toString().includes('listening')) {
        this.childReady = true;
        this.ok('node');
        this.log(`clayclaude: WSL bridge up: Windows 127.0.0.1:${this.o.winPort} -> ${ip}:${this.o.winPort} -> 127.0.0.1:${this.o.port}`);
      }
    });
    child.stderr?.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-300); });
    child.on('error', (e) => { this.once('node', `clayclaude: WSL bridge: ${this.o.nodeExe}: ${e.message}`); });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = undefined; this.childReady = false;
      if (!this.stopped) this.once('node', `clayclaude: WSL bridge: ${this.o.nodeExe} exited (${code ?? 'signal'})${err.trim() ? `: ${err.trim()}` : ''}; starting it again`);
    });
  }

  private killChild() {
    const c = this.child;
    this.child = undefined; this.childReady = false;
    if (c) { c.stdin?.end(); c.kill(); }
  }
  private closeRelay() { this.relay?.close(); this.relay = undefined; }

  start() { if (this.timer) return; void this.tick(); this.timer = setInterval(() => void this.tick(), 3000); }
  stop() { this.stopped = true; clearInterval(this.timer); this.timer = undefined; this.killChild(); this.closeRelay(); }
}

/** WSL's networking mode from `wslinfo --networking-mode` ("nat", "mirrored", ...), or undefined when that cannot be read. */
export function networkingMode(run: () => string = () => execFileSync('wslinfo', ['--networking-mode'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] })): string | undefined {
  try {
    const mode = run().trim().toLowerCase();
    return mode || undefined;
  } catch { return undefined; }
}

/**
 * The bridge for this daemon, or undefined when it does not apply: not a Windows adb under WSL, turned off, no node.exe,
 * or WSL networking other than NAT. The relay admits only the default gateway, which is the Windows host under NAT
 * alone; mirrored networking routes via the LAN router (and forwards localhost both ways itself, so needs no bridge).
 * No wslinfo means a WSL from before mirrored networking, when NAT was the only mode.
 */
export function bridgeFor(o: { windowsAdb: boolean; enabled: boolean; nodeExe: string; port: number; winPort: number; log?: (m: string) => void },
  exists: (p: string) => boolean = existsSync, mode: () => string | undefined = networkingMode): WslBridge | undefined {
  if (!o.windowsAdb || !o.enabled) return undefined;
  const m = mode();
  if (m && m !== 'nat') {
    (o.log ?? console.log)(`clayclaude: WSL bridge off: WSL networking is ${m}, not NAT, so the tablet uses localhost forwarding`);
    return undefined;
  }
  if (!exists(o.nodeExe)) {
    (o.log ?? console.log)(`clayclaude: WSL bridge off: no ${o.nodeExe}, so the tablet relies on WSL localhost forwarding (install Node on Windows, or set tablet.windowsNode)`);
    return undefined;
  }
  return new WslBridge({ port: o.port, winPort: o.winPort, nodeExe: o.nodeExe, log: o.log });
}
