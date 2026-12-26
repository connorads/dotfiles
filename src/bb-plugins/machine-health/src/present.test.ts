import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readGauge, type RawGauge } from './gauge.ts';
import { chip, detailRows, hostLabel, humanAge, humanBytes, memoryLead, memoryRows, readings, readsProcesses, type Machine, type Vitals } from './present.ts';

const GiB = 1024 ** 3;
const vitals = (over: Partial<Vitals> = {}): Vitals => ({
  hostname: 'connors-mbair.local', platform: 'darwin', arch: 'arm64', uptimeSec: 3 * 3600, cores: 8, load1: 2.5,
  cpuPct: 12.4,
  memory: { usedPct: 91, usedBytes: 14.5 * GiB, totalBytes: 16 * GiB },
  swap: null,
  disk: { usedPct: 70, freeBytes: 140 * GiB, totalBytes: 460 * GiB },
  battery: { pct: 100, onAc: true, charging: false },
  ssh: { inbound: 0, outbound: 0, agent: 'unchecked' },
  reboot: null, sampledAt: 1_000,
  ...over,
});
const raw = (over: Partial<RawGauge> = {}): RawGauge => ({
  pressure: 1, pages: 210, pagesLimit: 1000, segments: 190, segmentsLimit: 1000,
  pageSize: 16384, segmentSize: 65536, swapUsedMb: 0, swapTotalMb: 0, wiredMb: 0, ...over,
});
const machine = (over: Partial<Machine> = {}): Machine => ({
  hostId: 'host_1', name: 'Connor’s MacBook Air', isServer: true, status: 'connected', lastSeenAt: 1_000,
  vitals: vitals(), gauge: readGauge(raw()), error: null, ...over,
});
const texts = (c: ReturnType<typeof chip>) => c.segments.map(s => `${s.key} ${s.value}`);

test('memory, CPU and disk always show; a healthy battery stays out', () => {
  const c = chip(machine(), false, 'short');
  assert.deepEqual(texts(c), ['memory 21%', 'cpu 12%', 'disk 70%']);
  assert.equal(c.tone, 'ok');
  assert.equal(c.remote, false);
});

test('a compact viewport on a healthy machine shows only memory', () => {
  assert.deepEqual(texts(chip(machine(), true, 'short')), ['memory 21%']);
});

test('the worst reading sets the chip tone; each segment keeps its own', () => {
  const busy = chip(machine({ gauge: readGauge(raw({ pages: 620, pressure: 2 })) }), true, 'short');
  assert.deepEqual(texts(busy), ['memory ▲62%']);
  assert.equal(busy.tone, 'warn');
  const disk = chip(machine({ vitals: vitals({ disk: { usedPct: 97, freeBytes: GiB, totalBytes: 460 * GiB } }) }), true, 'short');
  assert.deepEqual(texts(disk), ['memory 21%', 'disk 97%']);
  assert.equal(disk.tone, 'critical');
  assert.equal(disk.segments[0]?.tone, 'ok');
});

test('macOS without a readable gauge falls back to a quiet RAM figure', () => {
  const c = chip(machine({ gauge: null }), true, 'short');
  assert.deepEqual(texts(c), ['memory 91%']);
  assert.equal(c.tone, 'ok');
  assert.match(c.summary, /RAM .* of /);
});

test('Linux RAM has a tone; an unplugged low battery joins the chip', () => {
  const linux = chip(machine({ gauge: null, vitals: vitals({ platform: 'linux', memory: { usedPct: 88, usedBytes: 7 * GiB, totalBytes: 8 * GiB } }) }), true, 'short');
  assert.deepEqual(texts(linux), ['memory 88%']);
  assert.equal(linux.tone, 'warn');
  const low = chip(machine({ vitals: vitals({ battery: { pct: 9, onAc: false, charging: false } }) }), true, 'short');
  assert.deepEqual(texts(low), ['memory 21%', 'battery 9%']);
  assert.equal(low.segments[1]?.tone, 'critical');
});

test('a NixOS rpi due a reboot shows the marker even when compact, with the reason', () => {
  const pi = machine({ name: 'rpi5', isServer: false, gauge: null,
    vitals: vitals({ platform: 'linux', battery: null, reboot: 'nixos', memory: { usedPct: 40, usedBytes: 3 * GiB, totalBytes: 8 * GiB } }) });
  const c = chip(pi, true, 'short');
  assert.deepEqual(texts(c), ['memory 40%', 'reboot reboot']);
  assert.equal(c.remote, true);
  assert.match(c.summary, /^rpi5 \(remote\)/);
  assert.match(c.summary, /booted kernel differs/);
});

test('a disconnected machine shows offline and no figures', () => {
  const c = chip(machine({ status: 'disconnected', vitals: null, gauge: null }), false, 'short');
  assert.deepEqual(texts(c), ['offline offline']);
  assert.equal(c.tone, 'off');
});

test('host label keeps the distinctive tail; full mode adds the OS hostname', () => {
  assert.equal(hostLabel('rpi5', 'short'), 'rpi5');
  assert.equal(hostLabel('Connor’s MacBook Air', 'short'), '…s MacBook Air');
  assert.equal(hostLabel('Connor’s MacBook Air', 'full', 'connors-mbair.local'), 'Connor’s MacBook Air (connors-mbair.local)');
  assert.equal(hostLabel('rpi5', 'full', 'rpi5'), 'rpi5');
});

test('detail rows give the memory state and the sample age, without the macOS RAM figure', () => {
  const rows = detailRows(machine(), 31_000, 'list');
  assert.match(rows.find(r => r.label === 'Memory')?.value ?? '', /^OK: slots 21%/);
  assert.equal(rows.find(r => r.label === 'RAM'), undefined);
  assert.equal(rows.find(r => r.label === 'Sampled')?.value, '30s ago');
  assert.equal(rows.find(r => r.label === 'CPU')?.value, '12.4% · load 2.50 on 8 cores');
});

test('the dialog leads with memory, so only its detail rows drop the Memory row', () => {
  const labels = (view: 'list' | 'dialog') => detailRows(machine(), 31_000, view).map(r => r.label);
  assert.deepEqual(labels('list').filter(label => !labels('dialog').includes(label)), ['Memory']);
});

test('Linux detail rows keep RAM and swap when no macOS gauge is present', () => {
  const linux = machine({ gauge: null, vitals: vitals({
    platform: 'linux',
    memory: { usedPct: 88, usedBytes: 7 * GiB, totalBytes: 8 * GiB },
    swap: { usedBytes: 1.5 * GiB, totalBytes: 8 * GiB },
  }) });
  const rows = detailRows(linux, 31_000, 'dialog');
  const ram = rows.find(r => r.label === 'RAM');
  assert.equal(ram?.value, '88% · 7.0 GB of 8.0 GB');
  assert.equal(ram?.tone, 'warn');
  assert.equal(rows.find(r => r.label === 'Swap')?.value, '1.5 GB of 8.0 GB');
  assert.equal(detailRows(machine({ vitals: vitals({ swap: { usedBytes: GiB, totalBytes: 2 * GiB } }) }), 31_000, 'dialog').find(r => r.label === 'Swap'), undefined);
});

test('the lead gives the chip figure, its distance to the next line and that arm’s ticks', () => {
  const busy = machine({ gauge: readGauge(raw({ pages: 720, segments: 610, pressure: 2 })) });
  assert.deepEqual(memoryLead(busy, null, 0), {
    label: 'Memory', value: '72%', note: '8 points to red', tone: 'warn', meter: { pct: 72, lines: { busy: 60, critical: 80 } } });
  const segments = memoryLead(machine({ gauge: readGauge(raw({ pages: 620, segments: 860 })) }), null, 0);
  assert.equal(segments?.value, '86%');
  assert.equal(segments?.note, '1 point over red');
  assert.deepEqual(segments?.meter?.lines, { busy: 70, critical: 85 });
});

test('the lead names kernel pressure when that, not the fill, is critical', () => {
  const lead = memoryLead(machine({ gauge: readGauge(raw({ pages: 300, pressure: 4 })) }), null, 0);
  assert.equal(lead?.value, '30%');
  assert.equal(lead?.note, 'kernel pressure is critical');
  assert.equal(lead?.tone, 'critical');
});

test('the lead prefers the chip’s sample and falls back to the process sample', () => {
  const triage = readGauge(raw({ pages: 650 }));
  assert.equal(memoryLead(machine(), triage, 0)?.value, '21%');
  assert.equal(memoryLead(null, triage, 0)?.value, '65%');
  assert.equal(memoryLead(null, null, 0), null);
});

test('a machine sample that missed the gauge leads with the process sample, not with unjudged RAM', () => {
  const lead = memoryLead(machine({ gauge: null }), readGauge(raw({ pages: 850 })), 0);
  assert.equal(lead?.label, 'Memory');
  assert.equal(lead?.value, '85%');
  assert.equal(lead?.tone, 'critical');
});

test('without a gauge the lead is RAM: judged on Linux, unjudged on macOS', () => {
  const linux = machine({ gauge: null, vitals: vitals({ platform: 'linux', memory: { usedPct: 88, usedBytes: 7 * GiB, totalBytes: 8 * GiB } }) });
  assert.deepEqual(memoryLead(linux, null, 0), {
    label: 'RAM', value: '88%', note: '7 points to red', tone: 'warn', meter: { pct: 88, lines: { busy: 85, critical: 95 } } });
  assert.deepEqual(memoryLead(machine({ gauge: null }), null, 0), {
    label: 'RAM', value: '91%', note: 'includes reclaimable pages', tone: 'ok', meter: { pct: 91, lines: null } });
});

test('an unreachable machine leads with that, not with memory', () => {
  const offline = machine({ status: 'disconnected', vitals: null, gauge: null, lastSeenAt: 0 });
  assert.deepEqual(memoryLead(offline, null, 2 * 3600_000), { label: 'Offline', value: null, note: 'last seen 2h ago', tone: 'off', meter: null });
  assert.deepEqual(readings(offline, null), []);
  const unread = machine({ vitals: null, gauge: null, error: 'Host call timed out' });
  assert.deepEqual(memoryLead(unread, null, 0), { label: 'No reading', value: null, note: 'Host call timed out', tone: 'off', meter: null });
});

test('one line of readings: CPU, disk and swap, each with its own tone', () => {
  const line = (m: Machine) => readings(m, null).map(r => `${r.label} ${r.value} ${r.tone}`);
  assert.deepEqual(line(machine({ gauge: readGauge(raw({ swapUsedMb: 4280 })) })), ['CPU 12% ok', 'Disk 140.0G free ok', 'Swap 4.2G ok']);
  assert.deepEqual(line(machine({ gauge: null, vitals: vitals({ platform: 'linux', swap: { usedBytes: 2 * GiB, totalBytes: 8 * GiB } }) })),
    ['CPU 12% ok', 'Disk 140.0G free ok', 'Swap 2.0G ok']);
  assert.deepEqual(line(machine({ gauge: null, vitals: vitals({ cpuPct: 96, disk: null }) })), ['CPU 96% critical']);
  assert.deepEqual(line(machine({ gauge: null, vitals: vitals({ cpuPct: null, disk: null }) })), ['CPU not sampled off']);
});

test('a low battery and a due reboot join the readings, as they join the chip', () => {
  const loud = machine({ gauge: null, vitals: vitals({ disk: null, reboot: 'debian', battery: { pct: 9, onAc: false, charging: false } }) });
  assert.deepEqual(readings(loud, null).slice(1).map(r => `${r.label} ${r.value} ${r.tone}`), ['Battery 9% critical', 'Reboot due warn']);
});

test('memory rows name the pressure level and give swap its total', () => {
  const rows = memoryRows(readGauge(raw({ pressure: 2, swapUsedMb: 4280, swapTotalMb: 8192, wiredMb: 5120 })));
  assert.deepEqual(rows.map(r => `${r.label}: ${r.value}`), [
    'Pressure: 2 of 4 · warn', 'Wired: 5.0G', 'Swap: 4.2G of 8.0G', 'Ratio: 1.1 pages per segment (limits 1): slots fill first']);
  assert.equal(memoryRows(readGauge(raw({ pressure: 4 })))[0]?.tone, 'critical');
  assert.equal(memoryRows(readGauge(raw()))[0]?.value, '1 of 4');
});

test('detail rows for an offline machine give last seen', () => {
  const rows = detailRows(machine({ status: 'disconnected', vitals: null, gauge: null, lastSeenAt: 0 }), 2 * 3600_000, 'dialog');
  assert.deepEqual(rows.map(r => r.label), ['Machine', 'Status']);
  assert.equal(rows[1]?.value, 'disconnected, last seen 2h ago');
});

test('human units', () => {
  assert.equal(humanBytes(14.5 * GiB), '14.5 GB');
  assert.equal(humanBytes(460 * GiB), '460 GB');
  assert.equal(humanAge(59_000), '59s');
  assert.equal(humanAge(3 * 86_400_000), '3d');
});

test('live macOS and Linux machines are asked for their process sample', () => {
  assert.equal(readsProcesses(machine()), true);
  assert.equal(readsProcesses(machine({ status: 'disconnected', vitals: null })), false);
  assert.equal(readsProcesses(machine({ status: 'disconnected' })), false, 'last vitals do not make it reachable');
  assert.equal(readsProcesses(machine({ vitals: vitals({ platform: 'linux' }) })), true);
  assert.equal(readsProcesses(machine({ vitals: vitals({ platform: 'other' }) })), false);
  assert.equal(readsProcesses(machine({ vitals: null })), true, 'a failed sample leaves the platform unknown');
  assert.equal(readsProcesses(null), true, 'the first reading is still on its way');
});
