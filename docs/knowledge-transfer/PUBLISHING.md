# Publishing the site

The published site has two parts:

| URL path | Source                                             | What it is                                          |
| -------- | -------------------------------------------------- | --------------------------------------------------- |
| `/`      | [`docs/site/`](../site/)                           | the landing page, the roadmap and the shared assets |
| `/docs/` | [`docs/knowledge-transfer/site/`](site/index.html) | this knowledge-transfer guide                       |

Both are plain HTML, CSS and a little JavaScript. There is no build step, no CDN, no font files, no
tracker and no ACP server. All URLs are relative, so the site works under a project-site prefix
(`https://<owner>.github.io/<repository>/`). Old guide links such as `/#engine` still work: the
landing page forwards a known chapter id in the hash to `/docs/#<id>`
(`docs/site/assets/forward.js`; keep its list the same as `pageLabels` in the guide's `app.js`).

## Local preview

`docs/site/assemble.sh` builds the same folder that the workflow deploys. From the repository root:

```sh
docs/site/assemble.sh /tmp/acp-site
python3 -m http.server 8765 --bind 127.0.0.1 --directory /tmp/acp-site
```

Open `http://127.0.0.1:8765/` for the landing page and `http://127.0.0.1:8765/docs/` for the guide.
Do not open the files from disk and do not serve the repository root: the guide uses the landing
page's shared files (`../assets/site.css`, `../assets/site.js`), and the public artifact must not
include local ACP data, screenshots outside `docs/site/assets/img` or unrelated docs.

After you edit the guide's chapters (the Markdown in this folder), run
`node docs/knowledge-transfer/prepare-site.mjs` to refresh the allowlisted Markdown downloads and
diagram sources, and update the matching text in `site/index.html`.

## Editing

- **Landing page:** `docs/site/index.html`, `docs/site/assets/landing.css`. Use only facts that
  the README, START.md, the CHANGELOG, `docs/roadmap.md` and the ADRs state. The roadmap table
  and the "Next" list are the landing page's copy of `docs/roadmap.md`: change both together.
- **Header, footer, colours, type:** `docs/site/assets/site.css` and `site.js`, shared by both
  parts. The header HTML is repeated in `docs/site/index.html` and
  `docs/knowledge-transfer/site/index.html` (links there start with `../`). Change both.
- **Screenshots:** copies of files in `docs/images/` (light and dark). Say on the page when they
  are older than the release.
- **Fonts:** none. The pages use the same system font stack as the app (`packages/web/src/index.css`),
  so there is no font file and no font request.
- **Colours:** the app's own palette from `packages/web/src/index.css`, light and dark. The tokens are
  at the top of `docs/site/assets/site.css`; change them there.
- **Brand:** the blue logo and favicon in `docs/site/assets/` (`acp-logo-on-dark.svg`, `favicon.svg`) are
  written by `prepare-site.mjs` from `docs/brand/` with the app's blue centre (#1F6FEB). The header is
  dark in both themes, so one logo serves both. Name stays Agent Control Plane.

## GitHub Pages

The workflow [`.github/workflows/pages.yml`](../../.github/workflows/pages.yml) ("Publish the
site") runs `docs/site/assemble.sh`, uploads the folder as the Pages artifact and deploys it. It
uses only the free `ubuntu-latest` runner and official actions (the cost rule in `ci.yml`).

- It runs on **Run workflow** (`workflow_dispatch`), and on a push to `main` that changes
  `docs/site/**` or `docs/knowledge-transfer/site/**`.
- In the repository settings, set **Pages → Build and deployment → Source** to **GitHub Actions**.
  Restrict the `github-pages` environment to the `main` branch.
- A manual run checks out the branch you select in the Actions tab. Select `main`, or the
  deployment will publish another branch.
- Action versions follow current GitHub examples; apply the repository's action-pinning policy if
  it has one.

[Custom Pages workflows](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages),
[manual workflow runs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow?tool=webui).

## Publication review

Before you publish, assemble the site and check:

- the landing page and every guide chapter at 1440 px and 390 px, in the light and the dark theme;
- no horizontal scroll at 390 px;
- every internal link and asset resolves, and the old `/#<chapter>` links reach `/docs/#<chapter>`;
- the **Docs** menu opens and closes by keyboard (Enter or Space, arrow keys, Escape);
- no request leaves the site's own origin;
- the baseline and status labels, the diagrams and the print layout of the guide.

The evidence section of the guide separates historical figures from synthetic examples. Do not
publish numerical examples as measured savings, and do not imply that future providers are
supported. Do not put a claim on the landing page that the repository does not support: no
numbers, customers or testimonials.
