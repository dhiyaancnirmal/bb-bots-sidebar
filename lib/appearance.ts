/** OpenBot Bloub appearance vocabulary. Stored avatars are normalized at the RPC boundary. */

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

/** OpenBot's chromatic palette. Its ink/cream/gray neutrals remain valid custom colors but are not presets. */
export const AVATAR_COLORS = [
  "#8b5e3c", "#e8483f", "#f08a24", "#f0b429", "#3ecf8e",
  "#2fbfa0", "#3b93f0", "#8b5cf6", "#e152b0",
] as const;

export const AVATAR_COLOR_LABELS: Record<(typeof AVATAR_COLORS)[number], string> = {
  "#8b5e3c": "Brun",
  "#e8483f": "Rouge",
  "#f08a24": "Orange",
  "#f0b429": "Ambre",
  "#3ecf8e": "Vert",
  "#2fbfa0": "Turquoise",
  "#3b93f0": "Bleu",
  "#8b5cf6": "Violet",
  "#e152b0": "Rose",
};

export const AVATAR_SHAPES: Array<{ id: AvatarShape; label: string }> = [
  { id: "cercle", label: "Circle" },
  { id: "galet", label: "Pebble" },
  { id: "squircle", label: "Squircle" },
  { id: "capsule", label: "Capsule" },
  { id: "triangle", label: "Triangle" },
  { id: "hexagone", label: "Hexagon" },
  { id: "nuage", label: "Cloud" },
  { id: "goutte", label: "Droplet" },
  { id: "carre", label: "Square" },
  { id: "losange", label: "Diamond" },
  { id: "pentagone", label: "Pentagon" },
  { id: "fantome", label: "Ghost" },
  { id: "meduse", label: "Jellyfish" },
  { id: "poulpe", label: "Octopus" },
];

export const AVATAR_EXPRESSIONS: Array<{ id: AvatarExpression; label: string }> = [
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

export const AVATAR_MOTIONS: Array<{ id: AvatarMotion; label: string }> = [
  { id: "calm", label: "Calm" },
  { id: "playful", label: "Playful" },
  { id: "still", label: "Still" },
];

const LEGACY_SHAPES: Record<string, AvatarShape> = {
  round: "cercle", blob: "galet", hexagon: "hexagone", cloud: "nuage", droplet: "goutte",
};
const LEGACY_EXPRESSIONS: Record<string, AvatarExpression> = {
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

const hasValue = <T extends readonly string[]>(values: T, value: unknown): value is T[number] =>
  typeof value === "string" && (values as readonly string[]).includes(value);

export function normalizeAvatarShape(value: unknown): AvatarShape {
  if (hasValue(AVATAR_SHAPE_IDS, value)) return value;
  if (typeof value === "string" && LEGACY_SHAPES[value]) return LEGACY_SHAPES[value];
  return "cercle";
}

export function normalizeAvatarExpression(value: unknown): AvatarExpression {
  if (hasValue(AVATAR_EXPRESSION_IDS, value)) return value;
  if (typeof value === "string" && LEGACY_EXPRESSIONS[value]) return LEGACY_EXPRESSIONS[value];
  return "curieux";
}

export function normalizeAvatarMotion(value: unknown): AvatarMotion {
  return hasValue(AVATAR_MOTION_IDS, value) ? value : "calm";
}

export function normalizeAvatarColor(value: unknown): string {
  if (typeof value !== "string") return AVATAR_COLORS[0];
  const lower = value.toLowerCase();
  return LEGACY_COLORS[lower] ?? (/^#[0-9a-f]{6}$/i.test(value) ? lower : AVATAR_COLORS[0]);
}

export function normalizeAvatar(value: unknown): BotAvatar {
  const input = typeof value === "object" && value !== null ? value as Partial<BotAvatar> : {};
  return {
    color: normalizeAvatarColor(input.color),
    shape: normalizeAvatarShape(input.shape),
    expression: normalizeAvatarExpression(input.expression),
    motion: normalizeAvatarMotion(input.motion),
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

export function paletteColorForSeed(seed: string): (typeof AVATAR_COLORS)[number] {
  const n = Number.parseInt(seed.slice(-2), 16);
  const index = Number.isFinite(n) ? n : 0;
  return AVATAR_COLORS[index % AVATAR_COLORS.length]!;
}

function pick<T>(items: readonly T[], random: () => number): T {
  const index = Math.min(items.length - 1, Math.max(0, Math.floor(random() * items.length)));
  return items[index]!;
}

/** One full roll of color/shape/expression/motion. Caller must lazy-init so drafts stay put. */
export function randomAvatar(random: () => number = Math.random): BotAvatar {
  return {
    color: pick(AVATAR_COLORS, random),
    shape: pick(AVATAR_SHAPE_IDS, random),
    expression: pick(AVATAR_EXPRESSION_IDS, random),
    motion: pick(AVATAR_MOTION_IDS, random),
  };
}
