# LinkedIn Applicants Scraper

Node.js + Playwright script that automates extracting applicant data from a job posting on **LinkedIn Hiring** (name, email, phone, LinkedIn profile, location, current role, resume link) and exports it to Excel.

## Features

- ✅ Extracts name, email, phone, LinkedIn URL
- ✅ Captures location and current role/headline
- ✅ Attempts to detect years of experience from LinkedIn's AI-generated evaluation
- ✅ Grabs a temporary resume/CV link (if available)
- ✅ Automatically walks through every page of applicants for the job
- ✅ Exports everything to a formatted Excel file
- ✅ Reuses the LinkedIn session across runs (no repeated logins)
- ✅ Simulates human behavior with randomized delays between actions

## Requirements

- Node.js 18+
- A LinkedIn account with **Hiring / Recruiter** access to the job posting you want to scrape (i.e. you must be able to see the list of applicants at linkedin.com/hiring)

## Installation

1. **Install dependencies:**
```bash
npm install
```

2. **Install the Playwright browser:**
```bash
npm run install-browser
```

3. **Set up credentials:**
```bash
cp .env.example .env
```

Edit `.env` with your details (see [Environment variables](#environment-variables) below).

⚠️ **`.env` must never be committed to git** — it holds your LinkedIn password in plain text. It's already listed in `.gitignore`.

## How to get `APPLICANTS_URL`

1. On LinkedIn, open the job posting you want to scrape and go to its applicants tab ("Applications").
2. Click on any applicant in the list.
3. Copy the browser URL. It should look like:
   ```
   https://www.linkedin.com/hiring/applicants/?applicationId=<ID>&rating=ALL&jobId=<ID>
   ```
4. Paste that full URL into `APPLICANTS_URL` in your `.env`.

The script only uses two parameters from that URL:
- **`jobId`**: identifies the job posting — this is the one that actually matters.
- **`rating`**: filters applicants by status (`ALL`, `UNRATED`, `GOOD_FIT`, etc.). Use `ALL` to see every applicant.

`applicationId` isn't used for anything (the script builds its own detail URL for each candidate), so it doesn't matter if it's stale or belongs to any random applicant.

## Usage

```bash
npm start
```

The first time you run the script:
1. A browser window opens (unless `HEADLESS=true`) on the LinkedIn login page.
2. If there's no saved session, you have **3 minutes** to log in manually (including any 2FA challenge LinkedIn throws at you).
3. Once logged in, the script saves the session to `playwright-state/state.json` — subsequent runs won't ask you to log in again, as long as that session stays valid.
4. It walks through the job's applicant list (paginating in batches of 25) to collect their `applicationId`s.
5. It visits each candidate's detail page, extracts their data, and saves everything to Excel.

## Environment variables

| Variable | Description |
|---|---|
| `LINKEDIN_EMAIL` | Your LinkedIn email (only used for the initial login) |
| `LINKEDIN_PASSWORD` | Your LinkedIn password (only used for the initial login) |
| `APPLICANTS_URL` | URL of the job's applicants page (see above) |
| `HEADLESS` | `true` to run without a visible browser window, `false` to watch it (recommended the first time, for manual login) |
| `DELAY_MS` | Base delay in milliseconds between actions (default: `2000`; not recommended to go below `1000`) |
| `MAX_APPLICANTS` | Cap on how many applicants to process in a single run (default: `500`) |

## Where output files go

```
output/
  excel/          linkedin_applicants_<date>.xlsx   (one file per run)
  screenshots/    initial_page.png                  (snapshot of the first applicants page)
logs/             manual logs if you redirect stdout, e.g.: npm start > logs/run_$(date +%s).log
playwright-state/ state.json  → LinkedIn session cookies (sensitive, see below)
```

`output/`, `logs/`, `playwright-state/` and `.env` are all in `.gitignore` — none of this gets pushed to the repo.

## Generated Excel structure

| Column | Description |
|---|---|
| ID | Sequential number within the run |
| Application ID | LinkedIn's internal ID for that application |
| Nombre | Candidate's name |
| Email | Extracted from the "Contact" menu on the candidate's panel |
| Teléfono | Extracted from the "Contact" menu on the candidate's panel |
| LinkedIn URL | Link to the candidate's public profile |
| Ubicación | Location listed on the profile |
| Experiencia Actual | Headline / current role shown on the panel |
| Años de Experiencia | Best-effort, parsed from LinkedIn's "Requirements" text; left as "No especificado" when it can't be determined with confidence (see note below) |
| CV URL | Signed, **temporary** link (expires within hours) to the resume document, if the candidate attached one |

**Note on "Años de Experiencia":** LinkedIn doesn't expose this as a structured field; the script infers it from the free-text explanation LinkedIn's AI generates in the "Requirements" section (phrases like *"The candidate has 4 years of experience..."*). That text is AI-generated prose and its wording varies between candidates, so this field is best-effort: if a number of years can't be explicitly attributed to the candidate (for example, when LinkedIn only states the job's minimum requirement without confirming it for that specific candidate), the script leaves it as "No especificado" rather than risk reporting an incorrect value.

## ⚠️ This project depends on LinkedIn's current HTML structure — it's fragile by design

LinkedIn doesn't offer a public API for this, so the script reads the rendered HTML page directly. LinkedIn can (and already did once, in 2026) completely redesign this interface without notice, breaking extraction. The current "Applications" UI uses generated/hashed CSS classes that change between builds (e.g. `a2017211`, `_381952ee`), so classic CSS selectors are **not** viable. Instead, the script relies on more stable anchors:

- `componentkey="paginatedApplicantCard-{applicationId}"` to list candidates and paginate.
- The `a[target="_blank"][href*="linkedin.com/in/"]` link in the candidate's header, for name/location/role/profile.
- The accessible **"Contact"** button (matched by `role`/accessible name, not by class) to reveal email and phone.
- A network interception when clicking "Resume", to capture the signed CV URL.

If LinkedIn redesigns this screen again, these anchors will most likely break too. If the script stops finding data:

1. Run with `HEADLESS=false` and manually inspect what changed.
2. Check `output/screenshots/initial_page.png` from the last run.
3. Update the selectors in `extractApplicantData()` and `scrapeApplicants()` in `scraper.js`.

## Troubleshooting

### "Error al iniciar sesión" (login error)
- Double-check your credentials in `.env`.
- If LinkedIn requires verification (2FA, captcha), the script waits up to 3 minutes for you to complete it manually with `HEADLESS=false`.

### "No se extrajeron datos" / fields showing "No disponible"
- LinkedIn may have changed its HTML structure again — see the section above.
- Run with `HEADLESS=false` to watch what's happening live.
- Verify `APPLICANTS_URL` has a valid `jobId` and that your account can view that job posting.

### The script is too slow
- Lower `DELAY_MS` in `.env` (not recommended below `1000`).
- The delays exist to simulate human behavior and reduce the risk of LinkedIn flagging the account for automated activity.

### The saved session stopped working
- Delete `playwright-state/state.json` and re-run the script with `HEADLESS=false` to log in again.

## Security and privacy

- `playwright-state/state.json` holds your LinkedIn **session cookies** — anyone with that file can act as you on LinkedIn without needing your password. Never share it or commit it to any repository.
- `.env` holds your password in plain text. Never commit it to any repository.
- The generated Excel files contain real applicants' personal data (email, phone). Treat them as sensitive: don't push them to public repositories or share them outside the hiring process.
- The exported CV link is a short-lived (hours) signed LinkedIn URL — not a permanent link.

## Important — Legal and ethical considerations

⚠️
- This script uses your own LinkedIn account.
- It only accesses applicant data for a job posting you created and manage.
- Respect the configured delays to avoid overload and reduce the risk of LinkedIn detecting automated activity.
- Automated scraping may violate LinkedIn's Terms of Service. Use it at your own risk and responsibility, and only for your own hiring processes.

## Disclaimer

This script is for educational and personal use, as a support tool for your own hiring processes. Scraping may violate LinkedIn's terms of service. Use it at your own risk and responsibility.
