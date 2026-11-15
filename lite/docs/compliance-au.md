# RoofOps Lite: messaging rules for an Australian client

Lite is set up for a business messaging people in Australia. It applies the **Spam Act 2003** rules that matter for
SMS from a small business:
- consent;
- sender identification;
- a working unsubscribe that is honoured within 5 working days.

This note says what Lite does about each, and what stays with the business. It is practical guidance from the ACMA's
published material, not legal advice. A client with unusual messaging, such as bulk campaigns or buying lists, should
get their own advice.

Sources (ACMA, read 2026-10-20):
- "Avoid sending spam": consent, express and inferred; unsubscribe within 5 working days.
- "SMS Sender ID Register": branded sender IDs must be registered from 1 July 2026.

## The three kinds of Lite message

| Lite message | What it is | Consent Lite requires |
|---|---|---|
| Lead acknowledgement ("thanks, we'll call you") | A reply to the person's own enquiry, about that enquiry | They ticked SMS consent on the form (Consent SMS) |
| Google review request | Commercial: it promotes the business | **Express** permission: Review Opt-In or Marketing Opt-In, with a recorded source and date |
| Reactivation ("is your re-roof still on your list?") | Marketing | **Express** permission: Marketing Opt-In, with a recorded source and date |

### Why express consent for review requests

The ACMA says inferred consent is less reliable than express consent. It also says inferred consent does not cover
messaging someone just because they bought something from you. Lite therefore asks for a separate tick: "After the
job, send me a link to leave a review."

A business that is confident it has inferred consent can set `consent.reviewRequests` to `"service"`. That is the
client's decision and should be written down.

### What "recorded" means

Lite stores consent with each contact:
- **Consent Source:** for example "Website form (https://acme.example/contact)".
- **Consent Recorded At:** the date and time.
- **Consent Wording:** the exact words they agreed to, from `consent.wording`.

The form writes all three. When staff record consent themselves (for example in a phone call), they fill in the same
three fields.

**The wording must name the purpose.** Review requests need the review wording or the tag **[reviews]**; marketing
needs the marketing wording or **[marketing]**. The form tags what each ticked box covers. Staff add the tag when
they record consent by hand, for example "Agreed by phone to occasional offers [marketing]".

Consent recorded for one purpose never covers another. Service consent alone, for example, never makes a ticked
marketing box usable.

A ticked box with no source and date is **not** treated as consent for review requests or marketing. This is
deliberate, so imported or old contacts are never messaged on an assumption. Do not fill these fields in for old
contacts without real evidence.

**When a person comes back and ticks a new box:**
- **Earlier evidence with a source and a date** is kept, its date written beside its source, and the new evidence is
  added.
- **Earlier evidence without both** (for example "Legacy CSV import" with no date) is not kept as evidence. The new
  form's date must not make it look recorded, so it moves to the contact's Notes, word for word, and no longer
  counts.

## Identify the sender

Every Lite template must contain `{businessName}`; the build refuses one that does not.

Use a real Twilio number (+61 4xx…) as the sender. Lite refuses an alphanumeric sender ID (a name instead of a
number), for two reasons:
- **STOP replies:** people cannot reply STOP to an alphanumeric sender, so the unsubscribe would not work by SMS.
- **The register:** since 1 July 2026, branded sender IDs must be on the ACMA's SMS Sender ID Register.

**Twilio trial accounts are for testing only.** A trial sends Twilio's own template text from a trial number. That text
does not name the business or offer STOP, so trial messages go only to the owner's own verified phone. A customer
needs an upgraded account with the business's own number.

## Unsubscribe

- Every review and marketing template must say "Reply STOP"; the build refuses one that does not.
- **A reply that asks for no more messages** does three things **at once**: ticks Opted Out, sets Opted Out At, and
  clears Marketing Opt-In. This is well within 5 working days. The Spam Act honours any message to that effect, so Lite
  reads each sentence of the reply. It is an opt-out when a sentence is:
  - one of the opt-out words, with only polite words around it ("STOP", "Cancel.", "Please stop", "Stop it thanks").
    The words are STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, OPT OUT, OPTOUT and REMOVE (configurable);
  - UNSUBSCRIBE, OPT OUT or STOPALL, anywhere;
  - STOP followed by a word for messages ("Please stop texting me", "can you stop sending these");
  - a plain request ("don't text me", "no more messages", "remove me", "take me off", "leave me alone").

  A word that only starts a sentence about the job is not an opt-out: "End of the month suits", "Cancel Tuesday, can
  you do Wed?", "Can you stop by?". Those are logged as replies and reopen the enquiry, so staff read them. If a reply
  reads as an opt-out to you but Lite did not treat it as one, tick Opted Out on the contact.
- **Who STOP opts out.** It applies to every contact with that number, including duplicate records of the same person.
  It also applies to every contact Lite has messaged at that number before, so a number changed in the CRM since
  cannot make a STOP go unheard. It may opt out more than one record; it never opts out too few.
- **The number itself is suppressed first.** The STOP's own row in the Message Log (Status Opt-Out) is saved before
  any contact is updated, with one retry. Every Lite message reads these rows just before it is sent, so nothing goes
  to that number again, even if a contact record was missed. If the rows cannot be read, nothing is sent.
- **However many contacts there are.** Lite reads every page of matches (up to 2,000) and opts them out in batches of
  10. If any update fails, or the STOP row could not be saved, the run fails with the reason, and [Lite] Monitor
  raises it as an alert. Then opt the contacts out by hand (and, if the STOP row is missing, record the STOP).
- Twilio error 21610 ("unsubscribed recipient") also opts the contact out.
- An opted-out contact gets **nothing** from Lite again: no acknowledgement, review request, reactivation or retry.
- **Retries recheck consent.** A retry is sent only if the person still has the permission it needs: SMS consent, and
  for review requests and offers, that permission recorded.
- **Form consent covers only what was ticked.** The website form records exactly which boxes were ticked, tagging the
  wording [reviews] and [marketing]. Service consent on a form never makes an older, unrecorded marketing tick usable.
  Earlier consent evidence is kept when a returning person ticks a new box.
- **Resubscription is disabled in Lite v1.**
  - **START** is only logged for staff. A number that replied STOP stays suppressed by its Opt-Out row, even if staff
    untick Opted Out on a contact.
  - **If the person asks to hear from the business again,** contact them outside Lite.
  - **Don't edit the Opt-Out rows:** they are the record of the opt-out.
- A new form from an opted-out person creates the enquiry but does not message them, and does not undo the opt-out.

## What stays with the business

- **Wording:** the consent wording on the form must match what the business actually does.
- **Promises:** do not send more, or other, marketing than people agreed to. Lite sends at most one reactivation per
  enquiry per cooldown (180 days by default).
- **Records:** keep Lite Contacts and the Message Log; they are the record of consent and of every message. Deleting
  them deletes the evidence.
- **Privacy:** the Privacy Act may apply (for example a turnover above $3 million, or health information). Lite stores
  only what the form asks for. The privacy notice is the business's.
- **Timing:** schedules run in the business timezone, with reviews daily at 10:00 and reactivation on Mondays at
  09:00. Keep them in business hours.
