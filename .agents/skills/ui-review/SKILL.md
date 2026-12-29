---
name: ui-review
description: Review a website or web app for the habits that make screens look AI-generated, and remove them deletion first. Use when building, restyling or reviewing a web page or app screen, or when the user says a UI looks generic, templated, cluttered, inconsistent or AI-made. About visual screens and pages, not code structure.
---

# UI review

Find what makes a web screen look generated, delete it before adjusting anything else, and keep the result true to the site's own design. The ideas come from Una Kravets's unslop-ui; the wording and rules here are ours.

## The site's design wins

Read the site's design tokens, theme and design decisions (an ADR, its stylesheet, any design notes) before judging anything. A deliberate house style is not a tell, even when a generic checklist would flag it: a cream-paper background, serif headings, tracked uppercase labels or accent stripes can be the chosen look, as on mattriley.tools and pi-extensions-site. Keep any colour, font, layout or wording the user chose, and mention the conflict instead of overriding it. Never remove information, a control or a feature just to look cleaner; propose that instead.

## Order

1. Look at the rendered screens before the code, at the widths people use, in light and dark. Include the states nobody screenshots: empty, loading, error, filtered to nothing, one item, very long names. Then put the main screens side by side.
2. Where a browser is available, measure alignment from the rendered page instead of eyeballing. Read `getBoundingClientRect()` for the elements in each column and compare left edges, right edges, gaps between neighbours and corner radii; values that should match and differ by a few pixels are findings. Without a browser, say alignment was not measured.
3. Review in this order, so nothing is aligned that is about to go:
   - **Decoration without meaning:** coloured stripes on cards, gradients and glows, emoji or sparkle icons, pulsing dots on things that are not live, boxes inside boxes, grid backgrounds, numbered labels on things with no order, arrows after button text.
   - **Hierarchy:** several filled buttons competing in one view, a status badge on every row, a new font size for every element, stats or filters nobody asked for, mixed controls for the same kind of job, quick actions far from what they change, no single anchor on the page.
   - **Screen text that carries no meaning:** helper lines that repeat a label, slogan headings, a pill or tracked capitals above a heading, buttons called Submit or OK, invented stats, greetings such as "Welcome back", "Oops! Something went wrong". Leave prose style in docs and READMEs to deslop.
   - **Consistency across screens and states:** see below.
   - **Behaviour:** see below.
4. Take a second pass that only deletes. With the first fixes in, ask of each remaining element whether anyone would miss it.
5. Check again in the same widths and states. Removing visible text must not remove a control's accessible name.

## Across screens and states

- The same content width, side margins, title size and placement, row height and button shape on every page and tab.
- Gaps from one short scale, with the same gap for the same relationship: small inside a pair, medium between items, large between groups.
- One loading placeholder shaped like the real content, used everywhere. Show an empty state only after loading ends.
- One format for each kind of value: dates, money, units.
- Filters, search and tabs survive a reload, work with Back and can be shared through the address, unless there is no address.

## Behaviour

- The whole row or card opens the item, and it shows a quiet hover fill on devices that hover. Other controls inside the row still work on their own.
- A dialog never opens another dialog; do the step inside the first one.
- Reserve space for content that is sure to arrive, so nothing jumps; take no space for what may never come.
- No success toast for something the person just saw happen. Keep it when the result is out of sight, undoable or failed.
- No fade-in on scroll unless the motion answers something the person did.

## Report

By screen: what was fixed and what it is now; what was left alone and why (the site's own design, the user's choice, or it carries meaning); what was not checked, such as real devices, states you could not reach, or alignment without a browser.
