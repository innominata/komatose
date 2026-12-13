import { pythonRuntimePath } from './pythonRuntimeMaintenance';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { cpus, freemem, totalmem } from 'node:os';
import { delimiter, join } from 'node:path';
import {
	assignTorchPdevs,
	ggmlBackend,
	gpuTitles,
	isAutoChoice,
	isCpuChoice,
	looksIntegrated,
	formatMiB,
	MIB,
	pciKey,
	type DeviceRuntime,
	type GgmlDevice,
	type GpuUsage,
	type HardwareSnapshot,
	type ResolvedDevice,
	type TorchEnvironment,
} from '../computeDevices';
import { llamaServerBin, llamaServerEnv, sdServerBin } from './gpuMode';
import { nvtopUsage, readRenderNodes, vulkanNamesByPdev } from './nvtopSnapshot';
import { ROOT } from './paths';
import { ramResidents } from './ramResidents';
import { canonicalModelId } from '../samTsL';

/**
 * What this machine can run models on, and which device each model should use.
 *
 * ggml programs (llama-server, sd-server) enumerate devices with
 * `llama-server --list-devices`, which works the same for Vulkan, CUDA, ROCm
 * and Metal builds. PyTorch workers enumerate through their own environment,
 * because a CPU wheel sees no GPU even on a GPU machine.
 */

type Store = {
	ggml?: { at: number; bin: string; devices: GgmlDevice[]; error?: string };
	torch: Map<string, TorchEnvironment>;
	torchPending: Map<string, Promise<TorchEnvironment>>;
	usage?: { at: number; value: GpuUsage[] };
};
const globalStore = globalThis as typeof globalThis & { __komatoseHardware?: Store };
const store: Store = (globalStore.__komatoseHardware ??= { torch: new Map(), torchPending: new Map() });

const GGML_TTL_MS = 15_000;
const TORCH_TTL_MS = 12 * 60 * 60_000;
const USAGE_TTL_MS = 3_000;

function dataDir() {
	return process.env.SCAN_DATA_DIR || join(process.env.SCAN_ROOT || process.cwd(), 'data');
}

function onPath(name: string): string | undefined {
	for (const dir of (process.env.PATH || '').split(delimiter)) {
		if (!dir) continue;
		const path = join(dir, name);
		if (existsSync(path)) return path;
	}
	return undefined;
}

function fileExists(path: string) {
	try {
		return existsSync(path) && statSync(path).isFile();
	} catch {
		return false;
	}
}

// ------------------------------------------------------------------ ggml

const LIST_LINE = /^\s*([A-Za-z]+\d+):\s*(.+?)\s*\((\d+)\s*MiB,\s*(\d+)\s*MiB free\)\s*$/;

/** RADV names an APU's graphics after the CPU, which reads like the wrong card. */
function igpuLabel(label: string): string {
	if (!/\b(Ryzen|Processor|Core\(TM\)|Core Ultra)\b/i.test(label)) return label;
	const cpu = label.replace(/^AMD\s+|^Intel\(R\)\s+/i, '').replace(/\s+\d+-Core Processor$|\s+Processor$/i, '').trim();
	return `Integrated graphics (${cpu})`;
}

/** Parses `llama-server --list-devices`; software rasterisers are dropped. */
export function parseGgmlDevices(text: string): GgmlDevice[] {
	const devices: GgmlDevice[] = [];
	for (const line of text.split('\n')) {
		const match = LIST_LINE.exec(line);
		if (!match) continue;
		const [, name, rawLabel, total, free] = match;
		if (/llvmpipe|lavapipe|swiftshader/i.test(rawLabel)) continue;
		const totalMiB = Number(total);
		devices.push({
			name,
			label: igpuLabel(rawLabel.replace(/\s*\((?:RADV|NVIDIA|Intel)[^)]*\)\s*$/i, '').trim() || rawLabel),
			backend: ggmlBackend(name),
			totalMiB,
			freeMiB: Number(free),
			integrated: looksIntegrated(rawLabel, totalMiB),
		});
	}
	return devices;
}

/** The PCI address of each Vulkan device, from the render node it pairs with. */
function attachGgmlPdevs(devices: GgmlDevice[]): GgmlDevice[] {
	const byPdev = vulkanNamesByPdev(readRenderNodes(), devices);
	const pdevOf = new Map([...byPdev].map(([pdev, name]) => [name, pciKey(pdev)]));
	return devices.map((device) => ({ ...device, pdev: pdevOf.get(device.name) || device.pdev }));
}

/** Cached, synchronous: launch paths need an answer before they spawn. */
export function ggmlDevices(maxAgeMs = GGML_TTL_MS): { bin: string; devices: GgmlDevice[]; error?: string } {
	const bin = llamaServerBin();
	const cached = store.ggml;
	if (cached && cached.bin === bin && Date.now() - cached.at < maxAgeMs) return cached;
	if (!fileExists(bin)) {
		store.ggml = { at: Date.now(), bin, devices: [], error: 'llama-server not found' };
		return store.ggml;
	}
	const result = spawnSync(bin, ['--list-devices'], {
		encoding: 'utf8',
		timeout: 15_000,
		env: llamaServerEnv(bin),
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	const text = `${result.stdout || ''}\n${result.stderr || ''}`;
	const devices = attachGgmlPdevs(parseGgmlDevices(text));
	store.ggml = {
		at: Date.now(),
		bin,
		devices,
		error: result.error ? result.error.message : devices.length ? undefined : 'llama-server listed no GPU devices',
	};
	return store.ggml;
}

// ----------------------------------------------------------------- torch

export const TORCH_ENVIRONMENTS = [
	{ env: 'env-review', label: '.venv-review', variable: 'SCAN_REVIEW_PYTHON', dir: '.venv-review' },
	{ env: 'env-workflow', label: '.venv-workflow', variable: 'SCAN_WORKFLOW_PYTHON', dir: '.venv-workflow' },
] as const;

export function torchPython(env: string): string | undefined {
	const spec = TORCH_ENVIRONMENTS.find((item) => item.env === env);
	if (!spec) return undefined;
	const configured = (process.env[spec.variable] || '').trim();
	if (configured && fileExists(configured)) return pythonRuntimePath(configured);
	const local = join(process.env.SCAN_ROOT || ROOT, spec.dir, 'bin/python');
	return fileExists(local) ? pythonRuntimePath(local) : undefined;
}

const TORCH_PROBE = `
import json
try:
    import torch
except Exception as error:
    print(json.dumps({"missing": True, "error": str(error)}))
    raise SystemExit(0)
out = {"version": torch.__version__, "cuda": torch.version.cuda, "hip": getattr(torch.version, "hip", None), "devices": []}
try:
    for i in range(torch.cuda.device_count()):
        p = torch.cuda.get_device_properties(i)
        out["devices"].append({
            "index": i,
            "name": p.name,
            "memory": p.total_memory,
            "integrated": bool(getattr(p, "is_integrated", 0)),
            "arch": getattr(p, "gcnArchName", None) or f"sm_{p.major}{p.minor}",
            "domain": getattr(p, "pci_domain_id", None),
            "bus": getattr(p, "pci_bus_id", None),
            "slot": getattr(p, "pci_device_id", None),
        })
except Exception as error:
    out["error"] = str(error)
print(json.dumps(out))
`;

function torchCachePath() {
	return join(dataDir(), 'run', 'torch-devices.json');
}

function readTorchCache(): Record<string, TorchEnvironment> {
	try {
		return JSON.parse(readFileSync(torchCachePath(), 'utf8'));
	} catch {
		return {};
	}
}

function writeTorchCache(value: Record<string, TorchEnvironment>) {
	try {
		mkdirSync(join(dataDir(), 'run'), { recursive: true });
		const temp = `${torchCachePath()}.tmp`;
		writeFileSync(temp, JSON.stringify(value));
		renameSync(temp, torchCachePath());
	} catch {
		/* read-only data dir: keep the in-memory copy */
	}
}

/** Env without device masks, so the probe sees every GPU the wheel supports. */
function probeEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, CUDA_DEVICE_ORDER: 'PCI_BUS_ID', PYTHONUNBUFFERED: '1' };
	delete env.CUDA_VISIBLE_DEVICES;
	delete env.HIP_VISIBLE_DEVICES;
	delete env.ROCR_VISIBLE_DEVICES;
	return env;
}

export function parseTorchProbe(env: string, path: string, stdout: string): TorchEnvironment {
	const base: TorchEnvironment = { env, path, backend: 'unknown', devices: [], at: Date.now() };
	const line = stdout.trim().split('\n').reverse().find((item) => item.trim().startsWith('{'));
	if (!line) return { ...base, error: 'The PyTorch probe printed nothing' };
	const raw = JSON.parse(line) as {
		missing?: boolean;
		error?: string;
		version?: string;
		cuda?: string | null;
		hip?: string | null;
		devices?: { index: number; name: string; memory: number; integrated: boolean; arch?: string; domain?: number; bus?: number; slot?: number }[];
	};
	if (raw.missing) return { ...base, backend: 'missing', error: raw.error };
	const backend = raw.hip ? 'rocm' : raw.cuda ? 'cuda' : 'cpu';
	const generic = (name: string) => /^(AMD Radeon Graphics|AMD Radeon GPU|GPU)$/i.test(name.trim());
	return {
		...base,
		backend,
		version: raw.version,
		error: raw.error,
		devices: (raw.devices || []).map((item) => {
			const totalMiB = Math.round(item.memory / MIB);
			const tail = [generic(item.name) && item.arch ? item.arch : '', item.bus != null && generic(item.name) ? `bus ${item.bus}` : '']
				.filter(Boolean)
				.join(', ');
			const integrated = item.integrated || looksIntegrated(item.name, totalMiB);
			return {
				name: `cuda:${item.index}`,
				index: item.index,
				label: tail ? `${item.name} (${tail})` : item.name,
				backend: backend === 'rocm' ? 'rocm' : 'cuda',
				totalMiB,
				integrated,
				pdev: item.bus == null ? undefined : pciKey({ domain: item.domain, bus: item.bus, device: item.slot }),
			};
		}),
	};
}

async function probeTorch(env: string): Promise<TorchEnvironment> {
	const path = torchPython(env);
	if (!path) return { env, path: '', backend: 'missing', devices: [], at: Date.now(), error: 'Environment not installed' };
	return new Promise((resolve) => {
		execFile(path, ['-c', TORCH_PROBE], { timeout: 120_000, env: probeEnv(), maxBuffer: 1 << 20 }, (error, stdout) => {
			try {
				const parsed = parseTorchProbe(env, path, String(stdout || ''));
				resolve(error && !parsed.devices.length && parsed.backend === 'unknown' ? { ...parsed, error: error.message } : parsed);
			} catch (e) {
				resolve({ env, path, backend: 'unknown', devices: [], at: Date.now(), error: e instanceof Error ? e.message : String(e) });
			}
		});
	});
}

/** Last known PyTorch view of one environment; refreshes in the background when stale. */
export function torchEnvironment(env: string, { refresh = false } = {}): TorchEnvironment | undefined {
	const path = torchPython(env);
	let known = store.torch.get(env);
	if (!known) {
		const disk = readTorchCache()[env];
		if (disk && disk.path === (path || '')) {
			known = disk;
			store.torch.set(env, disk);
		}
	}
	if (known && known.path !== (path || '')) known = undefined;
	const stale = !known || refresh || Date.now() - known.at > TORCH_TTL_MS;
	if (stale && !store.torchPending.has(env)) {
		const pending = probeTorch(env)
			.then((value) => {
				store.torch.set(env, value);
				writeTorchCache({ ...readTorchCache(), [env]: value });
				return value;
			})
			.finally(() => store.torchPending.delete(env));
		store.torchPending.set(env, pending);
	}
	return known;
}

/** Waits for the first probe of an environment, so a cold start does not settle for CPU. */
export async function ensureTorchProbe(env: string): Promise<TorchEnvironment | undefined> {
	const known = torchEnvironment(env);
	if (known) return known;
	return (await store.torchPending.get(env)) || store.torch.get(env);
}

export async function torchEnvironmentFresh(env: string): Promise<TorchEnvironment | undefined> {
	torchEnvironment(env, { refresh: true });
	return (await store.torchPending.get(env)) || store.torch.get(env);
}

/** Forget cached PyTorch probes (after an environment install or a GPU wheel swap). */
export function invalidateTorchProbe(env?: string) {
	if (env) store.torch.delete(env);
	else store.torch.clear();
	const disk = readTorchCache();
	if (env) delete disk[env];
	writeTorchCache(env ? disk : {});
}

// ----------------------------------------------------------------- usage

function nvidiaUsage(): GpuUsage[] {
	const bin = onPath('nvidia-smi');
	if (!bin) return [];
	const result = spawnSync(bin, ['--query-gpu=index,name,memory.total,memory.used', '--format=csv,noheader,nounits'], {
		encoding: 'utf8',
		timeout: 5_000,
	});
	if (result.status !== 0) return [];
	return String(result.stdout || '')
		.split('\n')
		.map((line) => line.split(',').map((part) => part.trim()))
		.filter((parts) => parts.length >= 4 && parts[1])
		.map(([, name, total, used]) => ({ name, totalMiB: Number(total), usedMiB: Number(used), source: 'nvidia-smi' as const }));
}

/**
 * Live memory: one snapshot from the nvtop this install built,
 * otherwise nvidia-smi, otherwise ggml's own free-memory report.
 */
export function gpuUsage(): GpuUsage[] {
	if (store.usage && Date.now() - store.usage.at < USAGE_TTL_MS) return store.usage.value;
	const nvtop = nvtopUsage(ggmlDevices(USAGE_TTL_MS * 2).devices);
	if (nvtop.length) {
		store.usage = { at: Date.now(), value: nvtop };
		return nvtop;
	}
	const nvidia = nvidiaUsage();
	const ggml = ggmlDevices(USAGE_TTL_MS * 2).devices.filter((device) => !device.integrated);
	const value: GpuUsage[] = ggml.map((device) => {
		const match = nvidia.find((row) => device.label.includes(row.name) || row.name.includes(device.label));
		return match
			? { ...match, name: device.name }
			: { name: device.name, totalMiB: device.totalMiB, usedMiB: Math.max(0, device.totalMiB - device.freeMiB), source: 'ggml' as const };
	});
	store.usage = { at: Date.now(), value: value.length ? value : nvidia };
	return store.usage.value;
}

/** MemAvailable, so reclaimable page cache does not count as used. */
function availableMiB(): number {
	try {
		const kb = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf8'));
		if (kb) return Math.round(Number(kb[1]) / 1024);
	} catch {
		/* not Linux */
	}
	return Math.round(freemem() / MIB);
}

export function hardwareSnapshot({ refresh = false } = {}): HardwareSnapshot {
	const ggml = ggmlDevices(refresh ? 0 : GGML_TTL_MS);
	if (refresh) store.usage = undefined;
	const torch = TORCH_ENVIRONMENTS.map(
		(spec) =>
			torchEnvironment(spec.env, { refresh }) || {
				env: spec.env,
				path: torchPython(spec.env) || '',
				backend: torchPython(spec.env) ? ('unknown' as const) : ('missing' as const),
				devices: [],
				at: 0,
				error: torchPython(spec.env) ? 'Checking…' : 'Environment not installed',
			},
	);
	const discrete = ggml.devices.find((device) => !device.integrated);
	const sd = sdServerBin();
	const namedTorch = torch.map((env) => ({ ...env, devices: assignTorchPdevs(env.devices, ggml.devices) }));
	return {
		cpu: { model: cpus()[0]?.model?.trim() || 'CPU', cores: cpus().length },
		ram: { totalMiB: Math.round(totalmem() / MIB), freeMiB: availableMiB(), residents: ramResidents() },
		llama: { bin: ggml.bin, found: fileExists(ggml.bin), backend: discrete?.backend || ggml.devices[0]?.backend, devices: ggml.devices, error: ggml.error },
		imageServer: { bin: sd, found: fileExists(sd) },
		torch: namedTorch,
		usage: gpuUsage(),
		disabled: [...disabledDevices()],
		nvidia: Boolean(onPath('nvidia-smi')),
		rocm: existsSync('/opt/rocm') || Boolean(onPath('rocminfo')),
		at: Date.now(),
	};
}

// ------------------------------------------------------------ preferences

function prefsPath() {
	return join(dataDir(), 'model-devices.json');
}

export type DevicePrefsFile = {
	version: 1;
	devices: Record<string, string>;
	torchVariant?: TorchVariant;
	/** PCI addresses of cards no model may use, such as an iGPU that shares system RAM. */
	disabled?: string[];
};
export type TorchVariant = 'auto' | 'cpu' | 'cuda' | 'rocm';

function readPrefsFile(): DevicePrefsFile {
	try {
		const parsed = JSON.parse(readFileSync(prefsPath(), 'utf8')) as DevicePrefsFile;
		return parsed && typeof parsed === 'object'
			? { version: 1, devices: Object.fromEntries(Object.entries(parsed.devices || {}).map(([id, device]) => [canonicalModelId(id), device])), torchVariant: parsed.torchVariant, disabled: parsed.disabled }
			: { version: 1, devices: {} };
	} catch {
		return { version: 1, devices: {} };
	}
}

export function readDevicePrefs(): Record<string, string> {
	return readPrefsFile().devices;
}

export function devicePref(key: string): string {
	return readDevicePrefs()[key] || 'auto';
}

/** Which PyTorch wheel the environment installers fetch. */
export function torchVariantPref(): TorchVariant {
	return readPrefsFile().torchVariant || 'auto';
}

const CHOICE = /^(auto|cpu|[A-Za-z]+\d+|cuda:\d+)$/;

function writePrefsFile(prefs: DevicePrefsFile) {
	mkdirSync(dataDir(), { recursive: true });
	const temp = `${prefsPath()}.tmp`;
	writeFileSync(temp, JSON.stringify({ ...prefs, version: 1 }, null, 2));
	renameSync(temp, prefsPath());
}

/** PCI addresses of the cards turned off on the Hardware page. */
export function disabledDevices(): Set<string> {
	return new Set((readPrefsFile().disabled || []).map((key) => pciKey(key)).filter(Boolean));
}

export function setDeviceDisabled(pdev: string, disabled: boolean): string[] {
	const key = pciKey(pdev);
	if (!key) throw Object.assign(new Error('Unknown device'), { status: 400 });
	const prefs = readPrefsFile();
	const next = new Set(prefs.disabled || []);
	if (disabled) next.add(key);
	else next.delete(key);
	writePrefsFile({ ...prefs, disabled: [...next].sort() });
	return [...next].sort();
}

/** A card the operator turned off: never chosen, by hand or by Auto. */
function isOff(device: { pdev?: string }, off = disabledDevices()): boolean {
	const key = pciKey(device.pdev);
	return Boolean(key && off.has(key));
}

export function setTorchVariant(variant: TorchVariant): TorchVariant {
	const value: TorchVariant = ['auto', 'cpu', 'cuda', 'rocm'].includes(variant) ? variant : 'auto';
	writePrefsFile({ ...readPrefsFile(), torchVariant: value });
	return value;
}

export function setDevicePref(key: string, choice: string): Record<string, string> {
	const value = String(choice || '').trim();
	if (!/^[\w.:-]{1,80}$/.test(key)) throw Object.assign(new Error('Unknown model'), { status: 400 });
	if (!CHOICE.test(value)) throw Object.assign(new Error('Choose Auto, CPU or a listed device'), { status: 400 });
	const prefs = readPrefsFile();
	const next = { ...prefs.devices };
	if (value === 'auto') delete next[key];
	else next[key] = value;
	writePrefsFile({ ...prefs, devices: next });
	return next;
}

// ---------------------------------------------------------------- resolve

export type ResolveOptions = {
	/** PyTorch environment the model runs in. */
	env?: string;
	/** A device the host's environment already pins (SCAN_*_DEVICE); used for Auto. */
	legacy?: string;
};

/** Size of the weights on disk plus runtime overhead, as a VRAM estimate. */
export function estimateNeedMiB(paths: (string | undefined)[], overheadMiB = 768): number {
	let bytes = 0;
	for (const path of paths) {
		if (!path) continue;
		try {
			bytes += statSync(path).size;
		} catch {
			/* not installed yet */
		}
	}
	return Math.round((bytes * 1.1) / MIB) + overheadMiB;
}

function cpu(reason: string): ResolvedDevice {
	return { kind: 'cpu', label: 'CPU', reason };
}

/** PCI slot name when this process can see the card's address, otherwise the runtime id. */
function titled(name: string, card: string): string {
	const ggml = ggmlDevices().devices;
	const torch = TORCH_ENVIRONMENTS.flatMap((spec) => {
		const env = torchEnvironment(spec.env);
		return env ? [{ ...env, devices: assignTorchPdevs(env.devices, ggml) }] : [];
	});
	return gpuTitles({ llama: { devices: ggml }, torch }).get(name) || `${name} · ${card}`;
}

export type ForeignVram = { mib: number; owners: string[] };
const FOREIGN_TTL_MS = 5_000;
let foreignCache: { at: number; byPdev: Map<string, ForeignVram> } | undefined;

/** `0000:03:00.0` and `0000:03:00` name the same card. */
const pciSlot = (pdev: string) => pdev.replace(/\.\d+$/, '').toLowerCase();

/**
 * Parse one process's DRM fdinfo files into VRAM per card. Each client id is counted once:
 * a process holds several descriptors to the same client.
 */
export function parseDrmFdinfo(files: string[]): Map<string, number> {
	const clients = new Map<string, { pdev: string; kib: number }>();
	for (const text of files) {
		const field = (key: string) => new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(text)?.[1].trim();
		const pdev = field('drm-pdev'), client = field('drm-client-id'), vram = field('drm-memory-vram');
		if (!pdev || !vram) continue;
		const kib = Number(/^(\d+)/.exec(vram)?.[1] || 0) * (/MiB/.test(vram) ? 1024 : /GiB/.test(vram) ? 1024 * 1024 : 1);
		const key = `${pciSlot(pdev)}:${client ?? text}`;
		const seen = clients.get(key);
		clients.set(key, { pdev: pciSlot(pdev), kib: Math.max(seen?.kib ?? 0, kib) });
	}
	const out = new Map<string, number>();
	for (const { pdev, kib } of clients.values()) out.set(pdev, (out.get(pdev) ?? 0) + kib / 1024);
	return out;
}

/**
 * VRAM per card held by programs other than Komatose and the model servers it runs.
 * Komatose can unload its own models to make room; it can never reclaim these.
 */
export function foreignVram(): Map<string, ForeignVram> {
	if (foreignCache && Date.now() - foreignCache.at < FOREIGN_TTL_MS) return foreignCache.byPdev;
	const byPdev = new Map<string, ForeignVram>();
	const root = process.env.SCAN_ROOT || ROOT;
	let pids: string[] = [];
	try {
		pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
	} catch {
		/* not Linux */
	}
	for (const pid of pids) {
		if (Number(pid) === process.pid) continue;
		let args = '';
		const files: string[] = [];
		try {
			const dir = `/proc/${pid}/fdinfo`;
			for (const fd of readdirSync(dir)) {
				const text = readFileSync(`${dir}/${fd}`, 'utf8');
				if (text.includes('drm-memory-vram')) files.push(text);
			}
			if (!files.length) continue;
			args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
		} catch {
			continue; // gone, or another user's process
		}
		// Komatose's servers are launched from its own tree (binaries, models, venvs).
		if (args.includes(root)) continue;
		const owner = (args.split(' ')[0] || `pid ${pid}`).split('/').pop()!;
		for (const [pdev, mib] of parseDrmFdinfo(files)) {
			if (mib < 64) continue; // a compositor or browser context, not a resident model
			const entry = byPdev.get(pdev) ?? { mib: 0, owners: [] };
			entry.mib += mib;
			if (!entry.owners.includes(owner)) entry.owners.push(owner);
			byPdev.set(pdev, entry);
		}
	}
	foreignCache = { at: Date.now(), byPdev };
	return byPdev;
}

/** Room a card can offer once Komatose has unloaded everything of its own. */
export function reclaimableMiB(device: { totalMiB: number; pdev?: string }): { mib: number; held?: ForeignVram } {
	const held = device.pdev ? foreignVram().get(pciSlot(device.pdev)) : undefined;
	return { mib: device.totalMiB - (held?.mib ?? 0), held };
}

function resolveGgml(choice: string, needMiB: number, legacy?: string): ResolvedDevice {
	const off = disabledDevices();
	const all = ggmlDevices().devices;
	const devices = all.filter((device) => !isOff(device, off));
	const turnedOff = all.find((device) => device.name === choice && isOff(device, off));
	if (turnedOff) return { ...resolveGgml('auto', needMiB, legacy), reason: `${titled(turnedOff.name, turnedOff.label)} is turned off; using Auto` };
	if (!isAutoChoice(choice)) {
		const known = devices.find((device) => device.name === choice);
		return {
			kind: 'gpu',
			runtime: 'llama',
			name: choice,
			backend: known?.backend || ggmlBackend(choice),
			label: known ? titled(known.name, known.label) : choice,
			reason: 'Chosen by hand',
		};
	}
	// A host pin only counts while that device exists: a CUDA machine must not
	// inherit this project's Vulkan numbering and launch onto nothing.
	if (legacy) {
		if (isCpuChoice(legacy)) return cpu('Pinned to CPU by the host configuration');
		const known = devices.find((device) => device.name === legacy);
		// The pin is the card Komatose shares between its models, unloading one for another.
		// Memory another program holds cannot be freed that way, so a pin that cannot fit
		// this model next to it falls through to the card with the most room.
		const room = known && !known.integrated ? reclaimableMiB(known) : undefined;
		if (known && (!room?.held || room.mib >= needMiB))
			return { kind: 'gpu', runtime: 'llama', name: known.name, backend: known.backend, label: titled(known.name, known.label), reason: 'Host configuration' };
		if (known && room?.held) {
			const others = devices.filter((device) => device.name !== known.name);
			const next = resolveGgmlAuto(others, needMiB);
			return { ...next, reason: `${titled(known.name, known.label)} is held by ${room.held.owners.join(', ')} (${formatMiB(room.held.mib)}); ${next.kind === 'gpu' ? `using ${next.label}` : next.reason}` };
		}
	}
	return resolveGgmlAuto(devices, needMiB);
}

function resolveGgmlAuto(devices: GgmlDevice[], needMiB: number): ResolvedDevice {
	const discrete = devices.filter((device) => !device.integrated && device.totalMiB >= needMiB);
	if (!discrete.length)
		return cpu(devices.some((device) => !device.integrated) ? `No GPU has ${Math.ceil(needMiB / 1024)} GB` : 'No GPU found');
	const pick = [...discrete].sort((a, b) => b.freeMiB - a.freeMiB || b.totalMiB - a.totalMiB)[0];
	return {
		kind: 'gpu',
		runtime: 'llama',
		name: pick.name,
		backend: pick.backend,
		label: titled(pick.name, pick.label),
		reason: pick.freeMiB >= needMiB ? 'Most free memory' : 'Fits once other models unload',
	};
}

function resolveTorch(choice: string, needMiB: number, env: string, legacy?: string): ResolvedDevice {
	const info = torchEnvironment(env);
	const off = disabledDevices();
	const named = assignTorchPdevs(info?.devices || [], ggmlDevices().devices);
	const devices = named.filter((device) => !isOff(device, off));
	const pinned = /^cuda:(\d+)$/.exec(choice);
	const turnedOff = pinned && named.find((device) => device.index === Number(pinned[1]) && isOff(device, off));
	if (turnedOff) return { ...resolveTorch('auto', needMiB, env, legacy), reason: `${titled(turnedOff.name, turnedOff.label)} is turned off; using Auto` };
	const byIndex = (index: number, reason: string): ResolvedDevice => {
		const known = devices.find((device) => device.index === index);
		return {
			kind: 'gpu',
			runtime: 'torch',
			name: `cuda:${index}`,
			index,
			backend: known?.backend || (info?.backend === 'rocm' ? 'rocm' : 'cuda'),
			label: titled(`cuda:${index}`, known?.label || `GPU ${index}`),
			reason,
		};
	};
	const explicit = /^cuda:(\d+)$/.exec(choice);
	if (explicit) return byIndex(Number(explicit[1]), 'Chosen by hand');
	// Same guard as ggml: a pin to an index this wheel cannot see falls through.
	if (legacy && /^\d+$/.test(legacy) && devices.some((device) => device.index === Number(legacy)))
		return byIndex(Number(legacy), 'Host configuration');
	if (info && (info.backend === 'cpu' || info.backend === 'missing'))
		return cpu(info.backend === 'cpu' ? 'PyTorch here is a CPU build' : 'PyTorch is not installed');
	const discrete = devices.filter((device) => !device.integrated && device.totalMiB >= needMiB);
	if (!discrete.length) return cpu(info ? 'No PyTorch GPU has room' : 'Checking PyTorch devices');
	const pick = [...discrete].sort((a, b) => b.totalMiB - a.totalMiB || b.index - a.index)[0];
	return byIndex(pick.index, 'Largest GPU');
}

/** The device a model will actually start on, for its runtime. */
export function resolveDevice(runtime: DeviceRuntime, choice: string | undefined, needMiB: number, options: ResolveOptions = {}): ResolvedDevice {
	const value = (choice || 'auto').trim();
	if (isCpuChoice(value)) return cpu('Set to CPU');
	const mismatched = runtime === 'llama' ? /^cuda:\d+$/.test(value) : /^[A-Za-z]+\d+$/.test(value);
	const effective = mismatched ? 'auto' : value;
	return runtime === 'llama'
		? resolveGgml(effective, needMiB, options.legacy)
		: resolveTorch(effective, needMiB, options.env || 'env-review', options.legacy);
}

/** `-dev`/`-ngl` for llama-server; CPU keeps every layer off the GPU. */
export function llamaDeviceArgs(device: ResolvedDevice, gpuLayers = 999): string[] {
	if (device.kind !== 'gpu') return ['-dev', 'none', '-ngl', '0'];
	// A negative count leaves -ngl unset, so llama.cpp's own fit places the layers and experts.
	return gpuLayers < 0 ? ['-dev', device.name] : ['-dev', device.name, '-ngl', String(gpuLayers)];
}

/** Environment that pins a PyTorch child to one GPU, or hides every GPU for CPU. */
export function torchDeviceEnv(device: ResolvedDevice, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const next: NodeJS.ProcessEnv = { ...env, CUDA_DEVICE_ORDER: 'PCI_BUS_ID' };
	if (device.kind === 'cpu') return { ...next, CUDA_VISIBLE_DEVICES: '', HIP_VISIBLE_DEVICES: '' };
	const index = String(device.index ?? 0);
	if (device.backend === 'rocm') {
		next.HIP_VISIBLE_DEVICES = index;
		next.CUDA_VISIBLE_DEVICES = index;
	} else {
		next.CUDA_VISIBLE_DEVICES = index;
		delete next.HIP_VISIBLE_DEVICES;
	}
	return next;
}

/** User-facing status lines say GPU 1, not Vulkan1 or HIP 2. Launch ids are unchanged. */
export function presentGpuStatus<T extends { ocr: string; llm: string; cleaning: string }>(status: T): T {
	const titles = gpuTitles(hardwareSnapshot());
	const swap = (text: string) => text.replace(/\b(?:Vulkan|CUDA|ROCm)\d+\b|\bcuda:\d+\b|\bHIP \d+\b/g, (token) => {
		if (token.startsWith('HIP ')) return titles.get(`cuda:${token.slice(4)}`) || token;
		return titles.get(token) || token;
	});
	return { ...status, ocr: swap(status.ocr), llm: swap(status.llm), cleaning: swap(status.cleaning) };
}
