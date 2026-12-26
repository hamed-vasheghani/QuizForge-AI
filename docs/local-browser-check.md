# Run the local browser checks

Use Node.js 22.18.0 or a newer 22.x release and run the npm commands from the repository root. The first setup needs network access to download the locked packages and Chromium.

```sh
npm --prefix frontend ci
npm --prefix e2e ci
npx --prefix e2e playwright install chromium
```

**Port 4173 must be free before testing.** Outside CI, Playwright can reuse an existing server whose settings may send requests to real services. [Playwright](../e2e/playwright.config.ts) sets the local mock URLs only when it starts Vite itself. Check that sign-in uses `http://127.0.0.1:4173/supabase-mock` and API calls use `http://127.0.0.1:4173/api-mock`. You can leave the backend stopped.

```sh
npm --prefix e2e test
```

The six Chromium tests cover sign-in feedback, accessibility, the PDF-to-quiz flow, saved answers and source-page caching. Passing these checks verifies browser behavior with simulated responses. Live services require separate testing.

## Diagnose a failure

- If Chromium is missing, repeat the browser installation step after installing the locked dependencies.
- If Linux reports missing system libraries, CI uses `npx --prefix e2e playwright install --with-deps chromium`. This installs system-wide packages and may require administrator privileges and approval.
- If Vite fails to start, check port 4173 and the frontend installation.
- If an assertion fails, inspect the trace, screenshot or video under `e2e/test-results/`. To watch just the saved-answer test, run `npm --prefix e2e run test:headed -- short-answer-history.spec.ts`.
