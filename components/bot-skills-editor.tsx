import { useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { BotSkill, rpcContract } from "../contract";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { failure } from "../hooks/use-action";

const MAX_SELECTED_SKILLS = 50;
const SEARCH_THRESHOLD = 6;

export function BotSkillsEditor({ selected, onChange, disabled }: {
  selected: string[];
  onChange: (value: string[]) => void;
  disabled: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [skills, setSkills] = useState<BotSkill[] | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void rpc.call("bot_skill_catalog", null).then(
      (result) => { if (current) setSkills(result); },
      (cause: unknown) => { if (current) setError(failure(cause)); },
    );
    return () => { current = false; };
  }, [rpc]);
  const needle = query.trim().toLowerCase();
  const visible = skills?.filter((skill) => `${skill.name} ${skill.description ?? ""} ${skill.provider ?? ""}`.toLowerCase().includes(needle));
  const missing = skills ? selected.filter((id) => !skills.some((skill) => skill.id === id)) : [];
  const showSearch = Boolean(skills && skills.length > SEARCH_THRESHOLD);
  return <fieldset disabled={disabled} className="obf-skills-editor">
    <div className="obf-skills-heading">
      <p className="obf-hint">Choose the skills available to this bot and its child conversations. Leave empty to keep all installed skills.</p>
      <span className="obf-count" aria-label={`${selected.length} of ${MAX_SELECTED_SKILLS} skills selected`}>{selected.length}/{MAX_SELECTED_SKILLS}</span>
    </div>
    {showSearch ? <Input aria-label="Search installed skills" placeholder="Search installed skills" value={query} onChange={(event) => setQuery(event.target.value)} /> : null}
    {error !== null ? <p role="alert" className="obf-error">{error}</p> : null}
    {skills === null && error === null ? <div role="status" className="obf-empty-state">Loading skills…</div> : null}
    {visible?.length === 0 ? <div className="obf-empty-state">{needle !== "" ? "No matching skills." : "No user skills installed."}</div> : null}
    {(visible !== undefined && visible.length > 0) || missing.length > 0 ? <div className="obf-skills-list">
      {visible?.map((skill) => {
        const active = selected.includes(skill.id);
        return <label key={skill.id} className="obf-check-row obf-skill-row">
          <div>
            <span className="obf-skill-title"><span className="obf-skill-name">{skill.name}</span>{skill.provider !== null && skill.provider !== "" ? <span className="obf-skill-provider">{skill.provider}</span> : null}</span>
            {skill.description !== null && skill.description !== "" ? <span className="obf-check-description" title={skill.description}>{skill.description}</span> : null}
          </div>
          <input type="checkbox" aria-label={`Use ${skill.name}`} checked={active} disabled={!active && selected.length >= MAX_SELECTED_SKILLS}
            onChange={() => onChange(active ? selected.filter((id) => id !== skill.id) : [...selected, skill.id])} />
        </label>;
      })}
      {missing.map((id) => <div className="obf-skill-missing" key={id}>
        <span className="obf-skill-missing-copy" title={id}>Unavailable skill</span>
        <Button type="button" size="sm" variant="ghost" onClick={() => onChange(selected.filter((value) => value !== id))}>Remove</Button>
      </div>)}
    </div> : null}
  </fieldset>;
}
