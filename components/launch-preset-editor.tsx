import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_PermissionModePicker as PermissionModePicker,
} from "@get-bb/plugin-sdk/app";
import type { LaunchPreset } from "../lib/launch-preset";
import type { Dispatch, SetStateAction } from "react";

export function LaunchPresetEditor({ value, onChange, hostId, disabled }: {
  value: LaunchPreset;
  onChange: Dispatch<SetStateAction<LaunchPreset>>;
  hostId: string;
  disabled: boolean;
}) {
  const execution = value.execution;
  const routing = hostId ? { kind: "host" as const, hostId } : undefined;
  return <fieldset disabled={disabled} className="obf-section">
    <legend className="obf-section-title">New conversations</legend>
    <label className="obf-check-row">
      <div><span className="obf-check-label">Use a preferred model</span></div>
      <input type="checkbox" checked={execution !== null} onChange={(event) => onChange({ ...value, execution: event.target.checked ? { providerId: "", model: "", reasoningLevel: "medium", permissionMode: null } : null })} />
    </label>
    {execution ? <div className="obf-choice-detail">
      <div className="obf-field obf-picker-field">
        <span className="obf-label">Model</span>
        <ProviderModelPicker value={execution} routing={routing} disabled={disabled || !hostId} className="obf-picker-control max-w-full" onChange={(selection) => onChange(current => current.execution ? { ...current, execution: { ...selection, permissionMode: current.execution.permissionMode } } : current)} />
      </div>
      <label className="obf-check-row">
        <div><span className="obf-check-label">Custom permissions</span></div>
        <input type="checkbox" checked={execution.permissionMode !== null} disabled={disabled || !execution.providerId} onChange={(event) => onChange({ ...value, execution: { ...execution, permissionMode: event.target.checked ? "accept-edits" : null } })} />
      </label>
      {execution.permissionMode !== null ? <div className="obf-field obf-picker-field">
        <span className="obf-label">Permission mode</span>
        <PermissionModePicker providerId={execution.providerId} value={execution.permissionMode} routing={routing} disabled={disabled || !hostId} align="start" onChange={(permissionMode) => onChange(current => current.execution?.providerId === execution.providerId && current.execution.permissionMode !== null ? { ...current, execution: { ...current.execution, permissionMode } } : current)} />
      </div> : null}
    </div> : <p className="obf-hint">Use the project’s model and permissions.</p>}
    <label className="obf-field"><span className="obf-label">Project workspace</span>
      <select aria-label="Project workspace" value={value.workspace} onChange={(event) => onChange({ ...value, workspace: event.target.value as LaunchPreset["workspace"] })}>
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
