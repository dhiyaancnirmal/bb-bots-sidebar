import { createContext, useContext, useMemo } from "react";
import type { CSSProperties, ReactNode } from "react";
import { experimental_ProviderIcon as ProviderIcon, experimental_useProviders as useProviders } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { threadIdentity, type IdentityProjects, type IdentityProviders } from "../../lib/thread-identity";
import { Split } from "./icons";

interface IdentitySources { projects: IdentityProjects; providers: IdentityProviders }
const EMPTY: IdentitySources = { projects: new Map(), providers: new Map() };
const IdentityContext = createContext<IdentitySources>(EMPTY);

/** Reads the provider directory once for the whole list, so a row only looks its own project and harness up. */
export function ThreadIdentityProvider({ projects, children }: { projects: readonly { id: string; name: string }[]; children: ReactNode }) {
  const directory = useProviders();
  const value = useMemo<IdentitySources>(() => ({
    projects: new Map(projects.map((project) => [project.id, project])),
    providers: new Map(directory.providers.map((provider) => [provider.id, provider])),
  }), [projects, directory.providers]);
  return <IdentityContext.Provider value={value}>{children}</IdentityContext.Provider>;
}

/**
 * The lead of a conversation without a bot: its project as a tinted tile with a two-letter monogram, and the
 * harness it runs on as a small mark in the corner. The split glyph only when neither is known.
 */
export function ThreadIdentityTile({ thread }: { thread: PluginSidebarThread }) {
  const { projects, providers } = useContext(IdentityContext);
  const identity = useMemo(() => threadIdentity(thread, projects, providers), [thread.projectId, thread.providerId, projects, providers]);
  if (!identity.monogram && !identity.harness) return <span className="ob-thread-icon"><Split /></span>;
  return <span className="ob-identity" aria-hidden="true" title={identity.label}
    style={identity.color ? { "--ob-identity-hue": identity.color } as CSSProperties : undefined}>
    <span className="ob-identity-tile" aria-hidden="true">{identity.monogram || "·"}</span>
    {identity.harness ? <span className="ob-identity-harness" aria-hidden="true">
      {identity.harness.logoUrl || identity.harness.glyph
        ? <ProviderIcon providerKind="agent" provider={{ id: identity.harness.id, logoUrl: identity.harness.logoUrl, icon: identity.harness.glyph ? { glyph: identity.harness.glyph } : null }} aria-hidden="true" />
        : identity.harness.letter}
    </span> : null}
  </span>;
}
