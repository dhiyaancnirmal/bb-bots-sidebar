import { useId } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

export function MachineSelect({ hosts, value, onValueChange, disabled = false, connectedOnly = false, label = "Machine" }: {
  hosts: { id: string; name: string; connected: boolean }[];
  value: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  connectedOnly?: boolean;
  label?: string;
}) {
  const id = useId();
  return <div className="obf-field min-w-0">
    <label htmlFor={id} className="obf-label">{label}</label>
    <Select value={value} onValueChange={onValueChange} disabled={disabled}>
      <SelectTrigger id={id} className="obf-select-trigger"><SelectValue placeholder="Select machine" /></SelectTrigger>
      <SelectContent>
        {value !== "" && !hosts.some((host) => host.id === value) ? <SelectItem value={value} disabled>Unavailable machine ({value})</SelectItem> : null}
        {hosts.map((host) => <SelectItem key={host.id} value={host.id} disabled={connectedOnly && !host.connected}>{host.name}{host.connected ? "" : " (offline)"}</SelectItem>)}
        {hosts.length === 0 && value === "" ? <SelectItem value="__unavailable__" disabled>No machines available</SelectItem> : null}
      </SelectContent>
    </Select>
  </div>;
}
