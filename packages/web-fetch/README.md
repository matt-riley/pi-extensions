# pi-web-fetch: read and search the web

Read web pages and search results without filling the conversation with navigation,
ads and raw HTML. GitHub links use the authenticated `gh` CLI when available.

For example, ask pi:

> Read the release notes for this dependency and find the breaking changes since our version.

Fetching and search need no API key. `web_answer`, which selects passages for a
specific question, needs TypeSafe credentials. This is an HTTP reader, not a
browser: pages that need JavaScript require a browser tool.

## Tools

```
web_fetch(url, format?, maxChars?, offset?, timeoutMs?, headers?, includeImages?, followAlternates?)
batch_web_fetch(requests, concurrency?, totalMaxChars?)
web_search(query, max_results?)
web_answer(url, question, max_spans?)
```

`web_fetch` returns a metadata header (`title`, `url`, `published`, `author`,
`site`, `lang`, `via`) followed by the extracted content in the requested
format. A long page is cut at `maxChars` (60,000 by default; 200,000 for
`format=raw`). The cut is only in the tool output: the rest of the page is
still there, and the result says so, with the `offset` to pass on the next
call for the following window. `batch_web_fetch` fans out with bounded
concurrency and reports each item's result (or failure) independently; each
request can take the same `offset`. `web_search` returns ranked DuckDuckGo
results (title, URL, snippet) without an API key. `web_answer` and
`batch_web_fetch` use deferred exposure and load through tool search when needed.

## `web_answer`: the passage, not the page

```
web_answer(url, question, max_spans?)
```

Fetching a long page to answer one narrow question pays for the whole page.
`web_answer` fetches it, splits it into passages, and asks TypeSafe's System One
whether each passage answers the question: one request, every passage asked at
once, plus a Noul for whether the page answers at all.

It returns the passages themselves, quoted verbatim, so the answer can be
checked against its own text:

```
source: https://example.com/docs
[passage 2 · 0.84]
The uploader retries three times, with exponential backoff starting at 200 ms.
```

Three outcomes, and the tool says which one it is rather than guessing:

- **answered**: the page answers the question; the strongest passages are returned.
- **closest**: nothing cleared the threshold, but the nearest passages are
  returned with a warning, because reading them beats re-fetching blind.
- **not_found**: the page does not appear to answer; try another source
  rather than reading this one.

Requirements and limits:

- **`TYPESAFE_API_KEY`** (`LORE_TYPESAFE_API_KEY`, or the lore config file, the
  same chain `pi-typesafe` uses). Without it the tool refuses with a message
  pointing at `web_fetch` rather than fetching and failing later.
- The page is cut at 45,000 characters before splitting and at 12 passages
  after, so the state stays inside Jev's limit; the reply says when it truncated.
- It adds a model judgment to the fetch and sends the sampled page text and
  question to TypeSafe. Use `web_fetch` when you want the page itself.

## Output formats

| Format | What you get |
| --- | --- |
| `markdown` | Default. Clean readable content: headings, paragraphs, links, lists, code fences, tables, blockquotes. |
| `html` | The same content as cleaned, pretty-printed HTML. |
| `text` | Plain text with markdown syntax stripped. |
| `json` | Structured: metadata fields + markdown content. |
| `raw` | The unmodified response body (html/text), capped at 200k chars by default. |

## Fetching and extraction

- **Browser-like headers**: realistic Chrome user agent, `accept`,
  `accept-language`, and `sec-fetch-*` navigation headers. Better success on
  bot-defended pages that check headers. This is *not* TLS fingerprint
  impersonation (that needs native deps this extension deliberately avoids).
- **Chrome-free extraction**: scripts, styles, navs, footers, sidebars,
  forms, ads, and comment widgets are stripped by tag and class/id heuristics;
  the main content is picked by semantic element (`article`, then `main`, then the
  highest-text block) and converted to markdown.
- **Metadata**: title, description, author, site name, published date,
  language, canonical URL from `<head>`.
- **Redirects, both kinds**: HTTP redirects (manual loop, capped) and
  client-side `<meta http-equiv="refresh">`, with a combined hop budget.
- **Alternate-content fallback**: when a page extracts thin (< 250 chars),
  `web_fetch` follows qualified `<link rel="alternate">` entries matching the
  requested format (`text/markdown`, `text/plain`, `application/json`) and
  refetches.
- **Charset-aware**: respects `content-type` charset, `<meta charset>`, and
  `http-equiv` charset declarations; decodes with `TextDecoder`.
- **Size-capped reads**: bodies are streamed with a hard cap (4 MB for
  text/html, 64 KB probe for binaries), so a 2 GB attachment can't eat
  memory.
- **Binary handling**: non-text payloads are reported by content-type and
  size instead of being slurped into context. Fetch a text/JSON
  representation instead (e.g. GitHub raw, an API endpoint).

## `web_search`: keyless web search

`web_search(query, max_results?)` returns ranked results as markdown: title,
URL, and snippet. No API key; works with any provider/model.

**Engine selection**: DuckDuckGo by default; set `searxngUrl` in settings to
point `web_search` at a self-hosted SearXNG instance (JSON API, aggregates
many engines, no scraping):

```json
{ "webFetch": { "searxngUrl": "https://searxng.example.com" } }
```

A bare base URL gets the `/search` path appended. `format=json` must be
enabled on the instance (default for self-hosted; most public instances
disable it). Invalid or missing instances fall back to an explicit error,
never a silent empty result.

Notes:

- DuckDuckGo result links arrive wrapped in `//duckduckgo.com/l/?uddg=…`
  redirects; the real destination is decoded before being returned, and ad
  blocks (`result--ad` wrappers / `duckduckgo.com/y.js` trackers) are
  filtered out.
- If DuckDuckGo serves its bot-challenge page (HTTP 202 or anomaly markers)
  instead of results, the tool reports that explicitly; a redirect to the
  DDG homepage (no `q=` param) is reported as rate-limiting rather than a
  bogus "no results".
- The HTML endpoint is scrape-friendly but rate-limited: keep queries modest
  and prefer `web_fetch` when you already have the URL. The parser is
  unit-tested against captured real markup (`test/search.test.mjs`).

## GitHub URLs use `gh`

For `github.com` / `gist.github.com` URLs, `web_fetch` prefers the `gh` CLI
when it is installed **and** authenticated (`gh auth status`), because it
gives authenticated, structured data instead of scraped HTML:

| URL shape | What you get |
| --- | --- |
| `github.com/owner/repo` | repo metadata + README |
| `…/blob/ref/path` or `…/raw/…` | raw file content (markdown passthrough or fenced code) |
| `…/tree/ref/path` | directory listing |
| `…/issues/N`, `…/pull/N` | issue/PR with comments |
| `…/discussions/N` | discussion |
| `…/releases`, `…/releases/tag/x` | releases |
| `…/commit/sha`, `…/commits` | commit / commit list |
| `gist.github.com/…` | gist files |
| `github.com/owner` | profile |

`gh` availability is probed once per session (cached). Set
`"webFetch": { "useGh": false }` in settings to disable. When `gh` is missing
or unauthenticated, GitHub URLs fall back to plain HTTP automatically. Unhandled
GitHub paths (`/actions`, `/settings`, …) also fall back to HTTP.

## Settings

Optional keys in `~/.pi/agent/settings.json` or, when the folder is trusted,
`<project>/.pi/settings.json` (project overrides user settings). Pi 1.8.0
already merges those files, and only includes the project file for a trusted
folder. web-fetch prefers that merged result via `getSettings()`, and
otherwise uses `ctx.isProjectTrusted()` to decide whether to read the project
file itself. If trust cannot be determined (older Pi, or no context), the
project file is ignored and only user settings apply. Flat `webFetchDefault*`
keys and a nested `webFetch: { ... }` object are both accepted:

```json
{
  "webFetch": {
    "defaultFormat": "markdown",
    "defaultMaxChars": 60000,
    "defaultTimeoutMs": 15000,
    "batchConcurrency": 4,
    "userAgent": "",
    "extraHeaders": {},
    "followAlternates": true,
    "includeImages": false,
    "useGh": true,
    "searxngUrl": ""
  }
}
```

| Key | Default | Description |
| --- | ---: | --- |
| `defaultFormat` | `markdown` | Default output format |
| `defaultMaxChars` | `60000` | Default content cap (raw defaults to 200000) |
| `defaultTimeoutMs` | `15000` | Request timeout |
| `batchConcurrency` | `4` | Bounded concurrency for `batch_web_fetch` |
| `userAgent` | Chrome UA | Override the browser user agent |
| `extraHeaders` | `{}` | Extra headers sent on every request |
| `followAlternates` | `true` | Alternate-content fallback |
| `includeImages` | `false` | Keep markdown image references |
| `useGh` | `true` | Prefer `gh` for GitHub URLs |
| `searxngUrl` | `""` | Self-hosted SearXNG instance (JSON API); `web_search` uses it instead of DuckDuckGo |

## Limitations

- **No JavaScript execution.** JS-rendered pages need a browser automation
  tool; `web_fetch` only sees the static HTML.
- **No TLS fingerprint impersonation.** Only header-level browser simulation
  (see above).
- **No file downloads.** Binary payloads are reported, not saved (the fetch
  tool stays read-only).
- **Heuristic extraction** is tuned for articles/blog/docs; unusual layouts
  may extract imperfectly. Use `format=raw` to see the source.

## Development

```sh
npm test                          # node --test on packages/**/*.test.mjs
npm run check                     # conventions, types, lint, format, unused code, tests
```

The parsing/extraction/formatting logic lives in plain `.mjs` modules with
`node --test` coverage; `index.ts` is only the pi tool wiring.
