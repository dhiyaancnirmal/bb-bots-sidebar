# BOT-16 working notes (uncommitted)

Branch: bb/bot-16-bot-editor-and-dialogs-with-openbot-polis-thr_dwfguk4ufv in this thread worktree. Dev BB: root /dev/shm/dnirmal/BOT-16, port 47361, started; browser session ae24bd5f-cd3d-40ea-8415-d06c83aabb8f.
References: /dev/shm/dnirmal/BOT-13/frames/ob/form-light.png and form-dark.png; exact settings panel crop x1079-1440. Clone /dev/shm/dnirmal/BOT-13/openbot. Baselines /dev/shm/dnirmal/BOT-16/shots/baseline-editor-*.png.
Current: c9fb465 wired openbot-forms.css; commit 2c7465e fixed doubled centering by removing translate(-50%,-50%) from keyframes because Tailwind v4 uses the separate translate property. First compare shown: compare-editor-first-light.png.
Observed current editor: centered 480px dialog, radius/shadow close; dense dialog chrome; small avatar beside name/role per contract; native checkbox/select controls still visually simple; long Bot tab scrolls behind fixed footer; starter prompt clipped at bottom; OpenBot reference uses full-height settings panel, 15px fields, 8px radius, generous 20-24px spacing, grouped rows for model/permissions, minimal borders/shadows.
Constraints: owned files only; preserve explicit Save, dirty close, tabs, context docs, memory/settings hashes, ownership/project behavior, responsive drawer, tests/public-sdk. No backing projects. No live BB. No AI attribution in PR.
Verification: bash -lc 'taskset -c 0-23 npm run typecheck'; same npm test and npm run test:library.
Dev loop: BOT2_ROOT=/dev/shm/dnirmal/BOT-16 BOT2_PORT=47361 spikes/BOT-2/dev.sh up|install|status|down.
