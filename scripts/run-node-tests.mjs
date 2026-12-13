import { spawnSync } from "node:child_process";

const groups = {
  unit: [
    "tests/prepare-actions.test.ts",
    "tests/page-upscale.test.ts",
    "tests/upload-processing.test.ts",
    "tests/image-limits.test.ts",
    "tests/director-unresolved.test.ts",
    "tests/page-files-zip.test.ts",
    "tests/mask-wand.test.ts",
    "tests/review-crop-rotation.test.ts",
    "tests/size-ramp.test.ts",
    "tests/pattern-overlay.test.ts",
    "tests/pattern-tile.test.ts",
    "tests/censor.test.ts",
    "tests/audit-fixes.test.ts",
    "tests/chapter-safety.test.ts",
    "tests/director-workflow.test.ts",
    "tests/director-cleaning-residue.test.ts",
    "tests/director-region-extent.test.ts",
    "tests/director-region-fit.test.ts",
    "tests/director-tiles.test.ts",
    "tests/chat.test.ts",
    "tests/localize-crops.test.ts",
  "tests/director-english-only.test.ts",
    "tests/director-warnings.test.ts",
    "tests/editor-hot-path.test.ts",
    "tests/region-catalog.test.ts",
    "tests/credits.test.ts",
    "tests/cleaning-device.test.ts",
    "tests/python-runtime-maintenance.test.ts",
    "tests/work-credit.test.ts",
    "tests/provider-catalog.test.ts",
    "tests/effective-translate.test.ts",
    "tests/detector-config.test.ts",
    "tests/detect-fusion.test.ts",
    "tests/detection-log.test.ts",
    "tests/detection-geometry.test.ts",
    "tests/cleaning-geometry.test.ts",
    "tests/typeset-page-clip.test.ts",
    "tests/remote-providers.test.ts",
    "tests/kana-chart.test.ts",
    "tests/hangul-entry.test.ts",
    "tests/nvtop-usage.test.ts",
    "tests/gpu-release.test.ts",
    "tests/nvtop-build.test.ts",
    "tests/mmproj-device.test.ts",
    "tests/gpu-names.test.ts",
    "tests/image-edit-placement.test.ts",
    "tests/region-text-drop.test.ts",
    "tests/lettering-breaks.test.ts",
    "tests/reader-gold.test.ts",
    "tests/font-readers.test.ts",
    "tests/text-origin.test.ts",
  ],
  integration: [
    "tests/reader-training.test.ts",
    "tests/workflow-retention.test.ts",
    "tests/series-backups.test.ts",
    "tests/character-attribution.test.ts",
    "tests/export-documents.test.ts",
    "tests/series-reading-preferences.test.ts",
    "tests/clean-style-workflow.test.ts",
    "tests/page-undo-safety.test.ts",
    "tests/page-reframe.test.ts",
    "tests/strip-breaks.test.ts",
    "tests/chapter-mask.test.ts",
    "tests/clean-assets.test.ts",
    "tests/transcription-decider.test.ts",
    "tests/model-packages.test.ts",
    "tests/model-capabilities.test.ts",
    "tests/korean-ocr-models.test.ts",
    "tests/model-benchmark.test.ts",
    "tests/korean-benchmark.test.ts",
    "tests/workflow.test.ts",
    "tests/scanlator-access.test.ts",
    "tests/signed-in.test.ts",
    "tests/proofreader-access.test.ts",
    "tests/fresh-install.test.ts",
    "tests/setup-report.test.ts",
    "tests/setup-install.test.ts",
    "tests/http-endpoint-contract.test.ts",
  ],
};

const group = process.argv[2];
const files = groups[group];
if (!files) {
  console.error(`Usage: node scripts/run-node-tests.mjs <unit|integration>`);
  process.exit(2);
}

for (const file of files) {
  console.log(`\n=== ${file} ===`);
  const result = spawnSync(process.execPath, ["--import", "tsx", file], {
    stdio: "inherit",
    env: process.env,
  });
  if (result.status) process.exit(result.status ?? 1);
}
