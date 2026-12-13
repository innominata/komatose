/**
 * Catalog of everything Komatose can install on this machine, grouped by the
 * job each model does. This ships as *configs and install commands only* —
 * never weights. Disk sizes are the measured bytes on a working reference
 * install; memory is the approximate working set while that model is running
 * (RAM or VRAM, whichever the feature uses).
 *
 * Server-side install state lives in `$lib/server/modelInstall`.
 */

export const INSTALL_GROUPS = [
	{ id: 'decider', label: 'Transcription deciders', blurb: 'Choose the exact reading from conflicting OCR results using the lettering crop.' },
	{
		id: 'environment',
		label: 'Runtime environments',
		blurb:
			'Python environments the detectors, OCR reviewers and cleaners run inside. Install these before model weights that depend on them.',
	},
	{
		id: 'chat',
		label: 'Chat model',
		blurb:
			'The conversation model behind Translate, Describe and Proofread. Komatose cannot translate anything without one of these — or a remote/CLI model from the other tabs.',
	},
	{
		id: 'detect',
		label: 'Text detection',
		blurb: 'Finds lettering regions and balloons on a page before anything reads them.',
	},
	{
		id: 'ocr',
		label: 'Transcription (OCR)',
		blurb: 'Reads the detected regions back into source text.',
	},
	{
		id: 'translate',
		label: 'Translation',
		blurb: 'Dedicated manga translators for Japanese or Korean source text.',
	},
	{
		id: 'image-edit',
		label: 'Image editing',
		blurb: 'Diffusion editors that reconstruct artwork under lettering during Clean.',
	},
	{
		id: 'inpaint',
		label: 'Inpainting (cleanup)',
		blurb: 'Lightweight fill models that erase text and SFX from a page.',
	},
] as const;

export type InstallGroupId = (typeof INSTALL_GROUPS)[number]['id'];

export type InstallTarget = {
	id: string;
	group: InstallGroupId;
	label: string;
	/** What the model does, in one sentence, shown next to the sizes. */
	summary: string;
	/** Bytes written to disk by the installer (measured on a reference install). */
	diskBytes: number;
	/** Approximate working set while running; 0 when it has no meaningful footprint. */
	memoryBytes: number;
	/**
	 * Runtime environments this install needs. Satisfied when *any* listed
	 * environment is present; the server picks that one to run the command.
	 */
	requires?: string[];
	/**
	 * Model weights downloaded first when they are missing. Unlike `requires`,
	 * this does not hide Install: the dependency is queued ahead of this target.
	 */
	installsWith?: string[];
	/** Capability this unlocks, shown as a small hint. */
	unlocks?: string;
};

const GB = 1_000_000_000;
const MB = 1_000_000;

export const INSTALL_TARGETS: InstallTarget[] = [
	{ id: 'llama-decider', group: 'environment', label: 'd1 Vulkan runtime', summary: 'Pinned llama.cpp build for decision models, installed alongside other runtimes. Requires git, cmake, a C++ compiler and Vulkan development tools.', diskBytes: 2 * GB, memoryBytes: 0 },
	{ id: 'd1-3b', group: 'decider', label: 'Liquid AI d1-3B Q8', summary: 'Selects among OCR readings using the crop. Q8 weights and F16 vision projector; does not generate text.', diskBytes: 3_728_774_976, memoryBytes: 5 * GB, installsWith: ['llama-decider'], unlocks: 'decide transcription' },
	// --- Runtime environments -------------------------------------------------
	{
		id: 'env-ocr',
		group: 'environment',
		label: 'OCR & detection environment (.venv-ocr)',
		summary:
			'Detects text regions (RT-DETR, Comic Text Detector, PaddleOCR) and runs the OCR worker.',
		diskBytes: 1.3 * GB,
		memoryBytes: 0,
		unlocks: 'text detection, transcription',
	},
	{
		id: 'env-review',
		group: 'environment',
		label: 'Review environment (.venv-review)',
		summary:
			'CPU PyTorch environment for Hayai OCR, Manga OCR, the Korean/Japanese translators and local reviewers.',
		diskBytes: 15 * GB,
		memoryBytes: 0,
		unlocks: 'OCR reviewers, specialist translators',
	},
	{
		id: 'env-workflow',
		group: 'environment',
		label: 'Workflow environment (.venv-workflow)',
		summary:
			'Runs cleaning: masking (SAM-TS-L, COO), bubble geometry, inpainting models and the workflow worker.',
		diskBytes: 15 * GB,
		memoryBytes: 0,
		unlocks: 'cleaning, masking',
	},

	// --- Chat -----------------------------------------------------------------
	{
		id: 'qwen3.8-27b',
		group: 'chat',
		label: 'Qwen 3.8 27B · default chat model',
		summary:
			'Drives Translate, Describe and Proofread by default. IQ3_S GGUF + vision projector served by llama.cpp on the local endpoint. A remote or CLI model from the other tabs can replace it.',
		diskBytes: 13_051_163_488,
		memoryBytes: 16 * GB,
		unlocks: 'translate, describe, proofread',
	},

	{
		id: 'qwen4-35b-a3b',
		group: 'chat',
		label: 'Qwen 4 35B A3B · chat and vision',
		summary:
			'Mixture-of-experts chat model with vision (3B active), unsloth UD-IQ4_XS GGUF + vision projector. Its experts run on the CPU (--cpu-moe), so it needs little VRAM but about 32 GB of system memory. Needs a llama.cpp build with Qwen 4 support.',
		diskBytes: 32_935_823_904,
		memoryBytes: 6 * GB,
		unlocks: 'translate, describe, proofread',
	},

	// --- Text detection -------------------------------------------------------
	{
		id: 'rtdetr',
		group: 'detect',
		label: 'RT-DETR',
		summary:
			'Default region detector. Separates in-bubble text, free-floating SFX and balloon outlines; fine-tuned on ~11k comic pages.',
		diskBytes: 340 * MB,
		memoryBytes: 600 * MB,
		requires: ['env-workflow', 'env-ocr'],
		unlocks: 'text detection (default)',
	},
	{
		id: 'ctd',
		group: 'detect',
		label: 'Comic Text Detector',
		summary:
			'YOLOv5 text blocks plus a UNet text mask. The mask also feeds the cleaning step. Alternative detector to RT-DETR.',
		diskBytes: 175 * MB,
		memoryBytes: 500 * MB,
		requires: ['env-workflow', 'env-ocr'],
		unlocks: 'text detection, text masks',
	},
	{
		id: 'sam-ts-l',
		group: 'detect',
		label: 'SAM-TS-L',
		summary:
			'Starts beside the box detectors to catch text they missed and to produce the full-page mask used before transcription.',
		diskBytes: 1_365 * MB,
		memoryBytes: 2.5 * GB,
		requires: ['env-workflow'],
		unlocks: 'supplemental text detection, transcription masks',
	},
	{
		id: 'coo',
		group: 'detect',
		label: 'COO DBNet++ (sound effects)',
		summary:
			'Sidecar detector for free-floating sound effects and drawn lettering when RT-DETR is the active detector.',
		diskBytes: 111 * MB,
		memoryBytes: 1 * GB,
		requires: ['env-workflow'],
		unlocks: 'SFX detection',
	},

	// --- Transcription --------------------------------------------------------
	{
		id: 'hayai-ocr-v2',
		group: 'ocr',
		label: 'Hayai OCR v2',
		summary:
			'Fast CPU OCR and default member of the transcription set; also a source reviewer. Includes its SigLIP2 vision config.',
		diskBytes: 700 * MB,
		memoryBytes: 2.5 * GB,
		requires: ['env-review'],
		unlocks: 'transcription, AI review',
	},
	{
		id: 'hayai-ocr-v2.5-nova',
		group: 'ocr',
		label: 'Hayai OCR v2.5 Nova',
		summary: 'Multilingual comic-crop recognizer with Korean support. Runs on CPU or PyTorch CUDA/ROCm; includes SigLIP2 configuration.',
		diskBytes: 700 * MB,
		memoryBytes: 2.5 * GB,
		requires: ['env-review'],
		unlocks: 'transcription, source review',
	},
	{
		id: 'pp-ocrv5-korean',
		group: 'ocr',
		label: 'PP-OCRv5 Korean',
		summary: 'Dedicated Korean text-line recognition with a local PP-OCRv5 detector for multiline crops. CPU inference works on AMD systems.',
		diskBytes: 110 * MB,
		memoryBytes: 1 * GB,
		requires: ['env-ocr'],
		unlocks: 'transcription (Korean), source review',
	},
	{
		id: 'manga-ocr',
		group: 'ocr',
		label: 'Manga OCR',
		summary: 'Japanese manga text recognizer. Transcription only; good at vertical lettering.',
		diskBytes: 480 * MB,
		memoryBytes: 1.5 * GB,
		requires: ['env-review'],
		unlocks: 'transcription (Japanese)',
	},
	{
		id: 'manga-ocr-nar-small',
		group: 'ocr',
		label: 'Manga OCR NAR Small',
		summary: 'Fast Japanese manga text recognizer that reads a whole box in one pass. Transcription only; weights are non-commercial (CC BY-NC-SA 4.0).',
		diskBytes: 220 * MB,
		memoryBytes: 1 * GB,
		requires: ['env-review'],
		unlocks: 'transcription (Japanese)',
	},
	{
		id: 'paddleocr-vl-1.6',
		group: 'ocr',
		label: 'PaddleOCR-VL-1.6',
		summary:
			'Multilingual VL OCR (GGUF via llama.cpp) and the other default member of the transcription set.',
		diskBytes: 1.9 * GB,
		memoryBytes: 3 * GB,
		requires: ['env-review'],
		unlocks: 'transcription, AI review',
	},
	{
		id: 'qwen3-vl-8b',
		group: 'ocr',
		label: 'Qwen3-VL 8B',
		summary:
			'8B vision model that reads images for transcription, vision tasks and AI review.',
		diskBytes: 9.9 * GB,
		memoryBytes: 11 * GB,
		requires: ['env-review'],
		unlocks: 'vision, describe, AI review',
	},

	// --- Translation ----------------------------------------------------------
	{
		id: 'cat-translate-7b-q4',
		group: 'translate',
		label: 'CAT-Translate 7B Q4',
		summary:
			'CyberAgent Japanese → English translator (imatrix Q4_K_M GGUF, served by llama-server).',
		diskBytes: 4_537_758_304,
		memoryBytes: 6 * GB,
		unlocks: 'dedicated JP→EN translation',
	},
	{
		id: 'hy-mt2-manga-v5',
		group: 'translate',
		label: 'Hy-MT2 1.8B Manga v5',
		summary:
			'Japanese → English manga translator (Q4 GGUF, served by the existing llama-server).',
		diskBytes: 1.15 * GB,
		memoryBytes: 1.6 * GB,
		unlocks: 'dedicated JP→EN translation',
	},
	{
		id: 'hy-mt2-1.8b-q4',
		group: 'translate',
		label: 'Hy-MT2 1.8B Q4',
		summary: 'Stock Tencent Japanese/Korean → English translator (Q4_K_M GGUF, served by llama-server).',
		diskBytes: 1_133_080_448,
		memoryBytes: 1.6 * GB,
		unlocks: 'dedicated JP/KO→EN translation',
	},
	{
		id: 'hy-mt2-7b-q4',
		group: 'translate',
		label: 'Hy-MT2 7B Q4',
		summary:
			'Stock Tencent Hy-MT2 7B Japanese/Korean → English translator (Q4_K_M GGUF, served by llama-server).',
		diskBytes: 4_624_648_896,
		memoryBytes: 6 * GB,
		unlocks: 'dedicated JP/KO→EN translation',
	},
	{
		id: 'hy-mt3-7b-q4',
		group: 'translate',
		label: 'Hy-MT3 7B Q4',
		summary:
			'Tencent Hy-MT3 7B Japanese/Korean → English translator (mradermacher imatrix IQ4_XS GGUF, served by llama-server).',
		diskBytes: 4_167_996_000,
		memoryBytes: 5.5 * GB,
		unlocks: 'dedicated JP/KO→EN translation',
	},
	{
		id: 'hy-mt3-30b-a3b-q4',
		group: 'translate',
		label: 'Hy-MT3 30B-A3B Q4',
		summary:
			'Tencent Hy-MT3 30B-A3B mixture-of-experts translator, Japanese/Korean → English (mradermacher imatrix IQ4_XS GGUF). Expert weights stay in system RAM (about 15 GB), so the GPU needs only a few GB.',
		diskBytes: 16_099_902_688,
		memoryBytes: 3.5 * GB,
		unlocks: 'dedicated JP/KO→EN translation',
	},
	{
		id: 'kanana-2-30b-a3b-q4',
		group: 'translate',
		label: 'Kanana 2 30B-A3B Q4',
		summary:
			'Kakao Kanana 2 30B-A3B instruct, a Korean/English mixture-of-experts chat model used as a Korean → English translator (Q4_K_M GGUF by deul; no Q2 is published). Expert weights stay in system RAM (about 17 GB), so the GPU needs only a few GB. Kanana license.',
		diskBytes: 18_596_926_752,
		memoryBytes: 3.5 * GB,
		unlocks: 'dedicated KO→EN translation',
	},
	{
		id: 'imsbee-ko-en-translator',
		group: 'translate',
		label: 'Imsbee Ko→En Translator',
		summary:
			'Korean → English sentence translator (PyTorch checkpoint; runs in the review environment).',
		diskBytes: 1.1 * GB,
		memoryBytes: 2 * GB,
		requires: ['env-review'],
		unlocks: 'dedicated KO→EN translation',
	},
	{
		id: 'opus-mt-ja-en',
		group: 'translate',
		label: 'Opus-MT Ja→En',
		summary: 'Lightweight Japanese → English MT (PyTorch; runs in the review environment).',
		diskBytes: 320 * MB,
		memoryBytes: 1 * GB,
		requires: ['env-review'],
		unlocks: 'dedicated JP→EN translation',
	},
	{
		id: 'shisa-v2.1-qwen3-8b-q4',
		group: 'translate',
		label: 'Shisa v2.1 8B Q4',
		summary:
			'Japanese → English manga translator (Qwen3 8B Q4_K_M GGUF, served by the existing llama-server).',
		diskBytes: 5_027_784_736,
		memoryBytes: 6 * GB,
		unlocks: 'dedicated JP→EN translation',
	},
	{
		id: 'sugoi-v4-ja-en',
		group: 'translate',
		label: 'Sugoi v4 Ja→En',
		summary:
			'Japanese → English NMT (CTranslate2; runs in the review environment).',
		diskBytes: 1_105_165_247,
		memoryBytes: 1.5 * GB,
		requires: ['env-review'],
		unlocks: 'dedicated JP→EN translation',
	},
	{
		id: 'translategemma-4b-q4',
		group: 'translate',
		label: 'TranslateGemma 4B Q4',
		summary:
			'Google TranslateGemma 4B Japanese/Korean → English translator (Q4_K_M GGUF, served by llama-server).',
		diskBytes: 2_489_909_760,
		memoryBytes: 3.5 * GB,
		unlocks: 'dedicated JP/KO→EN translation',
	},
	{
		id: 'translategemma-12b-q4',
		group: 'translate',
		label: 'TranslateGemma 12B Q4',
		summary:
			'Google TranslateGemma 12B Japanese/Korean → English translator (Q4_K_M GGUF, served by llama-server).',
		diskBytes: 7_300_794_112,
		memoryBytes: 9 * GB,
		unlocks: 'dedicated JP/KO→EN translation',
	},

	// --- Image editing --------------------------------------------------------
	{
		id: 'qwen-image-edit-2511',
		group: 'image-edit',
		label: 'Qwen-Image-Edit 2511 · default editor',
		summary:
			'20B instruction editor used by Clean. Follows the edit prompt; plan on a ~24 GB card.',
		diskBytes: 20.3 * GB,
		memoryBytes: 21 * GB,
		requires: ['env-workflow'],
		unlocks: 'artwork editing in Clean',
	},
	{
		id: 'qwen-image-edit-2511-lightning',
		group: 'image-edit',
		label: 'Qwen-Image-Edit 2511 Lightning',
		summary:
			'8-step Lightning LoRA on the 2511 weights. Same editor, fewer steps. Installing this also downloads 2511 when those weights are missing.',
		diskBytes: 849_608_296,
		memoryBytes: 21 * GB,
		requires: ['env-workflow'],
		installsWith: ['qwen-image-edit-2511'],
		unlocks: 'faster artwork editing in Clean',
	},
	{
		id: 'qwen-image-edit-2511-q3',
		group: 'image-edit',
		label: 'Qwen-Image-Edit 2511 Q3_K_M',
		summary:
			'3-bit diffusion weights for the same editor, kept beside Q4_K_M for comparison. Shares its encoder and VAE, and downloads them when missing.',
		diskBytes: 9_920_805_472,
		memoryBytes: 16 * GB,
		requires: ['env-workflow'],
		unlocks: 'comparing a smaller editor quant in Clean',
	},
	{
		id: 'qwen-image-edit-2511-q2',
		group: 'image-edit',
		label: 'Qwen-Image-Edit 2511 Q2_K',
		summary:
			'2-bit diffusion weights for the same editor, the smallest quant. Shares the 2511 encoder and VAE, and downloads them when missing.',
		diskBytes: 7_468_022_368,
		memoryBytes: 14 * GB,
		requires: ['env-workflow'],
		unlocks: 'comparing the smallest editor quant in Clean',
	},
	{
		id: 'flux-3-image-klein',
		group: 'image-edit',
		label: 'FLUX 3 Image Klein',
		summary:
			'Black Forest Labs 5.6B instruction editor (Q8_0), with the FLUX.2 VAE and Qwen3-VL 4B encoder. Uses the sd-server Qwen-Image-Edit builds. FLUX Kommunity License.',
		diskBytes: 6_151_716_032 + 336_211_292 + 4_280_406_144,
		memoryBytes: 13 * GB,
		requires: ['env-workflow'],
		unlocks: 'comparing a second editor family in Clean',
	},
	{
		id: 'qwen-image-2.1-turbo',
		group: 'image-edit',
		label: 'Qwen Image 2.1 Turbo',
		summary:
			'Qwen 7B distilled instruction editor (Q8_0), with the Qwen-Image 2.1 BF16 VAE and Qwen3-VL 8B encoder + vision projector. 8-step turbo schedule.',
		diskBytes: 7_640_860_480 + 675_509_688 + 5_027_784_800 + 1_159_029_824,
		memoryBytes: 16 * GB,
		requires: ['env-workflow'],
		unlocks: 'fast 8-step artwork editing in Clean',
	},
	{
		id: 'fibo-2.0-edit-turbo',
		group: 'image-edit',
		label: 'Fibo 2.0 Edit Turbo',
		summary:
			'Bria AI 8B distilled editor (Q8_0), with the FLUX.2 VAE and Qwen3-VL 4B encoder + vision projector. 4-step CFG-free edits. CC BY-NC 4.0 license.',
		diskBytes: 8_752_349_664 + 336_211_292 + 4_280_406_144 + 836_180_256,
		memoryBytes: 16 * GB,
		requires: ['env-workflow'],
		unlocks: 'fast 4-step artwork editing in Clean',
	},

	// --- Inpainting -----------------------------------------------------------
	{
		id: 'aot',
		group: 'inpaint',
		label: 'AOT',
		summary:
			'AOT inpainting as a clean-fill method, with a traced GPU build and a CPU ONNX path.',
		diskBytes: 47 * MB,
		memoryBytes: 500 * MB,
		requires: ['env-workflow'],
		unlocks: 'AOT clean method',
	},
	{
		id: 'lama-manga',
		group: 'inpaint',
		label: 'lama-Manga',
		summary:
			'mayocream/lama-manga SafeTensors inpainting for balloon-fill cleaning and click-to-fill erase; supports ROCm and CUDA through PyTorch.',
		diskBytes: 205 * MB,
		memoryBytes: 500 * MB,
		requires: ['env-workflow'],
		unlocks: 'balloon fill, click-to-fill erase',
	},
];

export function installTarget(id: string): InstallTarget | undefined {
	return INSTALL_TARGETS.find((target) => target.id === id);
}

export function installTargetsForGroup(group: InstallGroupId): InstallTarget[] {
	return INSTALL_TARGETS.filter((target) => target.group === group);
}

/** "1.9 GB", "172 MB" — for the catalog rows. */
export function formatDisk(bytes: number): string {
	if (bytes <= 0) return '—';
	if (bytes >= GB) return `${(bytes / GB).toFixed(bytes % GB === 0 ? 0 : 1)} GB`;
	return `${Math.round(bytes / MB)} MB`;
}

/** Memory footprint, same units; 0 means the model has no meaningful footprint. */
export function formatMemory(bytes: number): string {
	return formatDisk(bytes);
}
