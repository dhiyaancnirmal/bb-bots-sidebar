# DOM hooks

Measured in the default palette, light mode, at 1440×900. Backgrounds and borders are computed values. `transparent` means `rgba(0, 0, 0, 0)`. Fonts: S = `-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", "Noto Sans Arabic", sans-serif`; I = `"Inter Variable", Inter, sans-serif`; M = `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace`. Default border below is `0px solid oklch(0.904954 0 0)`.

| Surface and selector | Tag | Background | Border | Radius | Font / size |
|---|---|---|---|---|---|
| Sidebar `nav[aria-label="Bots and threads"]` | nav | transparent | default | 0px | S / 16px |
| Bot `.agent-row` (`.agent-row-active`, `[aria-pressed=true]`) | button | transparent | 0px none rgb(20, 20, 20) | 8px | S / 16px |
| Selected thread `.ob-chat-row[aria-current=page]` | button | color(srgb 0.944142 0.944314 0.94433) | 0px none rgb(20, 20, 20) | 8px | S / 14px |
| Other thread `.ob-chat-row:not([aria-current])` | button | transparent | 0px none rgb(58, 58, 60) | 8px | S / 14px |
| Bots and Chats `.ob-section-toggle[aria-expanded]` | button | transparent | 0px none rgb(96, 96, 101) | 8px | S / 16px |
| View `button.ob-view-button[aria-label^="View:"]` | button | transparent | 0px none rgb(58, 58, 60) | 7px | S / 13px |
| Thread title area `button[aria-label="Thread actions"]` parent twice | div | transparent | default | 0px | I / 16px |
| User message `[data-markdown-preview]` containing user text | div | transparent | default | 0px | I / 13px |
| Assistant message `[data-markdown-preview]` containing plan | div | transparent | default | 0px | I / 13px |
| Code wrapper `.rounded-md.border.bg-surface-recessed` | div | oklab(0.3211 0 0 / 0.06) | 1px solid oklch(0.904954 0 0) | 6px | I / 13px |
| Code `pre.bb-code-highlight` | pre | transparent | default | 0px | M / 13px |
| Language label wrapper `[data-clipboard-ignore]` within code wrapper; label `span.font-mono.text-xs.uppercase` | div | transparent | default | 0px | I / 13px |
| Composer `form[data-promptbox]` | form | oklch(1 0 0) | 1px solid oklch(0.904954 0 0) | 12px | I / 16px |
| Editor `#thread-detail-follow-up-composer[role=textbox]` | div | transparent | default | 0px | I / 13px |
| Send `button[aria-label^=Submit]` (disabled) | button | transparent | default | 6px | I / 12px |
| Model `button[aria-label^="Provider, model"]` | button | transparent | 0px none oklch(0.904954 0 0) | 6px | I / 12px |

Tool-call rows are absent from this target thread; no computed values were available.

Sidebar data attributes: `data-color`, `data-expression`, `data-flip-key`, `data-kind`, `data-mood`, `data-motion`, `data-open`, `data-shape`, `data-state`.

Composer data attributes: `data-icon`, `data-icon-root`, `data-placeholder`, `data-promptbox`, `data-promptbox-action-row`, `data-promptbox-editor-content`, `data-promptbox-editor-scroll`, `data-promptbox-expanded-only`, `data-promptbox-input-region`, `data-promptbox-layout`, `data-promptbox-main`, `data-promptbox-send-menu`, `data-promptbox-standard-actions`, `data-promptbox-submit-action`, `data-promptbox-submit-group`, `data-state`.
