# Table rendering — implementation notes

Session: ses_e678a2a41ffe1bROVLr2JDBRur
Commit: 835d4bd (opencode-telegram-group-topics-bot)

## What was decided (from probes with Gunther, 2026-11-01)

Facts established by live probes in the group:

1. Bot API rejects `<table>`: `can't parse entities: Unsupported start tag "table"`.
2. A `<pre>` block **does not scroll horizontally** in the Telegram clients.
   It re-wraps long lines, which destroys any grid wider than the screen.
   (Probe 3.) So "keep pre and scroll" is not an option.
3. `<pre>` inside `<blockquote expandable>` is not rendered at all (probe 5).
4. An image (probe 6, sent as a photo) is readable and zoomable. As a
   document (probe 7) it adds nothing — use sendPhoto.
5. Minimum-surface-area width selection works: for the 7-column inventory
   table the area curve has its minimum at 760 CSS px (336px→160k,
   416px→147k, 736px→126k, 816px→140k, 1316px→226k px²).

Decision: **A if it fits, otherwise image C**. Record cards (B) are not a
table and are not used; the accessibility argument for them does not apply.

## Implemented

- `src/telegram/render/table-layout.ts` — width-constrained monospace layout.
  Word-wraps inside columns, right-aligns numeric columns (header row
  excluded from detection), CJK/emoji = 2 cells, and minimises `width*height`
  inside the character cap. Each column floor is its longest single token
  (capped at 24 chars for URLs/hashes), so words are **never** broken
  mid-token to squeeze a table under the cap: if the no-break layout exceeds
  the cap the table is reported as not fitting and goes to the image path.
  Rationale: `Acetylsali / cylic` is worse than an image.
- `src/telegram/render/table-image.ts` — headless Chrome. One measurement run
  (`--dump-dom` + in-page JS over all candidate widths), then one screenshot
  at the minimum-area width. PNG size read from the IHDR header, results
  cached 6h, renders serialised (one Chrome at a time), ~470ms per table.
- `src/telegram/render/pipeline.ts` — `renderTelegramMessage()` returns
  `{parts, images}`; an oversized table becomes a
  `📊 Table N — rendered as an image below` line plus an image request.
- `src/bot/utils/send-table-images.ts` — uploads the PNGs after the text part,
  honours rate limits and threads, falls back to the wrapped monospace table
  when the render or upload fails.
- Streaming preview (`markdown-to-telegram-html.ts`) now emits `<pre>` for
  fitting tables and the placeholder otherwise, instead of the old
  bold-header `a │ b │ c` text that wrapped into mush.

Config (documented in README "Tables in Telegram"):
`TABLE_FIT_WIDTH` (88), `TABLE_IMAGE_ENABLED` (true), `TABLE_IMAGE_CHROME`,
`TABLE_IMAGE_MIN_WIDTH`/`TABLE_IMAGE_MAX_WIDTH` (320/1100),
`TABLE_IMAGE_MAX_HEIGHT` (7000), `TABLE_IMAGE_TIMEOUT_MS` (20000).

## Final policy (confirmed by Gunther, 2026-11-01)

**A: up to 88 columns inline, above 88 an image.** Confirmed after seeing both
paths live. The accepted cost of A is that a table between roughly 44 and 88
columns wraps inside the `<pre>` in portrait and only lines up after rotating
the phone; the alternative (image for anything above portrait width) was
rejected because images cannot be copy-pasted and are not inline, so they need
the reference line to stay attached to the text.

Known and accepted: an image table is a separate message. The placeholder line
(`📊 Table N — rendered as an image below`) is the link between them.

## Open items

- **Fit width 88** (measured 2026-11-01 with a 82..93 character ruler in the
  group): exactly 88 monospace characters fit on the phone in landscape, 89
  wraps. Portrait fits roughly half, so tables up to 88 stay inline and the
  user rotates the phone; beyond that the image wins. The ruler is the
  authoritative measurement -- do not re-estimate by eye.
- The web/desktop client is much wider than 80 and is not compensated for;
  the cap is a single global number because the bot cannot know the client.
- Reference numbers for the 8-column inventory sample (4 rows): 82 columns is
  the narrowest no-word-break layout, 97 the natural one, so the sample now
  stays inline at the 88 cap.
- Taller than `TABLE_IMAGE_MAX_HEIGHT` falls back to text — splitting a very
  tall table into several images is not implemented yet.
- `tests/bot/commands/new.test.ts` has 3 failures that predate this work
  (verified on a stashed tree).
- Lint reports 3 pre-existing unused-symbol warnings (index.ts
  `getAssistantParseMode`, keyboard.ts `formatModelForButton`,
  keyboard/manager.ts `getThreadIdFromScopeKey`) from the previous session's
  uncommitted work.

## Prototype left behind

`scratch/table-image/make-table-image.py` (opencode-dev root) is the
ImageMagick-based prototype used to explore the width/area curve. The bot
implementation does not depend on it.
