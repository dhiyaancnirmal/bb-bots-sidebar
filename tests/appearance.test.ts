import { describe, expect, it } from "vitest";
import { avatarSchema } from "../contract";
import {
  AVATAR_AUTOMATIC_COLORS,
  AVATAR_COLORS,
  AVATAR_EXPRESSION_IDS,
  AVATAR_MOTION_IDS,
  AVATAR_SHAPE_IDS,
  AVATAR_SHAPES,
  normalizeAvatar,
  normalizeAvatarColor,
  normalizeAvatarExpression,
  normalizeAvatarShape,
  paletteColorForSeed,
  randomAvatar,
} from "../lib/appearance";


/** A grey: its channels sit within 14 of each other. */
function isNeutralPresetColor(hex: string): boolean {
  const value = Number.parseInt(hex.slice(1), 16);
  if (!Number.isFinite(value)) return false;
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return Math.max(r, g, b) - Math.min(r, g, b) < 14;
}

describe("avatar appearance", () => {
  it("uses OpenBot's complete Bloub vocabulary", () => {
    expect(AVATAR_SHAPE_IDS).toEqual([
      "cercle", "galet", "squircle", "capsule", "triangle", "hexagone", "nuage", "goutte",
      "carre", "losange", "pentagone", "fantome", "meduse", "poulpe",
    ]);
    expect(AVATAR_EXPRESSION_IDS).toEqual([
      "neutre", "attentif", "surpris", "excite", "heureux", "hilare", "colere", "triste",
      "effraye", "mefiant", "confus", "curieux", "fier", "timide", "blase", "somnolent",
    ]);
    expect(AVATAR_MOTION_IDS).toEqual(["calm", "playful", "still"]);
    expect(AVATAR_COLORS).toEqual([
      "#e8483f", "#f08a24", "#f0b429", "#8ece34", "#3ecf8e", "#2fbfa0", "#38bdf8", "#3b93f0", "#34479c",
      "#5d67ee", "#8b5cf6", "#e152b0", "#f27ba5", "#a8324e", "#8b5e3c", "#d6b98c", "#a3a3a3",
    ]);
    expect(AVATAR_SHAPES.map((shape) => shape.id)).toEqual(AVATAR_SHAPE_IDS.filter((shape) => shape !== "goutte"));
    expect(new Set(AVATAR_COLORS).size).toBe(AVATAR_COLORS.length);
  });

  it("keeps generated avatars chromatic while offering OpenBot's neutral presets manually", () => {
    for (const color of AVATAR_AUTOMATIC_COLORS) expect(isNeutralPresetColor(color)).toBe(false);
    expect(AVATAR_COLORS).toContain("#d6b98c");
    expect(AVATAR_COLORS).toContain("#a3a3a3");
  });

  it("maps every legacy shape and expression onto Bloub choices", () => {
    expect(normalizeAvatarShape("round")).toBe("cercle");
    expect(normalizeAvatarShape("blob")).toBe("galet");
    expect(normalizeAvatarShape("hexagon")).toBe("hexagone");
    expect(normalizeAvatarShape("cloud")).toBe("nuage");
    expect(normalizeAvatarShape("droplet")).toBe("goutte");
    expect(normalizeAvatarShape("squircle")).toBe("squircle");
    expect(normalizeAvatarShape("bogus")).toBe("cercle");

    expect(normalizeAvatarExpression("curious")).toBe("curieux");
    expect(normalizeAvatarExpression("happy")).toBe("heureux");
    expect(normalizeAvatarExpression("focused")).toBe("attentif");
    expect(normalizeAvatarExpression("sleepy")).toBe("somnolent");
    expect(normalizeAvatarExpression("unimpressed")).toBe("blase");
    expect(normalizeAvatarExpression("bogus")).toBe("curieux");
  });

  it("maps original preset colors but preserves custom hex colors", () => {
    expect(normalizeAvatarColor("#6d5efc")).toBe("#8b5cf6");
    expect(normalizeAvatarColor("#e44f67")).toBe("#e152b0");
    expect(normalizeAvatarColor("#168b75")).toBe("#2fbfa0");
    expect(normalizeAvatarColor("#123456")).toBe("#123456");
    expect(normalizeAvatarColor("not-a-color")).toBe(AVATAR_AUTOMATIC_COLORS[0]);
  });

  it("normalizes a complete legacy stored avatar at the contract boundary", () => {
    const parsed = avatarSchema.parse({ color: "#6d5efc", shape: "round", expression: "curious", motion: "calm" });
    expect(parsed).toEqual({ color: "#8b5cf6", shape: "cercle", expression: "curieux", motion: "calm" });
  });

  it("normalizes missing or invalid persisted values to a valid calm avatar", () => {
    expect(normalizeAvatar({}).motion).toBe("calm");
    expect(normalizeAvatar({ color: 4, shape: "triangle-up", expression: "meh", motion: "fast" })).toEqual({
      color: AVATAR_AUTOMATIC_COLORS[0], shape: "cercle", expression: "curieux", motion: "calm",
    });
  });

  it("rolls complete valid avatars with calm motion", () => {
    const values = [0, 0.2, 0.4, 0.6, 0.8, 0.999];
    for (const value of values) {
      const avatar = randomAvatar(() => value);
      expect(AVATAR_SHAPES.map((shape) => shape.id)).toContain(avatar.shape);
      expect(AVATAR_EXPRESSION_IDS).toContain(avatar.expression);
      expect(avatar.motion).toBe("calm");
      expect(AVATAR_AUTOMATIC_COLORS).toContain(avatar.color as never);
      expect(isNeutralPresetColor(avatar.color)).toBe(false);
    }
  });

  it("seeds migration colors inside the chromatic palette", () => {
    const color = paletteColorForSeed("bot_ffffffffffffffff");
    expect(AVATAR_AUTOMATIC_COLORS).toContain(color);
    expect(isNeutralPresetColor(color)).toBe(false);
  });
});
