# Bots plugin

A BB plugin in TypeScript: `server.ts` and `lib/` (backend), `app.tsx` and `components/` (frontend), `tests/` (vitest). Run `npm ci`, then `npm test`, `npm run typecheck` and `npm run build`. A failing test's message says what to do.

## Safety

- This plugin is Dhiyaan's live sidebar on the Doji server, installed from `main`; its data holds his real bots. Never install, reload or update the plugin on the live server: build and verify on the Doji sandbox (`~/.agents/bin/bb-sandbox install-plugin <worktree>`, then a headless `bb browser-automation` session on `bb-sandbox url`) and open a PR. A bot's worker is refused live plugin changes by the `bb` wrapper (lib/spawn-guard-script.ts). The coordinator merges and deploys.
- Back up the live `data.db`, and the bots' private `state/` folder with it, before deploying a schema or migration change: rolling the code back rewrites MEMORY.md from the database row.
- Don't touch any other plugin's data.
- Give the plugin its own id before it is installed anywhere next to Tobi's.
- Never move a harness sign-in or session store. Never set a per-bot `CODEX_HOME`. A per-bot `CLAUDE_CONFIG_DIR` (the bot's skill view) must link every store to the real config folder and always comes with `CLAUDE_SECURESTORAGE_CONFIG_DIR` naming the default sign-in store, so no credential is linked or copied and macOS reads the same Keychain entry. A shadow `HOME` must link the real `~/Library`: macOS opens the login Keychain at `$HOME/Library/Keychains`, and without it a harness looks signed out and the Keychain prompts. `npm run smoke:harnesses` guards this.
- Tracked screenshots use synthetic bots, projects, machines and conversations only. Crop to the component and open every image before committing.
- Test message delivery with the SDK fake host; never send unsolicited live test messages.
