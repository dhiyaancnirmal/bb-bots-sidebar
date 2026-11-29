import { useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { BotSkill, rpcContract } from "../contract";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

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
      (cause: unknown) => { if (current) setError(cause instanceof Error ? cause.message : String(cause)); },
    );
    return () => { current = false; };
  }, [rpc]);
  const needle = query.trim().toLowerCase();
  const visible = skills?.filter((skill) => `${skill.name} ${skill.description ?? ""} ${skill.provider ?? ""}`.toLowerCase().includes(needle));
  const missing = skills ? selected.filter((id) => !skills.some((skill) => skill.id === id)) : [];
  return <fieldset disabled={disabled} className="space-y-2">
    <p className="text-xs text-muted-foreground">Choose the skills this bot and its child conversations can read with the bot skills tool.</p>
    <Input aria-label="Search installed skills" placeholder="Search installed skills" value={query} onChange={(event) => setQuery(event.target.value)} />
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    {!skills && !error ? <p role="status" className="text-sm text-muted-foreground">Loading skills…</p> : null}
    {visible?.length === 0 ? <p className="text-sm text-muted-foreground">{needle ? "No matching skills." : "No user skills installed."}</p> : null}
    {visible?.map((skill) => {
      const active = selected.includes(skill.id);
      return <label key={skill.id} className="flex items-start gap-2 rounded px-2 py-1.5 hover:bg-state-hover">
        <input type="checkbox" className="mt-0.5 accent-primary" checked={active} disabled={!active && selected.length >= 50}
          onChange={() => onChange(active ? selected.filter((id) => id !== skill.id) : [...selected, skill.id])} />
        <span className="min-w-0 text-xs">
          <span className="font-medium">{skill.name}</span>
          {skill.provider ? <span className="ml-1.5 text-muted-foreground">{skill.provider}</span> : null}
          {skill.description ? <span className="block text-muted-foreground">{skill.description}</span> : null}
        </span>
      </label>;
    })}
    {missing.map((id) => <div className="flex items-center justify-between gap-2" key={id}>
      <span className="truncate text-xs text-muted-foreground" title={id}>Unavailable skill</span>
      <Button type="button" size="sm" variant="ghost" onClick={() => onChange(selected.filter((value) => value !== id))}>Remove</Button>
    </div>)}
  </fieldset>;
}
