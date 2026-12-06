/** OpenBot Bloub appearance vocabulary. Stored avatars are normalized at the RPC boundary. */
import { z } from "zod";

export const AVATAR_SHAPE_IDS = [
  "cercle", "galet", "squircle", "capsule", "triangle", "hexagone", "nuage", "goutte",
  "carre", "losange", "pentagone", "fantome", "meduse", "poulpe",
] as const;
export const AVATAR_EXPRESSION_IDS = [
  "neutre", "attentif", "surpris", "excite", "heureux", "hilare", "colere", "triste",
  "effraye", "mefiant", "confus", "curieux", "fier", "timide", "blase", "somnolent",
] as const;
export const AVATAR_MOTION_IDS = ["calm", "playful", "still"] as const;

export type AvatarShape = (typeof AVATAR_SHAPE_IDS)[number];
export type AvatarExpression = (typeof AVATAR_EXPRESSION_IDS)[number];
export type AvatarMotion = (typeof AVATAR_MOTION_IDS)[number];
export type BotAvatar = {
  color: string;
  shape: AvatarShape;
  expression: AvatarExpression;
  motion: AvatarMotion;
};

/** OpenBot's avatar color choices, in the order its picker renders them. */
export const AVATAR_COLORS = [
  "#e8483f", "#f08a24", "#f0b429", "#8ece34", "#3ecf8e", "#2fbfa0", "#38bdf8", "#3b93f0", "#34479c",
  "#5d67ee", "#8b5cf6", "#e152b0", "#f27ba5", "#a8324e", "#8b5e3c", "#d6b98c", "#a3a3a3",
] as const;

/** OpenBot's seeded chromatic colors; random and migrated avatars stay out of the neutral presets. */
export const AVATAR_AUTOMATIC_COLORS = [
  "#e8483f", "#f08a24", "#f0b429", "#3ecf8e", "#2fbfa0", "#3b93f0", "#8b5cf6", "#e152b0",
] as const;

export const AVATAR_COLOR_LABELS: Record<(typeof AVATAR_COLORS)[number], string> = {
  "#e8483f": "Red",
  "#f08a24": "Orange",
  "#f0b429": "Yellow",
  "#8ece34": "Lime",
  "#3ecf8e": "Green",
  "#2fbfa0": "Cyan",
  "#38bdf8": "Sky",
  "#3b93f0": "Blue",
  "#34479c": "Navy",
  "#5d67ee": "Indigo",
  "#8b5cf6": "Violet",
  "#e152b0": "Magenta",
  "#f27ba5": "Pink",
  "#a8324e": "Wine",
  "#8b5e3c": "Brown",
  "#d6b98c": "Sand",
  "#a3a3a3": "Grey",
};

export const AVATAR_SHAPES: { id: AvatarShape; label: string }[] = [
  { id: "cercle", label: "Circle" },
  { id: "galet", label: "Pebble" },
  { id: "squircle", label: "Squircle" },
  { id: "capsule", label: "Capsule" },
  { id: "triangle", label: "Triangle" },
  { id: "hexagone", label: "Hexagon" },
  { id: "nuage", label: "Cloud" },
  { id: "carre", label: "Square" },
  { id: "losange", label: "Diamond" },
  { id: "pentagone", label: "Pentagon" },
  { id: "fantome", label: "Ghost" },
  { id: "meduse", label: "Jellyfish" },
  { id: "poulpe", label: "Octopus" },
];

export const AVATAR_EXPRESSIONS: { id: AvatarExpression; label: string }[] = [
  { id: "neutre", label: "Neutral" },
  { id: "attentif", label: "Attentive" },
  { id: "surpris", label: "Surprised" },
  { id: "excite", label: "Excited" },
  { id: "heureux", label: "Happy" },
  { id: "hilare", label: "Laughing" },
  { id: "colere", label: "Angry" },
  { id: "triste", label: "Sad" },
  { id: "effraye", label: "Scared" },
  { id: "mefiant", label: "Suspicious" },
  { id: "confus", label: "Confused" },
  { id: "curieux", label: "Curious" },
  { id: "fier", label: "Proud" },
  { id: "timide", label: "Shy" },
  { id: "blase", label: "Unimpressed" },
  { id: "somnolent", label: "Sleepy" },
];

export const AVATAR_MOTIONS: { id: AvatarMotion; label: string }[] = [
  { id: "calm", label: "Calm" },
  { id: "playful", label: "Playful" },
  { id: "still", label: "Still" },
];

const LEGACY_SHAPES: Partial<Record<string, AvatarShape>> = {
  round: "cercle", blob: "galet", hexagon: "hexagone", cloud: "nuage", droplet: "goutte",
};
const LEGACY_EXPRESSIONS: Partial<Record<string, AvatarExpression>> = {
  neutral: "neutre", attentive: "attentif", focused: "attentif", surprised: "surpris",
  excited: "excite", happy: "heureux", laughing: "hilare", angry: "colere", sad: "triste",
  scared: "effraye", suspicious: "mefiant", confused: "confus", curious: "curieux",
  proud: "fier", shy: "timide", unimpressed: "blase", sleepy: "somnolent",
};
/** The original preset colors mapped to their nearest OpenBot palette color. Other custom hexes are preserved. */
const LEGACY_COLORS: Record<string, string> = {
  "#6d5efc": "#8b5cf6", "#e44f67": "#e152b0", "#168b75": "#2fbfa0",
  "#cb7428": "#f08a24", "#2f6dcc": "#3b93f0",
};

const shapeSchema = z.enum(AVATAR_SHAPE_IDS);
const expressionSchema = z.enum(AVATAR_EXPRESSION_IDS);
const motionSchema = z.enum(AVATAR_MOTION_IDS);

export function normalizeAvatarShape(value: unknown): AvatarShape {
  const shape = shapeSchema.safeParse(value);
  if (shape.success) return shape.data;
  // Legacy names are non-empty, so `??` keeps exactly the old truthiness check.
  return (typeof value === "string" ? LEGACY_SHAPES[value] : undefined) ?? "cercle";
}

export function normalizeAvatarExpression(value: unknown): AvatarExpression {
  const expression = expressionSchema.safeParse(value);
  if (expression.success) return expression.data;
  return (typeof value === "string" ? LEGACY_EXPRESSIONS[value] : undefined) ?? "curieux";
}

export function normalizeAvatarMotion(value: unknown): AvatarMotion {
  const motion = motionSchema.safeParse(value);
  return motion.success ? motion.data : "calm";
}

export function normalizeAvatarColor(value: unknown): string {
  if (typeof value !== "string") return AVATAR_AUTOMATIC_COLORS[0];
  const lower = value.toLowerCase();
  return LEGACY_COLORS[lower] ?? (/^#[0-9a-f]{6}$/i.test(value) ? lower : AVATAR_AUTOMATIC_COLORS[0]);
}

export function normalizeAvatar(value: unknown): BotAvatar {
  const field = (key: keyof BotAvatar): unknown => typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
  return {
    color: normalizeAvatarColor(field("color")),
    shape: normalizeAvatarShape(field("shape")),
    expression: normalizeAvatarExpression(field("expression")),
    motion: normalizeAvatarMotion(field("motion")),
  };
}

export function isNeutralPresetColor(hex: string): boolean {
  const value = Number.parseInt(hex.slice(1), 16);
  if (!Number.isFinite(value)) return false;
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return Math.max(r, g, b) - Math.min(r, g, b) < 14;
}

export function paletteColorForSeed(seed: string): (typeof AVATAR_AUTOMATIC_COLORS)[number] {
  const n = Number.parseInt(seed.slice(-2), 16);
  const index = Number.isFinite(n) ? n : 0;
  // Seeds are hex ids, so the index is never negative.
  return AVATAR_AUTOMATIC_COLORS.at(index % AVATAR_AUTOMATIC_COLORS.length) ?? AVATAR_AUTOMATIC_COLORS[0];
}

function pick<T>(items: readonly T[], random: () => number): T {
  const index = Math.min(items.length - 1, Math.max(0, Math.floor(random() * items.length)));
  const item = items.at(index);
  if (item === undefined) throw new Error("Nothing to pick from.");
  return item;
}

/** One full roll of color/shape/expression. Motion defaults to calm; callers must lazy-init so drafts stay put. */
export function randomAvatar(random: () => number = Math.random): BotAvatar {
  return {
    color: pick(AVATAR_AUTOMATIC_COLORS, random),
    shape: pick(AVATAR_SHAPES, random).id,
    expression: pick(AVATAR_EXPRESSION_IDS, random),
    motion: "calm",
  };
}
