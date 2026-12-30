---
name: ui-review
description: Review a website or web app for the habits that make screens look AI-generated, and remove them deletion first. Use when building, restyling or reviewing a web page or app screen, or when the user says a UI looks generic, templated, cluttered, inconsistent or AI-made. About visual screens and pages, not code structure.
---

# UI review

Find what makes a web screen look generated, delete it before adjusting anything else, and keep the result true to the site's own design. Ideas from Una Kravets's unslop-ui; wording and rules ours.

## The site's design wins

Read the site's design tokens, theme and design decisions first. A deliberate house style is not a tell, even when a generic checklist would flag it: a cream-paper background, serif headings, tracked uppercase labels or accent stripes can be the chosen look. Keep any colour, font, layout or wording the user chose, and mention the conflict instead of overriding it. Never remove information, a control or a feature just to look cleaner; propose that instead.

## Order

1. Look at the rendered screens before the code, at real widths, in light and dark, including empty, loading, error and very long-name states. Compare the main screens side by side.
2. Delete, in this order:
   - **Decoration without meaning:** card stripes, gradients and glows, emoji or sparkle icons, fake live dots, boxes inside boxes, grid backgrounds, numbers on unordered items.
   - **Hierarchy:** competing filled buttons, a badge on every row, too many font sizes, unasked-for stats or filters, mixed controls for one kind of job, actions far from what they change.
   - **Screen text that carries no meaning:** helper lines repeating a label, slogan headings, a pill above a heading, Submit or OK buttons, invented stats, greetings. Leave prose style in docs and READMEs to deslop.
3. Take a second pass that only deletes: would anyone miss each remaining element?
4. Then fix consistency across screens and states, and behaviour.
5. Where a browser is available, measure alignment from the rendered page: edges and gaps from `getBoundingClientRect()`, corner radii from `getComputedStyle()`. Values that should match and differ by a few pixels are findings.
6. Check again in the same widths and states, keeping every control's accessible name.

## Across screens and states

- The same content width, margins, title size and placement, row height and button shape on every page and tab.
- Gaps from one short scale: small inside a pair, medium between items, large between groups.
- One loading placeholder shaped like the content; show an empty state only after loading ends.
- One format for each kind of value: dates, money, units.
- Filters, search and tabs survive a reload and can be shared through the address, unless there is no address.

## Behaviour

- The whole row or card opens the item, with a quiet hover fill where devices hover.
- A dialog never opens another dialog; do the step inside the first one.
- Reserve space for content sure to arrive; take none for what may never come.
- No success toast for something the person just saw happen, unless the result is out of sight, undoable or failed.
- No fade-in on scroll unless the motion answers something the person did.

## Report

By screen: what was fixed; what was left alone and why (the site's own design, the user's choice, or it carries meaning); what was not checked, including alignment without a browser.
