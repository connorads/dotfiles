// Pure presentation: tones, chip segments per width tier, the host label and
// the detail rows. Each metric gets a tone so a bad reading surfaces even in
// the compact tier.
import { gapPhrase, gaugeLabel, humanMb } from './format.ts';
import { armGap, leadArm, segmentLines, slotLines, type Gauge, type Lines, type Pressure, type State } from './gauge.ts';
import type { Battery, Disk, Memory, Reboot, Ssh, Swap } from './vitals-parse.ts';

export type Platform = 'darwin' | 'linux' | 'other';

export type Vitals = {
  hostname: string;
  platform: Platform;
  arch: string;
  /** Null where the uptime syscall is refused (seen under the macOS agent sandbox). */
  uptimeSec: number | null;
  cores: number;
  load1: number;
  cpuPct: number | null;
  memory: Memory | null;
  swap: Swap | null;
  disk: Disk | null;
  battery: Battery | null;
  /** Null when neither lsof nor ss is available. */
  ssh: Ssh | null;
  reboot: Reboot;
  sampledAt: number;
};

export type Machine = {
  hostId: string;
  name: string;
  /** The bb server's own machine: a thread elsewhere is remote. */
  isServer: boolean;
  status: 'connected' | 'disconnected';
  lastSeenAt: number | null;
  vitals: Vitals | null;
  /** The compressor gauge; null off macOS or where sysctl is unreadable. */
  gauge: Gauge | null;
  error: string | null;
};

export type Tone = 'ok' | 'warn' | 'critical' | 'off';
/** The `data-tone` names @bb-plugins/chip uses for chips and meters; a healthy reading stays neutral. */
export const sharedTone: Record<Tone, 'warn' | 'danger' | undefined> = { ok: undefined, off: undefined, warn: 'warn', critical: 'danger' };

const high = (value: number, warn: number, critical: number): Tone =>
  value >= critical ? 'critical' : value >= warn ? 'warn' : 'ok';

export const cpuTone = (pct: number) => high(pct, 80, 95);
export const diskTone = (disk: Disk) => high(disk.usedPct, 90, 95);
export const ramLines: Lines = { busy: 85, critical: 95 };
/** macOS RAM% counts reclaimable pages and reads ~90% when healthy: no alarm there; the gauge owns it. */
export const memoryTone = (memory: Memory, platform: Platform): Tone =>
  platform === 'darwin' ? 'ok' : high(memory.usedPct, ramLines.busy, ramLines.critical);
export const stateTone: Record<State, Tone> = { OK: 'ok', BUSY: 'warn', CRITICAL: 'critical' };
export const batteryTone = (battery: Battery): Tone =>
  battery.onAc ? 'ok' : battery.pct <= 10 ? 'critical' : battery.pct <= 20 ? 'warn' : 'ok';

export type LabelMode = 'short' | 'full';

/**
 * Short keeps the tail: machine names
 * share a prefix and differ at the end. Full adds the OS hostname, which can
 * differ from the name the machine was enrolled under.
 */
export function hostLabel(name: string, mode: LabelMode, hostname?: string, max = 14): string {
  if (mode === 'full') return hostname && hostname !== name ? `${name} (${hostname})` : name;
  const chars = Array.from(new Intl.Segmenter().segment(name), part => part.segment);
  return chars.length > max ? `…${chars.slice(-(max - 1)).join('')}` : name;
}

export type SegmentKey = 'offline' | 'memory' | 'reboot' | 'cpu' | 'disk' | 'battery';
/** The chip draws each key's icon; `value` is the figure beside it. */
export type Segment = { key: SegmentKey; value: string; tone: Tone; title: string };

const rebootWhy: Record<NonNullable<Reboot>, string> = {
  debian: '/var/run/reboot-required exists',
  nixos: 'the booted kernel differs from /run/current-system',
};

/**
 * Memory leads the chip. On macOS it is the compressor gauge's figure;
 * elsewhere RAM% stands in, since Linux reports a usable figure.
 */
function memorySegment(machine: Machine, v: Vitals): Segment | null {
  if (machine.gauge) {
    const { state, token } = machine.gauge;
    return { key: 'memory', value: token, tone: stateTone[state], title: gaugeLabel(machine.gauge) };
  }
  if (!v.memory) return null;
  return { key: 'memory', value: `${v.memory.usedPct}%`, tone: memoryTone(v.memory, v.platform),
    title: `RAM ${humanBytes(v.memory.usedBytes)} of ${humanBytes(v.memory.totalBytes)}` };
}

function segments(machine: Machine): Segment[] {
  const v = machine.vitals;
  if (machine.status === 'disconnected' || !v) {
    return [{ key: 'offline', value: machine.status === 'disconnected' ? 'offline' : 'no reading', tone: 'off',
      title: machine.error ?? `${machine.name} is ${machine.status}` }];
  }
  const out: Segment[] = [];
  const memory = memorySegment(machine, v);
  if (memory) out.push(memory);
  out.push(v.cpuPct === null
    ? { key: 'cpu', value: '--%', tone: 'off', title: 'CPU not sampled yet' }
    : { key: 'cpu', value: `${Math.round(v.cpuPct)}%`, tone: cpuTone(v.cpuPct), title: `CPU ${v.cpuPct}% across ${v.cores} cores` });
  if (v.disk) out.push({ key: 'disk', value: `${v.disk.usedPct}%`, tone: diskTone(v.disk),
    title: `Disk ${humanBytes(v.disk.freeBytes)} free of ${humanBytes(v.disk.totalBytes)}` });
  if (v.battery && batteryTone(v.battery) !== 'ok') out.push({ key: 'battery', value: `${v.battery.pct}%`, tone: batteryTone(v.battery),
    title: `Battery ${v.battery.pct}%, on battery` });
  if (v.reboot) out.push({ key: 'reboot', value: 'reboot', tone: 'warn', title: `Reboot required: ${rebootWhy[v.reboot]}` });
  return out;
}

export type Chip = { label: string; remote: boolean; tone: Tone; segments: Segment[]; summary: string };

/**
 * Memory, CPU and disk always show; a low battery and a due reboot join them.
 * A compact viewport keeps memory and whatever is not ok. The chip's tone is
 * the worst segment's, so its border flags any reading that needs a look.
 */
export function chip(machine: Machine, compact: boolean, mode: LabelMode): Chip {
  const all = segments(machine);
  const loud = (s: Segment) => s.tone === 'warn' || s.tone === 'critical';
  const shown = compact ? all.filter(s => loud(s) || s.key === 'memory' || s.key === 'offline') : all;
  const label = hostLabel(machine.name, mode, machine.vitals?.hostname);
  const remote = !machine.isServer;
  return {
    label, remote, segments: shown,
    tone: all.some(s => s.tone === 'critical') ? 'critical' : all.some(loud) ? 'warn' : all[0]?.key === 'offline' ? 'off' : 'ok',
    summary: [`${machine.name}${remote ? ' (remote)' : ''}`, ...all.map(s => s.title)].join('. '),
  };
}

/**
 * Whether to ask this machine for its process sample. macOS and Linux support
 * process triage; an unknown platform still asks, because the reply settles it.
 */
export const readsProcesses = (machine: Machine | null): boolean => {
  if (machine?.status === 'disconnected') return false;
  const platform = machine?.vitals?.platform;
  return platform === undefined || platform === 'darwin' || platform === 'linux';
};

/** The dialog's first line. `meter` is null when there is no figure to draw. */
export type Lead = { label: string; value: string | null; note: string | null; tone: Tone; meter: { pct: number; lines: Lines | null } | null };

/**
 * Answers "is this machine in trouble?" with the chip's own memory figure.
 * `sampled` is the process sample's gauge. It stands in when the machine sample has none,
 * because macOS RAM% cannot tell a full machine from a healthy one.
 */
export function memoryLead(machine: Machine | null, sampled: Gauge | null, now: number): Lead | null {
  if (machine?.status === 'disconnected') {
    const seen = machine.lastSeenAt === null ? null : `last seen ${humanAge(now - machine.lastSeenAt)} ago`;
    return { label: 'Offline', value: null, note: machine.error ?? seen, tone: 'off', meter: null };
  }
  const v = machine?.vitals;
  const gauge = machine?.gauge ?? sampled;
  if (gauge) {
    const arm = leadArm(gauge);
    return { label: 'Memory', value: `${arm.pct}%`, tone: stateTone[gauge.state],
      note: gauge.cause === 'pressure' ? 'kernel pressure is critical' : gapPhrase(arm.gap),
      meter: { pct: arm.pct, lines: arm.arm === 'slots' ? slotLines : segmentLines } };
  }
  if (!machine) return null;
  if (!v) return { label: 'No reading', value: null, note: machine.error, tone: 'off', meter: null };
  if (!v.memory) return null;
  const pct = v.memory.usedPct;
  const judged = v.platform !== 'darwin';
  return { label: 'RAM', value: `${pct}%`, tone: memoryTone(v.memory, v.platform),
    note: judged ? gapPhrase(armGap(pct, ramLines)) : 'includes reclaimable pages', meter: { pct, lines: judged ? ramLines : null } };
}

export type Reading = { label: string; value: string; tone: Tone };

/** The line under the lead. A low battery and a due reboot join it, because they also colour the chip. */
export function readings(machine: Machine, sampled: Gauge | null): Reading[] {
  const v = machine.vitals;
  if (machine.status === 'disconnected' || !v) return [];
  const out: Reading[] = [v.cpuPct === null
    ? { label: 'CPU', value: 'not sampled', tone: 'off' }
    : { label: 'CPU', value: `${Math.round(v.cpuPct)}%`, tone: cpuTone(v.cpuPct) }];
  if (v.disk) out.push({ label: 'Disk', value: `${humanMb(v.disk.freeBytes / 1048576)} free`, tone: diskTone(v.disk) });
  const gauge = machine.gauge ?? sampled;
  if (gauge) out.push({ label: 'Swap', value: humanMb(gauge.swapUsedMb), tone: 'ok' });
  else if (v.swap) out.push({ label: 'Swap', value: humanMb(v.swap.usedBytes / 1048576), tone: 'ok' });
  if (v.battery && batteryTone(v.battery) !== 'ok') out.push({ label: 'Battery', value: `${v.battery.pct}%`, tone: batteryTone(v.battery) });
  if (v.reboot) out.push({ label: 'Reboot', value: 'due', tone: 'warn' });
  return out;
}

export type Row = { label: string; value: string; tone: Tone };

const pressureWord: Record<Pressure, string> = { 1: '', 2: ' · warn', 4: ' · critical' };

/** The compressor facts below the two bars. */
export function memoryRows(gauge: Gauge): Row[] {
  const { now, limits, fillsFirst } = gauge.ratio;
  return [
    { label: 'Pressure', value: `${gauge.pressure} of 4${pressureWord[gauge.pressure]}`, tone: gauge.pressure === 4 ? 'critical' : 'ok' },
    { label: 'Wired', value: humanMb(gauge.wiredMb), tone: 'ok' },
    { label: 'Swap', value: `${humanMb(gauge.swapUsedMb)} of ${humanMb(gauge.swapTotalMb)}`, tone: 'ok' },
    { label: 'Ratio', value: `${now} pages per segment (limits ${limits}): ${fillsFirst} fill first`, tone: 'ok' },
  ];
}

/** The dialog leads with memory, so only the sidebar's list carries the Memory row. */
export function detailRows(machine: Machine, now: number, view: 'list' | 'dialog'): Row[] {
  const rows: Row[] = [
    { label: 'Machine', value: `${machine.name}${machine.isServer ? ' · bb server' : ' · remote'}`, tone: 'ok' },
  ];
  const v = machine.vitals;
  if (machine.status === 'disconnected' || !v) {
    rows.push({ label: 'Status', value: machine.lastSeenAt !== null ? `${machine.status}, last seen ${humanAge(now - machine.lastSeenAt)} ago` : machine.status, tone: 'off' });
    if (machine.error) rows.push({ label: 'Error', value: machine.error, tone: 'critical' });
    return rows;
  }
  rows.push({ label: 'Host', value: `${v.hostname} · ${v.platform}/${v.arch}${v.uptimeSec === null ? '' : ` · up ${humanAge(v.uptimeSec * 1000)}`}`, tone: 'ok' });
  if (v.reboot) rows.push({ label: 'Reboot', value: `required: ${rebootWhy[v.reboot]}`, tone: 'warn' });
  if (view === 'list' && machine.gauge) rows.push({ label: 'Memory', value: gaugeLabel(machine.gauge).replace(/^Memory /, ''), tone: stateTone[machine.gauge.state] });
  rows.push({ label: 'CPU', value: v.cpuPct === null ? 'not sampled yet' : `${v.cpuPct}% · load ${v.load1.toFixed(2)} on ${v.cores} cores`,
    tone: v.cpuPct === null ? 'off' : cpuTone(v.cpuPct) });
  // macOS RAM% counts reclaimable pages, so it would only contradict the memory reading.
  if (v.memory && v.platform !== 'darwin') rows.push({ label: 'RAM', value: `${v.memory.usedPct}% · ${humanBytes(v.memory.usedBytes)} of ${humanBytes(v.memory.totalBytes)}`, tone: memoryTone(v.memory, v.platform) });
  if (v.swap && !machine.gauge) rows.push({ label: 'Swap', value: `${humanBytes(v.swap.usedBytes)} of ${humanBytes(v.swap.totalBytes)}`, tone: 'ok' });
  if (v.disk) rows.push({ label: 'Disk', value: `${v.disk.usedPct}% · ${humanBytes(v.disk.freeBytes)} free of ${humanBytes(v.disk.totalBytes)}`, tone: diskTone(v.disk) });
  if (v.battery) rows.push({ label: 'Battery', value: `${v.battery.pct}% · ${v.battery.charging ? 'charging' : v.battery.onAc ? 'on AC' : 'on battery'}`, tone: batteryTone(v.battery) });
  if (v.ssh) rows.push({ label: 'SSH', value: `${v.ssh.inbound} in · ${v.ssh.outbound} out · agent ${v.ssh.agent}`, tone: 'ok' });
  rows.push({ label: 'Sampled', value: `${humanAge(Math.max(0, now - v.sampledAt))} ago`, tone: 'ok' });
  return rows;
}

export function humanBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function humanAge(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}
