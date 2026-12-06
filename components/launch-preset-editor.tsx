import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_PermissionModePicker as PermissionModePicker,
} from "@get-bb/plugin-sdk/app";
import type { LaunchPreset } from "../lib/launch-preset";
import type { HarnessSelection } from "../contract";
import { pickerValue } from "./harness-switch";
import { useId, type Dispatch, type SetStateAction } from "react";

export type ConversationMode = "switchable" | "native";

export function LaunchPresetEditor({ value, onChange, hostId, disabled, fallback, onFallbackChange, mode, onModeChange }: {
  value: LaunchPreset;
  /** Switchable: new conversations run on bots-switchable, one thread across harnesses. */
  mode?: ConversationMode;
  onModeChange?: (mode: ConversationMode) => void;
  onChange: Dispatch<SetStateAction<LaunchPreset>>;
  hostId: string;
  disabled: boolean;
  fallback?: HarnessSelection | null;
  onFallbackChange?: (value: HarnessSelection | null) => void;
}) {
  const execution = value.execution;
  const noHost = hostId === "";
  const routing = noHost ? {} : { routing: { kind: "host" as const, hostId } };
  const preferredDescriptionId = useId();
  const permissionsDescriptionId = useId();
  const fallbackDescriptionId = useId();
  const fallbackInvalid = fallback !== null && fallback !== undefined && (fallback.providerId === "" || fallback.model === "" || fallback.providerId === execution?.providerId);
  return <fieldset disabled={disabled} className="obf-section">
    <legend className="obf-section-title">New conversations</legend>
    {mode !== undefined && onModeChange !== undefined ? <label className="obf-field"><span className="obf-label">Mode</span>
      <select aria-label="Mode" value={mode} onChange={(event) => onModeChange(event.target.value === "switchable" ? "switchable" : "native")}>
        <option value="native">Native provider</option>
        <option value="switchable">Switchable (single thread)</option>
      </select>
      <span className="obf-hint">{mode === "switchable"
        ? "Switch between Claude Code, Codex, Antigravity and Devin mid-conversation without leaving the thread. Runs each harness over ACP, so native extras such as service tiers and forks are off."
        : "Runs on the harness's own provider with every native feature. Switching harness continues in a new thread in the same workspace."}</span>
    </label> : null}
    <div className="obf-row-group">
      <label className="obf-check-row obf-settings-row">
        <div><span className="obf-check-label">Use a preferred model</span><span id={preferredDescriptionId} className="obf-check-description">Project defaults when off</span></div>
        <input type="checkbox" aria-label="Use a preferred model" aria-describedby={preferredDescriptionId} checked={execution !== null} onChange={(event) => onChange({ ...value, execution: event.target.checked ? { providerId: "", model: "", reasoningLevel: "medium", permissionMode: null } : null })} />
      </label>
      {execution ? <>
        <div className="obf-settings-row obf-settings-row-control">
          <span className="obf-settings-row-label">Model</span>
          <div className="obf-settings-row-value obf-picker-field">
            <ProviderModelPicker value={pickerValue(execution)} {...routing} disabled={disabled || noHost} className="obf-picker-control max-w-full" onChange={(selection) => onChange(current => current.execution ? { ...current, execution: { ...selection, permissionMode: current.execution.permissionMode } } : current)} />
          </div>
        </div>
        <label className="obf-check-row obf-settings-row">
          <div><span className="obf-check-label">Custom permissions</span><span id={permissionsDescriptionId} className="obf-check-description">Provider default when off</span></div>
          <input type="checkbox" aria-label="Custom permissions" aria-describedby={permissionsDescriptionId} checked={execution.permissionMode !== null} disabled={disabled || execution.providerId === ""} onChange={(event) => onChange({ ...value, execution: { ...execution, permissionMode: event.target.checked ? "accept-edits" : null } })} />
        </label>
        {execution.permissionMode !== null ? <div className="obf-settings-row obf-settings-row-control">
          <span className="obf-settings-row-label">Permission mode</span>
          <div className="obf-settings-row-value obf-picker-field">
            <PermissionModePicker providerId={execution.providerId} value={execution.permissionMode} {...routing} disabled={disabled || noHost} align="start" onChange={(permissionMode) => onChange(current => current.execution?.providerId === execution.providerId && current.execution.permissionMode !== null ? { ...current, execution: { ...current.execution, permissionMode } } : current)} />
          </div>
        </div> : null}
      </> : null}
      {onFallbackChange ? <>
        <label className="obf-check-row obf-settings-row">
          <div><span className="obf-check-label">Use a fallback harness</span><span id={fallbackDescriptionId} className="obf-check-description">Used after BB exhausts provider retries</span></div>
          <input type="checkbox" aria-label="Use a fallback harness" aria-describedby={fallbackDescriptionId} checked={Boolean(fallback)} onChange={(event) => onFallbackChange(event.target.checked ? { providerId: "", model: "", reasoningLevel: "medium" } : null)} />
        </label>
        {fallback ? <div className="obf-settings-row obf-settings-row-control">
          <span className="obf-settings-row-label">Fallback model</span>
          <div className="obf-settings-row-value obf-picker-field">
            <ProviderModelPicker value={pickerValue(fallback)} {...routing} disabled={disabled || noHost} className="obf-picker-control max-w-full" onChange={onFallbackChange} />
          </div>
        </div> : null}
        {fallback && fallbackInvalid ? <p role="status" className="obf-row-note obf-error">Choose a fallback model in a different harness.</p> : null}
      </> : null}
    </div>
    <label className="obf-field"><span className="obf-label">Project workspace</span>
      <select aria-label="Project workspace" value={value.workspace} onChange={(event) => onChange({ ...value, workspace: event.target.value === "worktree" ? "worktree" : "checkout" })}>
        <option value="checkout">Project checkout</option>
        <option value="worktree">Fresh worktree</option>
      </select>
      <span className="obf-hint">Used by + when this bot owns a project. Personal chats stay personal.</span>
    </label>
    <label className="obf-field"><span className="obf-label">Starter prompt</span>
      <textarea aria-label="Starter prompt" value={value.initialPrompt} maxLength={8192} onChange={(event) => onChange({ ...value, initialPrompt: event.target.value })} placeholder="An optional starting point for new conversations…" />
      <span className="obf-hint">Prefills an empty draft. You can change everything before sending.</span>
    </label>
  </fieldset>;
}
