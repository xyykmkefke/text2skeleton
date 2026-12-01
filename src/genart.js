/**
 * genart-runtime 桥接：统一处理 Windows 路径 → file:// URL 的动态 import。
 * 单一真源原则：骨架校验直接复用 genart-runtime/src/skeleton.js，
 * 出图直接复用 buildPackage + skeleton-flat + renderSVG，不做任何复制。
 */
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const GENART = join(HERE, "..", "..", "genart-runtime");

async function imp(rel) {
  return import(pathToFileURL(join(GENART, rel)).href);
}

export const { validateSkeleton, SKELETON_SCHEMA_VERSION, FILL_ROLES, STROKE_ROLES } = await imp(
  join("src", "skeleton.js")
);
const pkg = await imp(join("src", "package.js"));
export const buildPackage = pkg.buildPackage;
export const verifyPackage = pkg.verifyPackage;
export const fingerprintOf = pkg.fingerprintOf;
const flat = await imp(join("src", "algorithms", "skeleton-flat.js"));
export const generateIR = flat.generate;
export const PARAMS_SCHEMA = flat.PARAMS_SCHEMA;
const combo = await imp(join("src", "algorithms", "skeleton-combo.js"));
export const generateComboIR = combo.generate;
export const COMBO_ALGORITHM = combo.ALGORITHM;
export const validateComboParams = combo.validateParams;
const svg = await imp(join("src", "renderers", "svg.js"));
export const renderSVG = svg.renderSVG;
export const PALETTES = (await imp(join("src", "palette.js"))).PALETTES;
