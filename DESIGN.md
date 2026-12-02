# DESIGN.md: wa-multi-gateway

## Design Read
Reading this as: Multi-session WhatsApp Gateway Operations Console and Public Entry Portal for clinical and institutional operators (`wa-multi-gateway`), in a **Clinical Precision v2** style (`ENERGY 2 / RHYTHM 2 / MOTION 1`).

## Liveliness Dials
- **ENERGY: 2 (Balanced)**: Confident, structured institutional utility with crisp neutral-slate clarity, high-contrast operational controls, and clear primary emerald actions without loud marketing theatrics.
- **RHYTHM: 2 (Balanced)**: Landing sections alternate between asymmetric 7/5 hero + numbered workflow switcher, interactive Spintax variation sandbox + icon-indexed capability overview, and compact policy footer. Inside `/dashboard`, each workspace organizes around its primary operator decision rather than repeating identical bento templates.
- **MOTION: 1 (Calm Interactive)**: Purposeful GPU-composited (`transform` / `opacity`) micro-interactions (`--ease-clinical`, `140ms-210ms`): tactile button/tab press feedback, subtle KPI & session card hover elevation, smooth backdrop + dialog modal enter/exit, mobile drawer slide, view/subtab entrance transitions, popover/autocomplete reveals (`LiveSelect`, inline target picker, session action menu), animated 7-day stacked traffic bars, toast slide notifications, new live-inbox bubble entrance, and active `'connecting'` spinner rotation. Full `@media (prefers-reduced-motion: reduce)` disablement; zero endless decorative loops or generic bounces.

## Five Levers
1. **One focal point per screen**:
   - `/`: Asymmetric headline + primary account/console CTAs paired with interactive numbered gateway workflow explorer.
   - `/login` and `/register`: Unified split credential card pairing assured policy checklist with inline-toggle auth inputs.
   - `/dashboard` (Dasbor & Akun): Connected WhatsApp Accounts directory is primary; independent 3/4-column KPI telemetry tiles sit cleanly above; Quick Send & Live Activity sit in a balanced companion rail.
   - Each workspace tab prioritizes its primary task (Composer + Live WhatsApp Preview on Kirim, Directory + Tag/Bulk Controls on Kontak, Split-Pane Patterned Chat on Live Inbox, Rule Builder + Directory on Otomasi, API Key + Terminal-Header Snippet Workbench on Integrasi, Icon-Headed Settings & Stacked Metrics on Sistem).
2. **Hierarchical contrast (3-layer discipline)**: Clear separation between neutral-slate canvas (`--bg-canvas`), elevated white/obsidian card surface with subtle ambient shadow (`--bg-surface`), and recessed input/list wells (`--bg-subtle`). Control boundaries meet `>= 3.0:1` WCAG 1.4.11 (`--border-control`); all text meets `>= 4.5:1` WCAG AA (`>= 3.0:1` large text). Secondary buttons and badges use `--border-subtle` or soft translucent edges to avoid box-in-box border clutter.
3. **Whitespace as structure**: Generous outer breathing room on public views, clean 13px-14px operational readability inside `/dashboard`, and maximum 2 nested visual container levels.
4. **One deliberate accent**: Deep Clinical Emerald (`#047857` light / `#34D399` dark) marks primary actions, active navigation, and live connected states. Warm Amber (`#B45309` light / `#FBBF24` dark) is reserved strictly for pending QR/paused/security warnings; Semantic Red (`#DC2626` light / `#F87171` dark) is reserved strictly for failures and destructive actions.
5. **Identity motif**: Crisp SVG gateway mark, translucent frosted sticky header (`--header-glass`), emerald active rail indicator, subtle daily quota progress bars, and crisp tabular monospace tokens (`tabular-nums`) for session IDs, phone numbers, JIDs, and WIB timestamps.

## Color Tokens (WCAG AA Verified: Light & Dark)
| Token | Light Mode | Dark Mode | Purpose |
|---|---|---|---|
| `--bg-canvas` | `#F8FAFC` | `#090D11` | Cool-slate clinical page backdrop |
| `--bg-surface` | `#FFFFFF` | `#10161D` | Primary elevated workspace cards and modals |
| `--bg-subtle` | `#F1F5F9` | `#17202A` | Recessed toolbars, code wells, secondary inset wells |
| `--bg-hover` | `#E2E8F0` | `#1E2936` | Interactive hover surface |
| `--border-subtle` | `#E2E8F0` | `#23303F` | Structural hairlines, secondary buttons, and table dividers |
| `--border-control` | `#8694A2` | `#64748B` | Form inputs, checkboxes, control focus edges (`>= 3.0:1`) |
| `--text-primary` | `#0F172A` | `#F1F5F9` | Headings and primary values (`> 16:1`) |
| `--text-secondary` | `#334155` | `#CBD5E1` | Body copy and descriptions (`> 9.4:1`) |
| `--text-muted` | `#475569` | `#94A3B8` | Labels, metadata, timestamps (`> 6.4:1`) |
| `--brand-primary` | `#047857` | `#34D399` | Primary CTAs, active indicators, focus halo |
| `--brand-primary-hover` | `#065F46` | `#6EE7B7` | Primary CTA hover state |
| `--brand-ink` | `#FFFFFF` | `#052E16` | Text on primary CTA (`> 5.4:1`) |
| `--brand-surface` | `#ECFDF5` | `#0B2E24` | Active tab / connected status tint |
| `--brand-surface-text` | `#065F46` | `#A7F3D0` | Text inside brand tint (`> 7.2:1`) |
| `--amber-surface` | `#FFFBEB` | `#331E07` | Pending QR / paused queue / warning surface |
| `--amber-text` | `#92400E` | `#FDE68A` | Warning text (`> 6.8:1`) |
| `--danger-surface` | `#FEF2F2` | `#330E13` | Error / opt-out / destructive alert surface |
| `--danger-text` | `#991B1B` | `#FECACA` | Error text (`> 7.6:1`) |
| `--danger-solid` | `#DC2626` | `#F87171` | Destructive confirm button & unread counter (`> 4.8:1`) |
| `--bubble-out-bg` | `#047857` | `#065F46` | Live Inbox outbound bubble fill (calm in dark mode) |
| `--bubble-out-text` | `#FFFFFF` | `#ECFDF5` | Live Inbox outbound bubble text |

## Typography & Radius & Elevation Rules
- **Typography**: Offline-safe OS-native sans stack (`"Segoe UI Variable", "Segoe UI", system-ui, -apple-system, sans-serif`) and monospace (`"Cascadia Code", "Consolas", ui-monospace, SFMono-Regular, monospace`), zero CDN dependencies, `13px-14px` primary body/input legibility, `12px` metadata/labels, `-0.015em` heading tracking, and `tabular-nums`.
- **Border Radius**: `14px` (`rounded-xl`) for outer workspace cards and modals, `10px` (`rounded-lg`) for inputs, buttons, and inner list rows, `9999px` (`rounded-full`) for semantic status pills.
- **Elevation**: Cards carry `--shadow-card` resting elevation over `--bg-canvas` with `--border-subtle` hairlines; floating overlays (`LiveSelect`, dropdown menus, modals, toasts) carry `--shadow-card-hover` / `.app-surface-elevated` with subtle backdrop blur.
- **Icons**: Local `lucide.min.js` icons paired with explicit labels or `aria-label`, plus a crisp SVG vector brand mark in the shell header.

## Responsive & Breakpoint Strategy
- **Mobile (`< 640px`)**: Single-column stacking, `44px` minimum tap targets on all interactive controls, compact translucent top header with labeled `Menu` drawer trigger, dedicated conversation-list vs active-thread toggle in Live Inbox.
- **Tablet / Small Laptop (`640px - 1023px`)**: Intermediate two-column grids for metrics, cards, and form fields; labeled `Menu` drawer remains cleanly accessible.
- **Desktop (`>= 1024px`)**: Sticky `256px` left console navigation rail + fluid workspace canvas (`max-w-[1520px]`), `64px` translucent header bar, and balanced multi-column split workbenches.
