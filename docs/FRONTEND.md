# Frontend: vanilla pages and the React pages (stage 5)

Orbisync's screen is moving to React + TypeScript one page at a time (the "Strangler Fig" pattern). In stage 5 only two
pages moved: **Shipments** (`#/shipments`) and **AI Command Center** (`#/command`). Every other page is unchanged vanilla
JavaScript in `public/`.

## How the two live together

| | Vanilla (`public/*.js`) | React (`frontend/` → built to `public/app/`) |
|---|---|---|
| Router | `public/views.js` hash router: the **only** router | None. It receives the hash parameters from `views.js` |
| Pages | Every page except the two below; the old Shipments/Command code stays as the fallback | `#/shipments`, `#/command` |
| DOM | Everything else, including the header search, toasts, the load detail window and the dispatch window | One `<div class="react-root">` inside `#shipmentsView` / `#commandView`, only while that page is open |
| Sign-in | HttpOnly session cookie (unchanged) | The same cookie (`fetch` same-origin). No token in `localStorage` |
| Styles | `styles.css`, `theme.css` | The same classes and design tokens; no CSS of its own |

- `views.js` calls `window.VeyraReact.mount(view, container, { params })` on those two routes and
  `window.VeyraReact.unmountExcept(view)` on **every** route change, so leaving the page unmounts React before any vanilla
  code writes to that container. While React is mounted, the vanilla `renderShipments()` / `renderCommand()` only ask
  it to reload, they draw nothing.
- React calls the vanilla app through `frontend/src/shared/legacy.ts` only (`navigate`, `toast`, `openShipmentDetails`,
  `openDispatch`, the header search, the formatters). The detail and dispatch windows stay vanilla in this stage.
- Loading: `index.html` loads `app/veyra-react.js` (about 1 kB) as a same-origin module on every page. React (about 66 kB
  gzipped) and each page are separate chunks, downloaded the first time one of the two pages is opened, then cached
  (`Cache-Control: immutable`, the names carry a content hash).

## Rollback

- **Without a code change:** set `FRONTEND_REACT_VIEWS=off` in the host's variables (Railway → Variables) and redeploy or
  restart. Both pages are drawn by the old vanilla code again. `FRONTEND_REACT_VIEWS=command` keeps only Command in React.
  Empty or unset = both in React.
- **Automatic:** if a browser cannot download the React files, `views.js` draws the vanilla page instead.

## Working on the React pages

```bash
npm install
npm run typecheck        # strict TypeScript (tsc --noEmit)
npm run build:frontend   # writes public/app/ (commit it)
npm run dev:frontend     # rebuilds public/app/ on every change; run npm run dev next to it
```

- **The built files in `public/app/` are committed.** Hosting needs no build step and no extra packages (React, Vite and
  TypeScript are devDependencies). CI rebuilds and fails if `public/app/` is not up to date.
- TypeScript is `strict`; API responses are typed in `frontend/src/shared/types.ts`; no `any`.
- Rules checked by `test/frontend-react.test.js`: no `innerHTML` / `dangerouslySetInnerHTML` / `eval`, no browser storage
  writes, no other origins, no router of React's own, a small loader, the CSP unchanged, the rollback setting.
- `test/react-smoke.test.js` opens the app in Chromium with synthetic data: sign-in, list, search, paging, status change,
  status tab, detail window, unmount on leaving, Command Center and a switch (by keyboard), logout, no CSP violation, and
  both rollbacks. It is skipped when Playwright is not installed; CI's `frontend` job installs it.

## Next pages

Move one page per change, the same way: a React page in `frontend/src/<page>/`, a name in `REACT_CONTAINERS` (views.js)
and in the loader (`frontend/src/main.ts`), the server's `REACT_VIEW_NAMES`, a smoke test, and keep the vanilla function
until the React page has run in production for a while.

## Invoices (`#/invoices`, `public/invoices.js`, `public/invoices.css`)

Side-menu link "Invoices" (shown to people with `invoices:read`). Screens: the list with status filters (all, draft, approved, sent, cancelled); "New invoice" (customer, currency, dates, lines with quantity, unit price, discount % and tax %, notes) and "Draft from a load"; one invoice (customer, lines, the totals the server stored, PDF preview in a frame, Open / Download PDF, Edit and Approve for a draft, Send for an approved one: by hand, SMS or WhatsApp, Cancel with a reason, and the history with the send history); "Template & numbering" (prefix, seller details, tax name and default rate, due days, bank details, footer; changed only by someone who can approve). The page never computes totals: it shows what the server saved. The staff PDF is shown in a same-origin frame (`X-Frame-Options: SAMEORIGIN` on `?inline=1` only). Browser test: `test/invoices-browser.test.js` (phone width, no CSP errors).

## Reports (`#/reports`, `public/reports.js`, `public/reports.css`)

One generic screen for all seven reports: tabs, a date range, KPI cards from `totals`, a table from `columns` and `rows`, the "How this is calculated" list and the accountant note exactly as the server sends them. "Download CSV" fetches `?format=csv`; "Print / PDF" opens the browser's print dialog (the print layout hides everything but the report). The old `#/analytics` screen is untouched.
