# NSE stock scanners — four independent daily reports

No union/intersection scanner. The four scripts in `scanners/` are byte-for-byte copies of the four uploads, renamed for convenience:

| Dashboard section | Original upload |
| --- | --- |
| Swing Scanner V1 | chatgpt-nse-swing-scanner-updated1(4).mjs |
| Swing Scanner V2 | chatgpt-nse-swing-scanner-updated2(1).mjs |
| Pullback Scanner | nse-pullback-scanner(1).mjs |
| Price Action Scanner | price-action-pattern-scanner(1).mjs |

The existing strategies, thresholds, report charts, CSVs and top limits are unchanged. The runner fetches the NSE equity universe once, normalizes and trims symbols, and passes the same universe to each script. It uses separate temporary output folders so the two swing reports (which use the same filename) cannot overwrite each other. A per-run cache reuses identical successful Yahoo requests, especially V1/V2, without mixing different historical ranges. Raw data caches are not published by the wrapper.

## Fastest setup: GitHub Actions + GitHub Pages

1. Unzip the project. Create an empty GitHub repository named `stock-scanners` at https://github.com/new. Select **Public** if you want the free public web dashboard. If you prefer to keep your code and results private, select **Private** and use the email/artifact option below. Do not add an initial README.
2. From Terminal, open the extracted `stock-scanners` folder:

   ```bash
   cd ~/Downloads/stock-scanners
   git init
   git add .
   git commit -m "Add four independent stock scanners"
   git branch -M main
   git remote add origin https://github.com/YOUR_USERNAME/stock-scanners.git
   git push -u origin main
   ```

   Replace YOUR_USERNAME and adjust your folder location. Authenticate to GitHub using your usual Git credentials. The hidden `.github/workflows` folder must be included.
3. **Public dashboard only:** repository Settings → Pages → Build and deployment → Source → **GitHub Actions**. If necessary, enable Actions in repository Settings → Actions → General. Private/email-only repositories can skip Pages entirely.
4. Open repository **Actions → Daily NSE stock scanners → Run workflow → Run workflow** (branch main). A first live run may take several minutes or longer.
5. Open Settings → Pages after deployment for the actual URL (normally https://YOUR_USERNAME.github.io/stock-scanners/). Bookmark it. Open one of four cards for its independent HTML report and CSV if available. If Pages is disabled, download **scanner-reports** from the workflow run's Artifacts section and open index.html.

The scheduled workflow starts at **4:07 PM Indian time, Monday–Friday**. GitHub's scheduler can delay jobs, and inactive public repositories can have scheduled runs disabled after 60 days; re-enable from the Actions tab if needed. The workflow uses the latest code on the default branch. No persistent Node server, database or npm install is needed.

### Cost and visibility

Standard GitHub-hosted runners in public repositories and public Pages can be free. Private repositories have plan-specific minute/storage allowances; watch usage under Settings → Billing. Pages on the free plan is public. A public repo makes **both all four scripts and published scan reports (including their charts, price data and capital defaults)** public, so use this option only if you are comfortable with that and your data provider permits public redistribution. For personal use, a private repo with email and downloadable artifacts is preferable. Set the repository variable `PUBLISH_PAGES=false` if you want a public repo without deploying Pages.

## Optional: receive a daily email

This is a single email with four separate scanner sections and a separate CSV attachment for each scanner with an exported CSV. No union or common-stock shortlist is computed.

1. Use a dedicated sender Gmail account if possible. Enable 2-Step Verification and create an App Password at https://myaccount.google.com/apppasswords (only eligible accounts support this). Never place the app password in a script or commit, and never use your normal Gmail password.
2. In your repo, open Settings → Secrets and variables → Actions → **Secrets** → New repository secret, and add:

   | Name | Value |
   | --- | --- |
   | GMAIL_USER | Sender Gmail address |
   | GMAIL_APP_PASSWORD | Google-generated app password |
   | REPORT_TO | Recipient address (optional; defaults to sender) |

3. If you are using the public dashboard, add an Actions **variable** named `REPORT_URL` with your actual Pages URL, e.g. https://YOUR_USERNAME.github.io/stock-scanners/ . With no URL, the email gives a link to the workflow artifacts instead.
4. Run the workflow manually once to verify that the email works. Without credentials, email is skipped. If SMTP fails, your artifact and public dashboard still publish; inspect the optional-email step. Gmail may restrict certain accounts or cloud sign-ins.

## Test locally (Node 22+)

```bash
node run-all.mjs --fixture
open preview/index.html  # macOS
```

This deliberately uses synthetic data. The preview is labeled and cannot be emailed by the workflow.

To run a real scan:
```bash
node run-all.mjs
open site/index.html
```

To test a few real NSE symbols first, put one ticker per line into `symbols.txt` (for example RELIANCE.NS, HDFCBANK.NS and TCS.NS, each on its own line):

```bash
node run-all.mjs --symbols symbols.txt
```

If you commit a file named `symbols.txt` at the repo root, the scheduled workflow uses that exact universe; otherwise it scans the full NSE EQ universe. It does not silently fall back to a smaller universe. The runner stores each scanner's results inside `site/<scanner>/report.html` and `results.csv` when available. It replaces the previous local dashboard at each live run. The website shows the most recent run only; workflow artifacts are retained for 7 days.

## Data quality and troubleshooting

- NSE's equity list and Yahoo Finance endpoints are external and can reject cloud traffic, rate-limit, change, or be temporarily unavailable. Live GitHub connectivity has not been verified. First try a small symbol list. Check workflow logs for 403, 429, timeouts or low coverage. Use an authorized market-data source if necessary.
- The runner displays the usable-history count (based on each original scanner's candle-loader minimum) and date of the latest input candle. It marks coverage below 70% or any returned history ending before the scheduled IST date as a warning. Trading holidays are not explicitly skipped; older candles are flagged instead. The original scripts may include stale stocks in their reports; check each candidate's date. Coverage checks are diagnostic and do not alter screening filters.
- An all-data outage generates a failed card, not a misleading zero-match result. Genuine zero matches generate a readable empty report. One failed scanner does not prevent the other scanners from running.
- Dashboard totals count distinct symbols in the exported CSV; they are not the number of all possible matches before the scanner's existing top cutoffs. Scanner V1 and V2 can legitimately have overlapping symbols; their results are never merged.
- Charts in three original reports use Plotly's CDN; browser internet access is required for those charts. Price Action uses its original embedded chart.
- Each scanner has a 20-minute execution limit. The workflow has a 90-minute limit. A scan may exceed these limits for a large universe or slow provider. A full NSE scan may consume thousands of HTTP requests even with caching, and provider restrictions must be respected.
- A failed scan is shown in the dashboard and workflow log. The workflow intentionally publishes available reports even on partial failure; if the entire runner is canceled or crashes before creating the site, the existing Pages deployment may remain.
- This is a screening utility, not a validated trading strategy. Verify stock data and trading decisions independently.

## Local verification performed

- All four originals copied unchanged.
- Synthetic `--fixture`: four distinct report pages, results for pullback and price action, correct zero-match status for both swing scanners on that fixture.
- Both swing scanners' original `--demo` runs also created their HTML and CSV files.
- Synthetic `--fixture-failure`: all four correctly marked failed, exit code 2, no false zero matches.
- No actual live scan, Pages deployment or SMTP delivery has been performed in this environment.
