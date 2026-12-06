import { z } from "zod";
import type { NewThreadComposerProps } from "@get-bb/plugin-sdk/app";
import { SWITCHABLE_PROVIDER_ID, harnessForProvider, joinModel, splitModel } from "./switchable/harnesses";
import { PSTACK_DEFAULTS } from "./switchable/rail";

export const launchPresetSchema = z.object({
  execution: z.object({
    providerId: z.string().trim().min(1, "Choose a harness for the preferred model."),
    model: z.string().trim().min(1, "Choose a preferred model."),
    reasoningLevel: z.string().min(1),
    serviceTier: z.string().min(1).optional(),
    permissionMode: z.enum(["accept-edits", "auto", "full"]).nullable(),
  }).strict().nullable(),
  workspace: z.enum(["checkout", "worktree"]),
  initialPrompt: z.string().max(8192),
}).strict();
export type LaunchPreset = z.infer<typeof launchPresetSchema>;

export function emptyLaunchPreset(): LaunchPreset {
  return { execution: null, workspace: "checkout", initialPrompt: "" };
}

// Seeds are captured with the conversation target. The submitted request always
// wins; never apply a saved preset again on the server after the user edits it.
export function launchComposerSeeds(preset: LaunchPreset | null | undefined, preferSwitchable = false): Partial<NewThreadComposerProps> {
  if (preferSwitchable) return switchableSeeds(preset);
  if (!preset) return {};
  const execution = preset.execution;
  return {
    ...(preset.initialPrompt ? { initialPrompt: preset.initialPrompt } : {}),
    ...(execution ? {
      defaultProviderId: execution.providerId,
      defaultModel: execution.model,
      defaultReasoningLevel: execution.reasoningLevel,
      ...(execution.serviceTier === undefined ? {} : { defaultServiceTier: execution.serviceTier }),
      ...(execution.permissionMode === null ? {} : { defaultPermissionMode: execution.permissionMode }),
    } : {}),
  };
}

/**
 * A Switchable bot's new conversation starts on bots-switchable: its preferred model mapped onto
 * the matching harness (`codex` + `gpt-6.2-sol` → `codex::gpt-6.2-sol`), else the pstack Claude default.
 * Service tiers are a native-only feature, so none is seeded.
 */
function switchableSeeds(preset: LaunchPreset | null | undefined): Partial<NewThreadComposerProps> {
  const execution = preset?.execution ?? null;
  const fallback = PSTACK_DEFAULTS[0]!;
  const harness = execution ? (execution.providerId === SWITCHABLE_PROVIDER_ID ? splitModel(execution.model)?.harness : harnessForProvider(execution.providerId)) : null;
  const model = execution && harness
    ? (execution.providerId === SWITCHABLE_PROVIDER_ID ? execution.model : joinModel(harness, execution.model))
    : joinModel(fallback.harness, fallback.model);
  const permissionMode = execution?.permissionMode;
  return {
    ...(preset?.initialPrompt ? { initialPrompt: preset.initialPrompt } : {}),
    defaultProviderId: SWITCHABLE_PROVIDER_ID,
    defaultModel: model,
    defaultReasoningLevel: execution && harness ? execution.reasoningLevel : fallback.reasoningLevel ?? "medium",
    // bots-switchable offers accept-edits and full only.
    ...(permissionMode === "accept-edits" || permissionMode === "full" ? { defaultPermissionMode: permissionMode } : {}),
  };
}
