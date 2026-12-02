# "What it knows": one list, with paste, photo and PDF adding (design, 2026-12-03)

Backlog group A, item 1. Round two of the agent page (`2026-11-16-agent-page-design.md` §3 and D7).

## 1. Why

`#knowledge` today stacks four editors: old knowledge items, facts, rules and the price list, each with its own form. An owner looking for "what does it say about parking?" has to scroll all four. Adding a price list from a photo only works inside guided setup.

Goal: one searchable list of everything the agent knows, and one "Add" menu that includes "From a photo, PDF or pasted text".

## 2. The list

- One list, newest first, each row a card with a type tag (Fact, Price, Rule, Note), its title or item, and a short value (`RM 25.00` for prices, sen formatted). Filter chips: All, Facts, Prices, Rules, Notes. A search box filters by text, on the client for up to 2,000 rows; beyond that it asks the server (`knowledgeSearch`, a trigram match over facts, rules and confirmed price rows of this agent; no model call).
- Tapping a row opens its existing form inline (the current fact, rule and price forms are reused, not rewritten). Pack default rules show with their "Switch off" switch.
- "Notes" are the old `knowledge_item` rows, shown read-write so nothing is lost; merging them into facts stays out of scope (§3 of the round-one design).
- Each row says "Not live yet" until the next Publish (from the `agentChanges` list).
- Mobile first at 390 px: chips scroll sideways, the list is one column.

## 3. Adding from a document (the fork)

The setup reader (`JOMCALL_SETUP_READER=anthropic`, agent process, `claude-haiku-5-5`) already reads photos, PDFs, CSV and pasted text into staged rows in a setup session, with its limits (5 files of 10 MB per session, 10 per workspace a day, the daily read ceiling, the stored-bytes ceiling, bytes deleted after 7 days). No new outside service is needed either way.

- **A. Reuse a setup session (recommended).** "Add from a document" opens (or reuses) an open setup session for the agent, in a mode with no interview questions, runs the existing upload and read path, and shows the read rows in a review list on the agent page (confirm, correct, remove: the setup review components). "Add to your agent" runs the existing apply, which merges rows as the agent's own facts and prices and closes the session; it never publishes. Small change: a session flag `kind` (`setup` or `import`) so the setup screen and the agent page do not take over each other's session, and the one-open-session rule becomes one per kind. One migration.
- **B. Read straight into the agent.** The reader writes draft rows into `catalogue_row` and `knowledge_fact` with a `draft` status, confirmed in the list. No session, but the reader's output, its retention, its limits and the PDPA notes all have to be rebuilt around the agent tables. Larger and riskier.

With the reader switched off (the default), "From a document" is hidden and the rest works.

## 4. Questions for the owner

1. **A or B** for adding from a document? (Recommended: A.)
2. Should the old "knowledge items" (Notes) still be addable, or only kept and edited? (Recommended: kept and editable, not addable; new text goes in as facts.)

## 5. Risks and checks

- Reading costs money per file (paid model call); limits are unchanged. Browser checks run with the reader off or faked; real reading is not verified by this change.
- A session left open blocks nothing on the setup screen under A (separate kinds).
- Checks: API tests for the import session kind, apply from the agent page, search; browser check at 390 px in English, BM and dark with fake rows.
