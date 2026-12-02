# Contact fields, duplicates, merge, CSV in and out (design, 2026-12-03)

Backlog group D, items CRM 6 and CRM 7 (`reports/CRM layer for Malaysian SMEs.md`,
build order rows 6 and 7). CRM 10 (AI fills fields, caller memory) is skipped by
the owner's decision: it is a new use of call transcripts with a model.

Status: approved through the owner's answers in section 9 (2026-12-02).

## 1. What exists today

- `app.contact`: name, `phone_e164` (not unique per workspace), preferred
  language, do-not-contact, `deletion_pending`, revision. Notes and consent
  records hang off it. Every member may create and edit a contact.
- A real call and a WhatsApp message find their contact with
  `phone_e164 = <number> order by created_at, id limit 1` (inside
  `app_private.agent_call` and `app_private.whatsapp_work`), so two contacts
  sharing a number means calls go to the oldest one, silently.
- Tables that point at a contact (`contact_id`): booking, call, consent_record,
  contact_note, conversation, follow_up, knowledge_gap_ask, privacy_job,
  test_session, whatsapp_usage_window. The only unique index that includes
  `contact_id` is the WhatsApp usage window (channel, contact, start).
- PDPA export reads `select * from app.contact` plus related rows; PDPA delete
  removes the contact row and relies on `on delete cascade`.

## 2. Goals

1. Each contact can carry email, tags, a lead status, a source and up to 10
   fields the owner defines.
2. JomCall points out likely duplicates; an owner or admin merges two into one
   and can undo the merge.
3. When two contacts share a phone number, the screen says so and says which
   one calls attach to.
4. An owner or admin imports a CSV file (upsert on E.164 phone) after a preview
   that shows what will change, and exports all contacts as CSV.
5. PDPA stays whole: merged and imported contacts keep consent and
   do-not-contact history; export and delete cover every new field, merge
   records and absorbed contacts. A test proves it.

Not goals: AI filling fields, caller memory, contact segments or broadcasts,
syncing with any outside CRM, `.xlsx` files.

## 3. Fields (recommended; owner question 2)

| Field | Shape | Notes |
|---|---|---|
| Email | text, at most 254, simple shape check | optional |
| Tags | up to 20, each 1 to 32 characters, lower-cased | free text, picked from existing tags |
| Lead status | `new`, `follow_up`, `booked`, `customer`, `not_interested`, or empty | short SME list, not a sales pipeline |
| Source | `phone`, `whatsapp`, `walk_in`, `referral`, `social`, `website`, `import`, `other`, or empty | set by staff or import; contacts made by a call or chat stay empty (the creating functions are not changed, see 8); empty means unknown |
| Custom fields | at most 10 active per workspace; types `text`, `number`, `date`, `choice` (up to 20 options), `yes_no` | defined by owners and admins; values stored in `app.contact.custom` (jsonb keyed by field id) |

A custom field can be archived (hidden, values kept, still exported) and
restored; archiving frees a slot. Deleting a definition is not offered, so a
PDPA export can always label every stored value.

## 4. Duplicates and the shared-number warning

Suggestions are computed on read for one contact (`GET /contacts/:id/duplicates`):
same phone, or same email ignoring case, or the same name ignoring case and
spaces (weakest, shown last). A pair the owner marks "Not the same person" is
stored (`app.contact_distinct`) and no longer suggested.

Shared-number warning: when another active contact has the same phone, the
contact panel says "Another contact uses this number. Calls and WhatsApp
messages from it attach to <oldest>." It stays even after "Not the same
person", because that is exactly the shared family or office phone case.

## 5. Merge and unmerge

One `security definer` function per direction, owners and admins only, with a
short `lock_timeout`.

Merge (survivor S, absorbed A):
- Refused when either is `deletion_pending`, has a pending privacy job, has a
  live call (`app.call.state='active'`), or is already merged; also when S and
  A are the same or in different workspaces; and on a stale revision.
- Rows of booking, call, consent_record, contact_note, conversation,
  follow_up, knowledge_gap_ask and test_session move from A to S. WhatsApp
  usage windows move unless the same window start already exists for S (then
  they stay on A, which is harmless). Privacy jobs never move. The ids moved
  are kept on the merge record so unmerge can move exactly those back.
- Fields: S keeps its own values; any empty S field takes A's value. Tags are
  unioned. Custom values fill only empty ones. Do-not-contact: if either is on,
  S is on (stricter wins), with a note on S.
- Phone: A's phone is cleared so call and chat lookups can never land on a
  hidden contact; if S has no phone it takes A's. If both have different
  phones, S keeps its own (owner question 1).
- A is kept, hidden (`merged_into = S`), so unmerge can restore it. A note on S
  records the merge (name only, never the number).
- Every member stops seeing A: the contact read policy hides merged rows.

Unmerge (one merge record):
- Allowed while the merge is the latest one not undone into S and S itself is
  not merged into another contact.
- Moves back exactly the rows recorded (those still on S); rows made after the
  merge stay on S. Restores A's phone and clears `merged_into`. Field values S
  took from A are put back to empty only if S still holds that value.
  Do-not-contact stays on after unmerge, even when the merge turned it on, and
  a note on S says so; staff turn it off by hand with a reason. A also keeps
  its own do-not-contact. (Build note 2026-12-02: the earlier draft turned it
  off again when no one had changed it since; keeping it on is the safer
  reading of "keep do-not-contact history".)

## 6. CSV import and export

Import (owners and admins):
1. The browser reads the file (at most 2 MB, 2000 rows, UTF-8, comma or
   semicolon) and maps columns: known headers in English and BM are matched
   automatically, others can be pointed at a field or ignored.
2. `POST /contacts/import/preview` with the parsed rows returns, per row:
   create, update (with the fields that change), skip (no change) or error
   (with a reason), plus a hash of the rows.
3. `POST /contacts/import` with the same rows and the hash writes them in one
   transaction. Nothing of the file is stored.
- Phone is normalised with the existing `toE164` (Malaysian national form
  becomes +60). A row without a valid phone creates a contact without phone
  only if it has a name; it never matches an existing one.
- Match: the oldest active contact with that phone.
- Update rule: fill empty fields only (owner question 3); tags are added.
- Do-not-contact column: `yes` turns it on, anything else leaves it. Import
  never turns it off and never imports consent.
- New contacts get source `import` unless the row says otherwise.
- Import sends nothing to anyone.

Export (owners and admins): one CSV of all active contacts with every field,
custom field labels as headers, do-not-contact and the latest consent per
channel and purpose, and the created time in Asia/Kuala_Lumpur
(`YYYY-MM-DD HH:MM`). Values starting with `=`, `+`, `-`, `@`, tab or carriage
return get a leading apostrophe, except the E.164 phone column; import strips
that apostrophe so an export can be imported back unchanged. Audited.

## 7. PDPA

- Export: the contact row (new columns included), custom field labels, merge
  records where the contact is survivor, and every absorbed contact with its
  own fields.
- Delete: absorbed contacts, merge records and distinct-pair marks go with the
  survivor (`on delete cascade`). A privacy request on an absorbed contact is
  refused. Audit metadata never carries personal data. A test checks that,
  after deletion, the absorbed contact's email and phone are nowhere in the
  database tables this design adds or touches.
- A guard test lists every `contact_id` column in the database and fails when
  one is not handled by merge, unmerge, export and delete.

## 8. Not changed

Call and WhatsApp lookups, agent prompts and tools (no gate re-run), billing.
Calls and chats keep creating contacts as today, with no source set.

## 9. Owner answers (2026-12-02)

1. Different phones on merge: keep one. The survivor keeps its number, the
   absorbed number is kept on the merge record and restored on unmerge;
   future calls from it make a new contact. No change to call lookups.
2. Lead status: the SME list in section 3 (New, Follow up, Booked, Customer,
   Not interested; BM Baharu, Perlu susulan, Sudah tempah, Pelanggan, Tidak
   berminat).
3. Import fills empty fields only; tags are added; do-not-contact only on.
4. Owners and admins import, export, merge, unmerge and define custom fields.
   Every member edits a contact's fields, tags and lead status and may mark a
   pair "Not the same person".
