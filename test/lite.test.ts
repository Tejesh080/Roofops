/**
 * RoofOps Lite: the five n8n workflows built from a config, run with their REAL node code against the demo Airtable
 * (Lite schema enforced: unknown fields, bad select options and bad links are refused), the TEST message sink, and a
 * local fake of the Twilio API and webhooks (lite/demo/fake-twilio.ts). Nothing leaves this machine.
 * The acceptance tests A-H of the client-ready MVP are marked in the test names.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build, WORKFLOWS } from '../lite/build.js';
import { configProblems, loadConfig, type LiteConfig } from '../lite/config/config.js';
import { FakeAirtable } from '../lite/demo/fake-airtable.js';
import { FakeTwilio, route } from '../lite/demo/fake-twilio.js';
import { seed, type Seeded } from '../lite/demo/fixtures.js';
import { loadWorkflow, type LoadedWorkflow } from '../lite/tools/load-workflow.js';
import { runError, runNow, runSchedule, runWebhook, type HttpReq } from '../lite/tools/runner.js';

type R = Record<string, unknown>;
type Wfs = Record<(typeof WORKFLOWS)[number], LoadedWorkflow>;
const OUT = 'lite/dist/.test';
const config = loadConfig('lite/config/demo.json');
const lead = (o: R = {}) => ({ name: 'ZZ Lite Demo Emma Walsh', first_name: 'Emma', phone: '0400 000 201', email: 'emma.walsh@example.test', address: '7 Coral Demo Court',
  suburb: 'Bargara', postcode: '4670', service: 'roof leak repair', source: 'website', consent_sms: true, consent_email: true, demo: true, ...o });
const daysAgo = (d: number) => new Date(Date.now() - d * 864e5).toISOString();

/** Builds a config into OUT/<name> and loads its five workflows (one at a time: one recorder). */
async function buildAll(cfg: LiteConfig, name: string): Promise<Wfs> {
  const dir = mkdtempSync(join(tmpdir(), 'lite-cfg-'));
  try {
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(cfg));
    const b = await build(join(dir, `${name}.json`), join(OUT, name));
    const wf = {} as Wfs;
    for (const w of WORKFLOWS) wf[w] = await loadWorkflow(join(b.out, `${w}.sdk.ts`));
    return wf;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const imports = (name: string, w: string) => JSON.parse(readFileSync(join(OUT, name, `${w}.json`), 'utf8')) as { active: boolean; settings: R; nodes: R[]; connections: Record<string, { main: { node: string }[][] }> };

let wf: Wfs;
beforeAll(async () => { wf = await buildAll(config, 'demo'); }, 60_000);
afterAll(() => { rmSync(OUT, { recursive: true, force: true }); });

// ---- test-sink world (the demo config) ------------------------------------------------------------------------------
let at: FakeAirtable;
let ids: Seeded;
const fresh = () => { at = new FakeAirtable(config.airtable.baseId, config.airtable.tables); ids = seed(at); };
const post = (w: 'lead-follow-up' | 'inbound-replies', body: unknown) => runWebhook(wf[w], at.http, body).response!;
const writes = () => at.requests.filter((r) => r.method !== 'GET');
const messages = (workflow: string) => at.all('messages').map((m) => m.fields).filter((m) => m.Workflow === workflow);
const job = (key: string) => at.get('jobs', ids.jobs[key]!)!.fields;

describe('configuration and build', () => {
  it('the demo config is valid; the blank template and unsafe values are refused with clear reasons', () => {
    expect(configProblems(config)).toEqual([]);
    const template = JSON.parse(readFileSync('lite/config/template.json', 'utf8')) as LiteConfig;
    expect(configProblems(template).join('\n')).toMatch(/business\.name is missing[\s\S]*airtable\.baseId[\s\S]*n8n\.baseUrl[\s\S]*googleReviewUrl/);
    const bad = structuredClone(config);
    bad.reviews.sms = 'no link'; bad.reactivation.sms = 'Hi, come back'; bad.reactivation.stages = ['Sold']; bad.leadIntake.sms = 'Thanks!';
    expect(configProblems(bad).join('\n')).toMatch(/\{reviewUrl\}[\s\S]*leadIntake\.sms must identify the sender[\s\S]*reactivation\.sms must tell people how to opt out[\s\S]*reactivation\.stages/);
  });

  it('Twilio mode is refused without a sender that can receive STOP, without a live-test allowlist, or with an unknown account', () => {
    const t = loadConfig('lite/config/example-plumbing-twilio.json');
    expect(configProblems(t)).toEqual([]);
    const bad = structuredClone(t);
    bad.messaging.twilio!.from = 'ZZPlumbing'; bad.messaging.twilio!.allowedRecipients = []; bad.messaging.twilio!.accountSid = 'AC123';
    expect(configProblems(bad).join('\n')).toMatch(/accountSid[\s\S]*alphanumeric sender cannot receive STOP[\s\S]*allowedRecipients is empty/);
    bad.messaging.twilio = null;
    expect(configProblems(bad).join()).toMatch(/messaging\.twilio is required/);
  });

  it('trial and n8n Starter options are checked: a Twilio template instead of a sender, the credential type, Basic or Header Auth needing their credential', () => {
    const t = loadConfig('lite/config/example-plumbing-twilio.json');
    const trial = structuredClone(t);
    Object.assign(trial.messaging.twilio!, { from: null, trialTemplate: 'sms_appointment_reminders', credentialType: 'twilioApi', inboundAuth: 'basic-auth',
      inboundCredential: { id: 'ZZExampleHook001', name: 'ZZ reply webhook login' }, statusCallbacks: true });
    expect(configProblems(trial)).toEqual([]);
    const bad = structuredClone(trial);
    Object.assign(bad.messaging.twilio!, { from: '+61491570006', credentialType: 'apiKey' });
    expect(configProblems(bad).join('\n')).toMatch(/trialTemplate sends from Twilio's trial number: leave from and messagingServiceSid empty[\s\S]*credentialType must be "twilioApi" or "httpBasicAuth"/);
    Object.assign(bad.messaging.twilio!, { from: null, trialTemplate: 'my_own_text', credentialType: 'twilioApi', inboundAuth: 'header-auth', inboundCredential: null });
    expect(configProblems(bad).join('\n')).toMatch(/trialTemplate must be one of Twilio's trial templates \(sms_2fa, [\s\S]*inboundCredential must be/);
    Object.assign(bad.messaging.twilio!, { trialTemplate: null });
    expect(configProblems(bad).join()).toMatch(/needs exactly one of from \(an E\.164 number\) or messagingServiceSid/);
  });

  it('builds five inactive n8n imports with the business timezone, every connection to a real node, every Airtable call on the configured base and credential', () => {
    for (const w of WORKFLOWS) {
      const j = imports('demo', w);
      expect(j.active, w).toBe(false);
      expect(j.settings, w).toMatchObject({ timezone: 'Australia/Brisbane', executionOrder: 'v1' });
      const names = new Set(j.nodes.map((n) => n.name));
      for (const [from, c] of Object.entries(j.connections)) { expect(names.has(from), `${w}: ${from}`).toBe(true); for (const x of c.main.flat()) expect(names.has(x.node), `${w}: ${x.node}`).toBe(true); }
      for (const n of j.nodes.filter((x) => x.type === 'n8n-nodes-base.httpRequest')) {
        expect(String((n.parameters as R).url), `${w}: ${String(n.name)}`).toMatch(new RegExp(`^=?(https://api\\.airtable\\.com/v0/${config.airtable.baseId}/|\\{\\{ \\$json\\.(url|write\\.url) \\}\\})`));
        expect(n.credentials, `${w}: ${String(n.name)}`).toEqual({ airtableTokenApi: config.airtable.credential });
      }
      expect(readFileSync(join(OUT, 'demo', `${w}.sdk.ts`), 'utf8')).toContain(config.business.name);   // config inlined
    }
    expect(imports('demo', 'monitor').nodes.map((n) => n.type)).toContain('n8n-nodes-base.errorTrigger');
  });
});

describe('A. lead intake creates the CRM records (test sink)', () => {
  beforeAll(fresh);

  it('a new lead becomes Contact (with its consent, source, time and wording) + Property + Job, is acknowledged once and moves to Contacted', () => {
    const r = post('lead-follow-up', lead({ consent_reviews: true, source_url: 'https://harbourside.example/contact' }));
    expect(r).toMatchObject({ status: 200, body: { ok: true, duplicate: false, new_contact: true, stage: 'Contacted', acknowledgement: { status: 'Simulated Sent', channel: 'SMS' } } });
    const c = at.all('contacts').find((x) => x.fields.Email === 'emma.walsh@example.test')!;
    expect(c.fields).toMatchObject({ 'First Name': 'Emma', 'Phone Normalized': '0400000201', 'Consent SMS': true, 'Review Opt-In': true, 'Marketing Opt-In': false, 'Demo Data': true,
      'Consent Source': 'Website form (https://harbourside.example/contact)' });
    expect(String(c.fields['Consent Wording'])).toBe(`${config.consent.wording.service} [SMS, email]\n${config.consent.wording.reviews} [reviews]`);
    expect(Date.now() - Date.parse(String(c.fields['Consent Recorded At']))).toBeLessThan(60_000);
    const j = at.all('jobs').find((x) => (x.fields.Contact as string[])[0] === c.id)!;
    expect(j.fields).toMatchObject({ Stage: 'Contacted', Service: 'Roof leak repair', Source: 'Website', 'Invoice Status': 'Not Invoiced' });   // the configured spelling
    expect(at.get('properties', (j.fields.Property as string[])[0]!)!.fields).toMatchObject({ Address: '7 Coral Demo Court', Contact: [c.id] });
    const m = messages('Lead Follow-Up');
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ Status: 'Simulated Sent', Purpose: 'Operational', Channel: 'SMS', To: '0400000201', Provider: 'lite-test-sink', Attempts: 1 });
    expect(String(m[0]!['Provider Message ID'])).toMatch(/^SIM/);
    expect(String(m[0]!.Body)).toMatch(/^Hi Emma, thanks for contacting Harbourside Roofing \(Lite demo\) about Roof leak repair/);
  });

  it('C (test sink). The same person again (same email, or the same phone written as +61): no second contact, job or message', () => {
    const before = { c: at.all('contacts').length, j: at.all('jobs').length };
    expect(post('lead-follow-up', lead({ message: 'did you get this?' }))).toMatchObject({ status: 200, body: { duplicate: true } });
    expect(post('lead-follow-up', lead({ email: '', phone: '+61 400 000 201' }))).toMatchObject({ status: 200, body: { duplicate: true } });
    expect({ c: at.all('contacts').length, j: at.all('jobs').length }).toEqual(before);
    expect(messages('Lead Follow-Up').map((m) => m.Status)).toEqual(['Simulated Sent', 'Skipped', 'Skipped']);
  });

  it('an invalid lead is refused (400) and nothing is written; a bot filling the hidden field gets a quiet "ok" and nothing is saved', () => {
    const n = writes().length;
    expect(post('lead-follow-up', { name: 'Z', email: 'not-an-email', phone: '123' })).toEqual({ status: 400,
      body: { ok: false, errors: ['name is required', 'email is not a valid address', 'phone is not a valid Australian number', 'an email address or phone number is required'] } });
    expect(post('lead-follow-up', lead({ name: 'ZZ Bot', email: 'bot@example.test', website: 'http://spam.example' }))).toEqual({ status: 200, body: { ok: true } });
    expect(writes().length).toBe(n);
  });

  it('no consent: saved (New Lead) but not messaged, and no consent is recorded; an opted-out contact is never messaged and the opt-out stands', () => {
    expect(post('lead-follow-up', { name: 'ZZ Lite Demo Ethan Cole', email: 'ethan.cole@example.test', source: 'google' }))
      .toMatchObject({ status: 200, body: { stage: 'New Lead', acknowledgement: { status: 'Skipped', reason: 'no consent or no reachable contact detail' } } });
    const ethan = at.all('contacts').find((x) => x.fields.Email === 'ethan.cole@example.test')!.fields;
    expect(ethan['Consent Recorded At']).toBeUndefined(); expect(ethan['Consent Source']).toBeUndefined();
    expect(post('lead-follow-up', { name: 'ZZ Lite Demo Priya Nair', phone: '0400 000 103', consent_sms: true, marketing_opt_in: true, service: 'new gutters' }))
      .toMatchObject({ status: 200, body: { duplicate: false, new_contact: false, acknowledgement: { status: 'Skipped', reason: 'opted out' } } });
    expect(at.get('contacts', ids.contacts.priya!)!.fields).toMatchObject({ 'Opted Out': true });
    expect(at.get('contacts', ids.contacts.priya!)!.fields['Marketing Opt-In']).toBeFalsy();
  });

  it('a returning person who ticks a new box: the consent is added to their contact with its evidence (nothing is removed)', () => {
    expect(post('lead-follow-up', { name: 'ZZ Lite Demo Sophie Turner', phone: '0400 000 107', consent_sms: true, marketing_opt_in: true, service: 'roof inspection' }))
      .toMatchObject({ body: { new_contact: false, acknowledgement: { status: 'Simulated Sent' } } });
    expect(at.get('contacts', ids.contacts.sophie!)!.fields).toMatchObject({ 'Consent SMS': true, 'Marketing Opt-In': true,   // her earlier evidence is kept (with its date), this form's is added
      'Consent Source': expect.stringMatching(new RegExp(`^Synthetic demo fixture \\(website form\\) \\(recorded \\d{4}-\\d\\d-\\d\\dT[^)]+\\); Website form \\(${config.leadIntake.webhookPath}\\)$`)) as unknown,
      'Consent Wording': `service\n${config.consent.wording.service} [SMS]\n${config.consent.wording.marketing} [marketing]` });
  });

  it('an Airtable failure fails the run (no false "ok"), and the demo Airtable refuses fields that are not in the Lite schema', () => {
    const real = at.http;
    const failing = (req: Parameters<typeof real>[0]) => (req.method === 'POST' && req.url.endsWith(encodeURIComponent('Lite Jobs')) ? { statusCode: 503, body: { error: 'down' } } : real(req));
    expect(() => runWebhook(wf['lead-follow-up'], failing, lead({ email: 'ava.z@example.test', phone: '0400 000 299' }))).toThrow(/create job: Airtable HTTP 503/);
    expect(at.http({ method: 'POST', url: `https://api.airtable.com/v0/${config.airtable.baseId}/${encodeURIComponent('Lite Jobs')}`, query: {},
      body: { records: [{ fields: { Stage: 'Sold' } }] } })).toMatchObject({ statusCode: 422 });
  });
});

describe('D. review requests (test sink)', () => {
  beforeAll(fresh);

  it('one request per finished job after the delay, only with review permission recorded (source and date) and a consented channel, never to an opted-out contact', () => {
    const { summary } = runNow(wf['review-requests'], at.http);
    expect(summary).toMatchObject({ finished_jobs: 6, sent: 2, skipped: 3, not_due_yet: 1, skip_reasons: { 'opted out': 1, 'no permission for review requests': 2 } });
    expect(job('R1')).toMatchObject({ 'Review Status': 'Sent' });
    expect(job('R2')).toMatchObject({ 'Review Status': 'Sent' });
    expect(job('R3')).toMatchObject({ 'Review Status': 'Skipped', 'Review Skip Reason': 'opted out' });
    expect(job('R4')).toMatchObject({ 'Review Status': 'Skipped', 'Review Skip Reason': 'no permission for review requests' });   // Tom: no consent at all
    expect(job('R6')).toMatchObject({ 'Review Status': 'Skipped', 'Review Skip Reason': 'no permission for review requests' });   // Ben: SMS about his job only
    expect(job('R5')['Review Status']).toBeUndefined();                               // finished yesterday: not yet
    const sent = messages('Review Request').filter((m) => m.Status === 'Simulated Sent');
    expect(sent.map((m) => [m.Channel, m.To, m.Purpose])).toEqual([['SMS', '0400000101', 'Review'], ['Email', 'marcus.webb@example.test', 'Review']]);
    for (const m of sent) { expect(String(m.Body)).toContain(config.reviews.googleReviewUrl); expect(String(m.Body)).toMatch(/STOP/); expect(String(m.Body)).toContain(config.business.name); }
  });

  it('running again asks nobody twice; a request logged but not marked on the job is marked, not resent', () => {
    expect(runNow(wf['review-requests'], at.http).summary).toMatchObject({ sent: 0, skipped: 0, finished_jobs: 1 });
    delete at.get('jobs', ids.jobs.R1!)!.fields['Review Status'];                    // as if the run had stopped before marking it
    expect(runNow(wf['review-requests'], at.http).summary).toMatchObject({ sent: 0, already_requested: 1 });
    expect(job('R1')['Review Status']).toBe('Sent');
    expect(messages('Review Request').filter((m) => m.Status === 'Simulated Sent')).toHaveLength(2);
  });

  it('a job dragged to Completed without a Completed At date is not forgotten: the run records the date, and the request goes once the delay has passed', () => {
    const r8 = at.insert('jobs', { 'Job Ref': 'LJ-DEMO-R8', Contact: [ids.contacts.olivia!], Stage: 'Completed', Service: 'roof restoration', 'Demo Data': true });
    expect(runNow(wf['review-requests'], at.http).summary).toMatchObject({ sent: 0, completed_at_recorded: 1, not_due_yet: 2 });   // R8 and R5 (finished yesterday)
    const f = () => at.get('jobs', r8.id)!.fields;
    expect(Date.parse(String(f()['Completed At']))).toBeGreaterThan(Date.now() - 60_000);
    expect(f()['Review Status']).toBeUndefined();
    f()['Completed At'] = daysAgo(config.reviews.delayDays + 1);   // the delay has passed
    expect(runNow(wf['review-requests'], at.http).summary).toMatchObject({ sent: 1, completed_at_recorded: 0 });
    expect(f()).toMatchObject({ 'Review Status': 'Sent' });
  });

  it('Monitor, which runs more often, records a missing Completed At too, instead of raising an alarm about it', () => {
    const r7 = at.insert('jobs', { 'Job Ref': 'LJ-DEMO-R7', Contact: [ids.contacts.olivia!], Stage: 'Completed', Service: 'gutter replacement', 'Demo Data': true });
    expect(runNow(wf.monitor, at.http).summary).toMatchObject({ completed_at_recorded: 1 });
    expect(Date.parse(String(at.get('jobs', r7.id)!.fields['Completed At']))).toBeGreaterThan(Date.now() - 60_000);
    expect(at.all('alerts').filter((a) => a.fields.Kind === 'Incomplete Job')).toHaveLength(0);
  });

  it('consent.reviewRequests "service": SMS/email consent is enough (Ben and Tom differ: Ben consented to SMS, Tom to nothing)', async () => {
    const svc = structuredClone(config); svc.consent.reviewRequests = 'service';
    const w = await buildAll(svc, 'service-reviews');
    const a = new FakeAirtable(config.airtable.baseId, config.airtable.tables); seed(a);
    expect(runNow(w['review-requests'], a.http).summary).toMatchObject({ sent: 3, skip_reasons: { 'opted out': 1, 'no consent or no reachable contact detail': 1 } });
  });
});

describe('E. lead reactivation and replies (test sink)', () => {
  beforeAll(fresh);

  it('only quiet leads with marketing permission recorded (source and date), no opt-out and outside the cooldown get one follow-up; a ticked box without a record is not consent', () => {
    const { summary } = runNow(wf['lead-reactivation'], at.http);
    expect(summary).toMatchObject({ open_leads: 7, sent: 2, still_active: 1,
      exclusion_reasons: { 'no marketing permission': 1, 'opted out': 1, 'followed up within the cooldown': 1, 'consent not recorded (source and date)': 1 } });
    expect(messages('Reactivation').map((m) => [m.To, m.Channel, m.Purpose])).toEqual([['mia.rossi@example.test', 'Email', 'Marketing'], ['0400000106', 'SMS', 'Marketing']]);   // longest-waiting first
    expect(job('A1')).toMatchObject({ 'Reactivation Count': 1 });
    expect(job('A7')['Reactivation Sent At']).toBeUndefined();                         // Zoe: Marketing Opt-In ticked, never recorded
    expect(runNow(wf['lead-reactivation'], at.http).summary).toMatchObject({ sent: 0 });
  });

  it('the run is capped by maxPerRun (oldest first); the rest wait for the next run', async () => {
    const capped = structuredClone(config); capped.reactivation.maxPerRun = 1;
    const w = await buildAll(capped, 'cap');
    const a = new FakeAirtable(config.airtable.baseId, config.airtable.tables); seed(a);
    expect(runNow(w['lead-reactivation'], a.http).summary).toMatchObject({ sent: 1, deferred_to_next_run: 1 });
    expect(a.all('messages').map((m) => m.fields.To)).toEqual(['mia.rossi@example.test']);
  });

  it('a reply brings the enquiry back; STOP opts the contact out of everything, and no later review request or follow-up reaches them', () => {
    const before = String(job('A1')['Last Activity At']);
    expect(post('inbound-replies', { from: '0400 000 106', text: 'Yes please call me' })).toMatchObject({ status: 200, body: { known_contact: true, opted_out: false, job_ref: 'LJ-DEMO-A1' } });
    expect(Date.parse(String(job('A1')['Last Activity At']))).toBeGreaterThan(Date.parse(before));
    post('lead-follow-up', { name: 'ZZ Lite Demo Ethan Cole', email: 'ethan.cole@example.test' });   // a New Lead with no consent
    expect(post('inbound-replies', { from: 'Ethan.Cole@example.test', text: 'Can you come Tuesday?' })).toMatchObject({ body: { known_contact: true, opted_out: false } });
    expect(post('inbound-replies', { from: '+61400000101', text: ' stop ' })).toMatchObject({ body: { opted_out: true } });
    expect(at.get('contacts', ids.contacts.olivia!)!.fields).toMatchObject({ 'Opted Out': true, 'Marketing Opt-In': false });
    expect(messages('Inbound Reply').map((m) => [m.Status, m.Purpose])).toEqual([['Received', 'Inbound'], ['Received', 'Inbound'], ['Opt-Out', 'Inbound']]);
    at.insert('jobs', { 'Job Ref': 'LJ-DEMO-R9', Contact: [ids.contacts.olivia!], Stage: 'Completed', 'Completed At': daysAgo(5), 'Demo Data': true });
    at.insert('jobs', { 'Job Ref': 'LJ-DEMO-A9', Contact: [ids.contacts.olivia!], Stage: 'Quoted', 'Lead Received At': daysAgo(300), 'Last Activity At': daysAgo(300), 'Demo Data': true });
    runNow(wf['review-requests'], at.http);
    expect(at.all('jobs').find((j) => j.fields['Job Ref'] === 'LJ-DEMO-R9')!.fields).toMatchObject({ 'Review Status': 'Skipped', 'Review Skip Reason': 'opted out' });
    expect(runNow(wf['lead-reactivation'], at.http).summary).toMatchObject({ sent: 0 });
    expect(at.all('messages').filter((m) => (m.fields.Contact as string[] | undefined)?.[0] === ids.contacts.olivia && m.fields.Status === 'Simulated Sent' && Date.parse(String(m.fields['Attempted At'])) > Date.now() - 60_000)).toHaveLength(0);
  });

  it('a reply from someone unknown is logged (not lost) and answered; an empty reply is refused', () => {
    expect(post('inbound-replies', { from: '0400 999 999', text: 'who is this?' })).toMatchObject({ status: 200, body: { known_contact: false } });
    expect(messages('Inbound Reply').at(-1)).toMatchObject({ Status: 'Received', Reason: 'sender is not in the CRM' });
    expect(post('inbound-replies', { from: '0400 999 999', text: ' ' })).toMatchObject({ status: 400 });
  });

  it('a reply about a finished job is logged on that job, which stays finished', () => {
    const before = { ...job('R2') };
    expect(post('inbound-replies', { from: 'marcus.webb@example.test', text: 'Thanks, the gutters look great' })).toMatchObject({ status: 200, body: { known_contact: true, job_ref: 'LJ-DEMO-R2' } });
    expect(messages('Inbound Reply').at(-1)).toMatchObject({ Status: 'Received', Job: [ids.jobs.R2], Reason: 'reply recorded on the finished job (not reopened)' });
    expect(job('R2')).toMatchObject({ Stage: 'Paid', 'Last Activity At': before['Last Activity At'] });
  });

  it('in test-sink mode only the configured Airtable base is called: no message provider, no other host', () => {
    expect(at.requests.length).toBeGreaterThan(20);
    expect(at.requests.every((r) => r.url.startsWith(`https://api.airtable.com/v0/${config.airtable.baseId}/`))).toBe(true);
  });
});

// ---- Twilio world (a second client, Twilio mode, fake Twilio) -------------------------------------------------------
const base = loadConfig('lite/config/example-plumbing-twilio.json');
const TW = structuredClone(base);
// For the tests the live allowlist holds the synthetic fixture numbers (and the operator's); everyone else stays blocked.
TW.reviews.delayDays = 2;   // as in the demo, so Grace (finished yesterday) is not due yet
TW.messaging.twilio!.allowedRecipients = [...['101','103', '105', '106', '107', '109', '111', '112', '113', '201', '202', '301', '302', '303', '304', '305',
  '121', '122', '123', '124', '131', '132', '133', '141', '142', '143'].map((n) => `+61400000${n}`), '+61491570110'];
let tw: FakeTwilio;
let tat: FakeAirtable;
let tids: Seeded;
let twf: Wfs;
let http: (r: HttpReq) => { statusCode: number; body: unknown };
const VARS = { LITE_TWILIO_AUTH_TOKEN: 'zz-test-auth-token' };
const tfresh = () => { tat = new FakeAirtable(TW.airtable.baseId, TW.airtable.tables); tids = seed(tat); tw = new FakeTwilio(TW.messaging.twilio!.accountSid, VARS.LITE_TWILIO_AUTH_TOKEN); http = route(tw, tat.http); };
const hookUrl = (status: boolean) => `${TW.n8n.baseUrl}/webhook/${TW.replies.webhookPath}${status ? '?event=status' : ''}`;
const tpost = (body: unknown) => runWebhook(twf['lead-follow-up'], http, body, { vars: VARS }).response!;
const sms = (params: Record<string, string>, opt: { status?: boolean; sign?: string | false } = {}) => runWebhook(twf['inbound-replies'], http, params, {
  vars: VARS, query: opt.status ? { event: 'status' } : {},
  headers: opt.sign === false ? {} : { 'X-Twilio-Signature': opt.sign ?? tw.sign(hookUrl(!!opt.status), params) } }).response!;
const tlog = () => tat.all('messages').map((m): R & { id: string } => ({ ...m.fields, id: m.id }));
const tjob = (key: string) => tat.get('jobs', tids.jobs[key]!)!.fields;
const monitor = () => runNow(twf.monitor, http, { vars: VARS }).summary;
const today = () => new Date().toISOString().slice(0, 10);
/** The acknowledgement Dedupe Key the real workflow gives this form (run once against a scratch base). */
const ackKey = (body: R) => {
  const scratch = new FakeAirtable(TW.airtable.baseId, TW.airtable.tables); seed(scratch);
  runWebhook(twf['lead-follow-up'], route(new FakeTwilio(TW.messaging.twilio!.accountSid), scratch.http), body, { vars: VARS });
  return String(scratch.all('messages').find((m) => String(m.fields['Dedupe Key']).startsWith('lead-ack:'))!.fields['Dedupe Key']);
};

describe('B-C. Twilio: one acknowledgement SMS per lead, never twice', () => {
  beforeAll(async () => { twf = await buildAll(TW, 'twilio'); tfresh(); }, 60_000);

  it('B. an eligible new lead gets exactly one SMS through Twilio: E.164 number, configured sender, delivery receipts; logged Sent with the Message SID', () => {
    const r = tpost(lead());
    expect(r).toMatchObject({ status: 200, body: { stage: 'Contacted', acknowledgement: { status: 'Sent', channel: 'SMS' } } });
    expect(tw.sent).toHaveLength(1);
    const call = tw.calls.find((c) => c.method === 'POST')!;
    expect(call.body).toEqual({ To: '+61400000201', From: TW.messaging.twilio!.from, Body: expect.stringMatching(/^Hi Emma, thanks for contacting ZZ Example Plumbing \(test client\)/) as unknown,
      StatusCallback: hookUrl(true) });
    expect(call.credentials).toEqual({ httpBasicAuth: TW.messaging.twilio!.credential });
    expect(call.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${TW.messaging.twilio!.accountSid}/Messages.json`);
    const m = tlog().find((x) => x.Workflow === 'Lead Follow-Up')!;
    expect(m).toMatchObject({ Status: 'Sent', 'Provider Message ID': tw.sent[0]!.sid, Purpose: 'Operational', Provider: 'twilio', Attempts: 1 });
    expect(tat.all('jobs').find((j) => j.id === (m.Job as string[])[0])!.fields.Stage).toBe('Contacted');
  });

  it('C. the same lead again sends nothing; two copies of one form arriving together send one SMS (the second is marked a duplicate)', () => {
    expect(tpost(lead({ message: 'again' }))).toMatchObject({ body: { duplicate: true } });
    expect(tw.sent).toHaveLength(1);
    // Another request with the same form for Chloe is already sending her acknowledgement when this one arrives.
    const chloe = lead({ name: 'ZZ Lite Demo Chloe Hart', first_name: 'Chloe', phone: '0400 000 202', email: 'chloe.hart@example.test' });
    const key = ackKey(chloe);
    tat.insert('messages', { 'Log Ref': 'LM-OTHER-RUN', Workflow: 'Lead Follow-Up', Purpose: 'Operational', Status: 'Sending', 'Dedupe Key': key, 'Attempted At': new Date().toISOString() });
    const r = tpost(chloe);
    expect(r).toMatchObject({ body: { duplicate: true } });
    expect(tw.sent).toHaveLength(1);
    const mine = tlog().find((x) => x['Dedupe Key'] === key && x['Log Ref'] !== 'LM-OTHER-RUN')!;
    expect(mine).toMatchObject({ Status: 'Skipped', Reason: 'duplicate: LM-OTHER-RUN already handles this message' });
    expect(tat.all('jobs').find((j) => j.id === (mine.Job as string[])[0])!.fields.Stage).toBe('Lost');
  });

  it('live safety: a number not on the allowlist is never sent to; email-only consent is not sent by SMS', () => {
    expect(tpost(lead({ name: 'ZZ Lite Demo Max Bell', first_name: 'Max', phone: '0400 000 999', email: 'max.bell@example.test' })))
      .toMatchObject({ body: { stage: 'New Lead', acknowledgement: { status: 'Skipped', reason: 'not sent: +61400000999 is not on the live test allowlist' } } });
    expect(tpost(lead({ name: 'ZZ Lite Demo Nina Ross', phone: '', email: 'nina.ross@example.test', consent_sms: false })))
      .toMatchObject({ body: { acknowledgement: { status: 'Skipped', reason: 'no SMS consent or no mobile number' } } });
    expect(tw.sent).toHaveLength(1);
  });
});

describe('D-E. Twilio: review requests and reactivation, one permitted SMS each', () => {
  beforeAll(tfresh);

  it('D. a completed job produces one permitted review request (Olivia); no review permission, opted out, no SMS consent and not-due jobs get none; a second run sends nothing', () => {
    expect(runNow(twf['review-requests'], http).summary).toMatchObject({ mode: 'twilio', sent: 1, skipped: 4, not_due_yet: 1,
      skip_reasons: { 'opted out': 1, 'no permission for review requests': 2, 'no SMS consent or no mobile number': 1 } });
    expect(tw.sent.map((m) => m.to)).toEqual(['+61400000101']);
    expect(tw.sent[0]!.body).toContain(TW.reviews.googleReviewUrl);
    expect(tjob('R1')).toMatchObject({ 'Review Status': 'Sent' });
    expect(runNow(twf['review-requests'], http).summary).toMatchObject({ sent: 0 });
    expect(tw.sent).toHaveLength(1);
  });

  it('E. a consented inactive lead (Daniel) receives one reactivation SMS; no permission, unrecorded consent, opted out, cooldown and recent leads do not', () => {
    expect(runNow(twf['lead-reactivation'], http).summary).toMatchObject({ sent: 1, open_leads: 7, still_active: 1,
      exclusion_reasons: { 'no marketing permission': 1, 'opted out': 1, 'no SMS consent or no mobile number': 1, 'consent not recorded (source and date)': 1, 'followed up within the cooldown': 1 } });
    expect(tw.sent.map((m) => m.to)).toEqual(['+61400000101', '+61400000106']);
    expect(tw.sent[1]!.body).toMatch(/ZZ Example Plumbing[\s\S]*STOP/);
    expect(runNow(twf['lead-reactivation'], http).summary).toMatchObject({ sent: 0 });
    expect(tw.sent).toHaveLength(2);
  });
});

describe('F. Twilio: STOP, signed webhooks and delivery receipts', () => {
  beforeAll(tfresh);

  it('requests that are not from Twilio change nothing: no or a wrong signature, another account, or no signing secret', () => {
    const before = tat.requests.filter((r) => r.method !== 'GET').length;
    const p = tw.inbound('+61400000106', TW.messaging.twilio!.from!, 'STOP');
    expect(sms(p, { sign: false })).toMatchObject({ status: 403, body: 'invalid Twilio signature' });
    expect(sms(p, { sign: tw.sign(hookUrl(false), p, 'wrong-token') })).toMatchObject({ status: 403 });
    expect(sms({ ...p, Body: 'START' }, { sign: tw.sign(hookUrl(false), p) })).toMatchObject({ status: 403 });   // body changed after signing
    const other = { ...p, AccountSid: 'AC11111111111111111111111111111111' };
    expect(sms(other)).toMatchObject({ status: 403, body: 'request is not for this Twilio account' });
    expect(runWebhook(twf['inbound-replies'], http, p, { headers: { 'x-twilio-signature': tw.sign(hookUrl(false), p) } }).response).toMatchObject({ status: 503 });
    expect(tat.requests.filter((r) => r.method !== 'GET').length).toBe(before);
    expect(tat.get('contacts', tids.contacts.daniel!)!.fields['Opted Out']).toBeFalsy();
  });

  it('F. a signed STOP opts the contact out (TwiML answer, nothing sent back); afterwards no review request or reactivation reaches them', () => {
    const r = sms(tw.inbound('+61400000106', TW.messaging.twilio!.from!, 'Stop'));
    expect(r).toEqual({ status: 200, body: '<?xml version="1.0" encoding="UTF-8"?><Response></Response>' });
    expect(tat.get('contacts', tids.contacts.daniel!)!.fields).toMatchObject({ 'Opted Out': true, 'Marketing Opt-In': false });
    expect(tlog().at(-1)).toMatchObject({ Workflow: 'Inbound Reply', Status: 'Opt-Out', Purpose: 'Inbound', 'Provider Message ID': expect.stringMatching(/^SM/) as unknown });
    tat.insert('jobs', { 'Job Ref': 'LJ-DEMO-R8', Contact: [tids.contacts.daniel!], Stage: 'Completed', 'Completed At': daysAgo(5), 'Demo Data': true });
    expect(runNow(twf['lead-reactivation'], http).summary).toMatchObject({ sent: 0, exclusion_reasons: { 'opted out': 2 } });
    runNow(twf['review-requests'], http);
    expect(tat.all('jobs').find((j) => j.fields['Job Ref'] === 'LJ-DEMO-R8')!.fields).toMatchObject({ 'Review Status': 'Skipped', 'Review Skip Reason': 'opted out' });
    expect(tw.sent.some((m) => m.to === '+61400000106')).toBe(false);
  });

  it('START is recorded for staff and does not re-subscribe anyone', () => {
    expect(sms(tw.inbound('+61400000106', TW.messaging.twilio!.from!, 'START'))).toMatchObject({ status: 200 });
    expect(tlog().at(-1)).toMatchObject({ Status: 'Received', Reason: expect.stringMatching(/staff must confirm/) as unknown });
    expect(tat.get('contacts', tids.contacts.daniel!)!.fields['Opted Out']).toBe(true);
  });

  it('delivery receipts update the log (never backwards); a Twilio "unsubscribed" (21610) failure opts the contact out', () => {
    tpost(lead());
    const row = () => tlog().find((x) => x.Workflow === 'Lead Follow-Up')!;
    const sid = String(row()['Provider Message ID']);
    expect(sms(tw.statusCallback(sid, 'delivered'), { status: true })).toMatchObject({ status: 200 });
    expect(row().Status).toBe('Delivered');
    sms(tw.statusCallback(sid, 'sent'), { status: true });                              // a late "sent" receipt
    expect(row().Status).toBe('Delivered');
    tpost(lead({ name: 'ZZ Lite Demo Chloe Hart', first_name: 'Chloe', phone: '0400 000 202', email: 'chloe.hart@example.test' }));
    const chloe = tlog().find((x) => String(x['Dedupe Key']).startsWith('lead-ack:0400000202'))!;
    sms(tw.statusCallback(String(chloe['Provider Message ID']), 'undelivered', '21610'), { status: true });
    expect(tlog().find((x) => x.id === chloe.id)).toMatchObject({ Status: 'Failed', 'Error Code': '21610' });
    expect(tat.get('contacts', (chloe.Contact as string[])[0]!)!.fields).toMatchObject({ 'Opted Out': true });
  });
});

describe('G. Twilio: failed delivery is logged, raised and recoverable', () => {
  beforeAll(tfresh);
  const ack = (n: string) => tlog().find((x) => String(x['Dedupe Key']).startsWith(`lead-ack:0400000${n}:${today()}:`))!;
  const person = (n: string, o: R = {}) => lead({ name: `ZZ Lite Demo Test ${n}`, first_name: 'Sam', phone: `0400 000 ${n}`, email: `test${n}@example.test`, ...o });

  it('a refused number (21211) is logged Failed with the reason, the job stays New Lead, and Monitor raises one alert (and texts the operator)', () => {
    tw.rules.set('+61400000301', 'invalid');
    expect(tpost(person('301'))).toMatchObject({ body: { stage: 'New Lead', acknowledgement: { status: 'Failed', reason: 'invalid phone number (not sent)' } } });
    expect(ack('301')).toMatchObject({ Status: 'Failed', 'Error Code': '21211' });
    const s = monitor();
    expect(s).toMatchObject({ failed: 1, stale_leads: 1, alerts_raised: 2 });   // and Liam's enquiry, New Lead for 150 days
    const alerts = () => tat.all('alerts').map((a) => a.fields);
    expect(alerts().filter((a) => a.Kind === 'Delivery Failed')).toEqual([expect.objectContaining({ Status: 'Open', 'Record Ref': ack('301')['Log Ref'] })]);
    expect(tw.sent.filter((m) => m.to === TW.monitoring.operatorPhone)).toHaveLength(1);
    expect(tw.sent.find((m) => m.to === TW.monitoring.operatorPhone)!.body).toMatch(/2 new alerts: 1 Delivery Failed, 1 Stuck Lead\. See Lite Alerts in Airtable\.$/);
    monitor();
    expect(alerts().filter((a) => a.Kind === 'Delivery Failed')).toHaveLength(1);            // raised once
    expect(tw.sent.filter((m) => m.to === TW.monitoring.operatorPhone)).toHaveLength(1);     // nothing new, no text
  });

  it('G. after fixing the number, Retry Requested resends it once (Twilio refused it, so no message was created); the job then moves to Contacted; another run resends nothing', () => {
    const row = ack('301');
    tat.http({ method: 'PATCH', url: `https://api.airtable.com/v0/${TW.airtable.baseId}/${encodeURIComponent(TW.airtable.tables.messages)}`, query: {},
      body: { records: [{ id: row.id, fields: { To: '0400000302', 'Retry Requested': true } }] } });
    expect(monitor()).toMatchObject({ retry_requests: 1, retried: 1, resent: 1 });
    expect(tw.calls.some((c) => c.method === 'GET')).toBe(false);                         // Twilio's refusal is the proof: nothing to look up
    expect(tw.sent.filter((m) => m.to === '+61400000302')).toHaveLength(1);
    const retry = tlog().find((x) => x['Retry Of'] === row['Log Ref'])!;
    expect(retry).toMatchObject({ Status: 'Sent', Purpose: 'Operational', 'Dedupe Key': `${String(row['Dedupe Key'])}:retry:2` });
    expect(tlog().find((x) => x.id === row.id)).toMatchObject({ 'Retry Requested': false, Attempts: 2 });
    expect(tat.all('jobs').find((j) => j.id === (row.Job as string[])[0])!.fields.Stage).toBe('Contacted');
    monitor();
    expect(tw.sent.filter((m) => m.to === '+61400000302')).toHaveLength(1);
  });

  it('an unanswered send (timeout) is Unknown, never resent: on Retry Requested nothing proves it did not arrive, so nothing is sent or linked and staff are alerted', () => {
    tw.rules.set('+61400000303', 'timeout-after-send');
    expect(tpost(person('303'))).toMatchObject({ body: { acknowledgement: { status: 'Unknown' } } });
    expect(tw.sent.filter((m) => m.to === '+61400000303')).toHaveLength(1);              // it did go out
    expect(runNow(twf['review-requests'], http).summary).toBeDefined();                  // other runs do not touch it
    const row = ack('303');
    expect(row).toMatchObject({ Status: 'Unknown', 'Error Code': 'no_response' });
    tat.http({ method: 'PATCH', url: `https://api.airtable.com/v0/${TW.airtable.baseId}/${encodeURIComponent(TW.airtable.tables.messages)}`, query: {}, body: { records: [{ id: row.id, fields: { 'Retry Requested': true } }] } });
    expect(monitor()).toMatchObject({ retry_held: 1, found_already_sent: 0, retried: 0 });
    expect(tw.sent.filter((m) => m.to === '+61400000303')).toHaveLength(1);
    expect(tlog().find((x) => x.id === row.id)).toMatchObject({ Status: 'Unknown', 'Retry Requested': false,
      Reason: expect.stringMatching(/^not resent: no proof it was not delivered \(no_response\)/) as unknown });
    expect(tlog().find((x) => x.id === row.id)!['Provider Message ID']).toBeFalsy();     // not linked to anything
    expect(tw.calls.some((c) => c.method === 'GET')).toBe(false);                         // and Twilio's list is not taken as proof either way
    expect(tat.all('jobs').find((j) => j.id === (row.Job as string[])[0])!.fields.Stage).toBe('New Lead');   // its On Success waits for a person
  });

  it('a Twilio server error is Unknown (it may have been created): a retry is held, and setting it Failed by hand does not authorise a resend either', () => {
    tw.rules.set('+61400000304', 'server-error');
    expect(tpost(person('304'))).toMatchObject({ body: { acknowledgement: { status: 'Unknown' } } });
    const row = ack('304');
    tw.rules.delete('+61400000304');
    const patch = (fields: R) => tat.http({ method: 'PATCH', url: `https://api.airtable.com/v0/${TW.airtable.baseId}/${encodeURIComponent(TW.airtable.tables.messages)}`, query: {}, body: { records: [{ id: row.id, fields }] } });
    patch({ 'Retry Requested': true });
    expect(monitor()).toMatchObject({ retry_held: 1, retried: 0 });
    patch({ Status: 'Failed', 'Retry Requested': true });                                // a local edit is not proof
    expect(monitor()).toMatchObject({ retry_held: 1, retried: 0 });
    expect(tw.sent.filter((m) => m.to === '+61400000304')).toHaveLength(0);
    expect(tlog().find((x) => x.id === row.id)).toMatchObject({ Reason: expect.stringMatching(/^not resent: no proof it was not delivered \(http_500\)/) as unknown });
  });

  it('never resent: an opted-out contact, a Twilio 21610, or a message that is not Failed or Unknown', () => {
    tw.rules.set('+61400000305', 'unsubscribed');
    expect(tpost(person('305'))).toMatchObject({ body: { acknowledgement: { status: 'Failed', reason: 'the person unsubscribed from this sender (replied STOP) (not sent)' } } });
    const row = ack('305');
    expect(tat.get('contacts', (row.Contact as string[])[0]!)!.fields).toMatchObject({ 'Opted Out': true });   // 21610 is an opt-out
    const sent = tlog().find((x) => x.Status === 'Sent')!;
    for (const id of [row.id, sent.id]) tat.http({ method: 'PATCH', url: `https://api.airtable.com/v0/${TW.airtable.baseId}/${encodeURIComponent(TW.airtable.tables.messages)}`, query: {}, body: { records: [{ id, fields: { 'Retry Requested': true } }] } });
    const customers = () => tw.sent.filter((m) => m.to !== TW.monitoring.operatorPhone).length;   // the operator may get an alert text
    const n = customers();
    expect(monitor()).toMatchObject({ retried: 0 });
    expect(customers()).toBe(n);
    expect(tlog().find((x) => x.id === row.id)).toMatchObject({ 'Retry Requested': false, Reason: 'not retried: the person unsubscribed from this number (Twilio 21610)' });
    expect(tlog().find((x) => x.id === sent.id)).toMatchObject({ 'Retry Requested': false, Reason: 'not retried: the message is Sent' });
  });

  it('a message stuck in Sending (a run that stopped) becomes Unknown and is raised; a failed workflow run (Error Trigger) is raised once', () => {
    tat.insert('messages', { 'Log Ref': 'LM-STUCK', Workflow: 'Review Request', Purpose: 'Review', Status: 'Sending', 'Dedupe Key': 'review:stuck', To: '0400000109', Channel: 'SMS', 'Attempted At': new Date(Date.now() - 3600_000).toISOString() });
    expect(monitor()).toMatchObject({ stuck_sending: 1 });
    expect(tlog().find((x) => x['Log Ref'] === 'LM-STUCK')).toMatchObject({ Status: 'Unknown', 'Error Code': 'stuck' });
    const stuck = tat.all('alerts').find((a) => a.fields.Kind === 'Delivery Unknown' && a.fields['Record Ref'] === 'LM-STUCK');
    expect(String(stuck?.fields.Detail)).toContain('has no confirmed result: no result recorded 15 minutes after sending started');   // found in the cloud run: the reason was empty
    const failure = { execution: { id: '9001', url: `${TW.n8n.baseUrl}/workflow/x/executions/9001`, lastNodeExecuted: 'Create Job', error: { message: 'create job: Airtable HTTP 503 down' }, mode: 'webhook' },
      workflow: { id: 'wfLead', name: '[Lite] Instant Lead Follow-Up' } };
    runError(twf.monitor, http, failure, { vars: VARS });
    runError(twf.monitor, http, failure, { vars: VARS });
    const a = tat.all('alerts').filter((x) => x.fields.Kind === 'Workflow Failed');
    expect(a.map((x) => x.fields)).toEqual([expect.objectContaining({ Workflow: '[Lite] Instant Lead Follow-Up', Execution: failure.execution.url, Status: 'Open',
      Detail: 'Stopped at "Create Job": create job: Airtable HTTP 503 down' })]);
  });
});

// ---- Twilio trial account on n8n Starter (no Variables): the set-up of the live test -------------------------------
// A trial may send only To, a Twilio template key as Body, and StatusCallback; Twilio picks the trial sender and accepts
// verified recipients only. n8n Starter has no Variables, so webhooks use n8n's own Basic Auth (or a relay's header).
const TRIAL = structuredClone(TW);
Object.assign(TRIAL.messaging.twilio!, { from: null, trialTemplate: 'sms_appointment_reminders', credentialType: 'twilioApi',
  credential: { id: 'ZZExampleTwiApi1', name: 'ZZ example Twilio account' }, inboundAuth: 'basic-auth', signatureVariable: undefined,
  inboundCredential: { id: 'ZZExampleHook001', name: 'ZZ example reply webhook login' }, statusCallbacks: true,
  allowedRecipients: ['+61400000201', '+61400000202', '+61491570156'] });
const VERIFIED = ['+61400000201', '+61400000202'];

describe('Twilio trial account on n8n Starter: template messages, n8n credentials, no Variables', () => {
  let x: Wfs; let xt: FakeTwilio; let xa: FakeAirtable; let xhttp: (r: HttpReq) => { statusCode: number; body: unknown };
  const xlog = () => xa.all('messages').map((m): R & { id: string } => ({ ...m.fields, id: m.id }));
  const xpost = (body: unknown) => runWebhook(x['lead-follow-up'], xhttp, body).response!;   // no vars: Starter has none
  const xsms = (params: Record<string, string>, status = false) => runWebhook(x['inbound-replies'], xhttp, params, { query: status ? { event: 'status' } : {} }).response!;
  const ack = (n: string) => xlog().find((m) => String(m['Dedupe Key']).startsWith(`lead-ack:0400000${n}:${today()}:`))!;
  beforeAll(async () => {
    x = await buildAll(TRIAL, 'trial');
    xa = new FakeAirtable(TRIAL.airtable.baseId, TRIAL.airtable.tables); seed(xa);
    xt = new FakeTwilio(TRIAL.messaging.twilio!.accountSid, 'zz-test-auth-token', { trial: { verified: VERIFIED } }); xhttp = route(xt, xa.http);
  }, 60_000);

  it('the build calls Twilio with the n8n Twilio credential, protects the reply webhook with n8n Basic Auth, and no node reads $vars', () => {
    for (const w of WORKFLOWS) {
      const j = imports('trial', w);
      for (const n of j.nodes.filter((y) => y.type === 'n8n-nodes-base.httpRequest' && String((y.parameters as R).url).includes('api.twilio.com'))) {
        expect(n.parameters, `${w}: ${String(n.name)}`).toMatchObject({ authentication: 'predefinedCredentialType', nodeCredentialType: 'twilioApi' });
        expect(n.credentials, `${w}: ${String(n.name)}`).toEqual({ twilioApi: TRIAL.messaging.twilio!.credential });
      }
      for (const n of j.nodes.filter((y) => y.type === 'n8n-nodes-base.code')) expect(String((n.parameters as R).jsCode), `${w}: ${String(n.name)}`).not.toContain('$vars');
    }
    const hook = imports('trial', 'inbound-replies').nodes.find((n) => n.name === 'Reply Webhook')!;
    expect(hook.parameters).toMatchObject({ authentication: 'basicAuth' });
    expect(hook.credentials).toEqual({ httpBasicAuth: TRIAL.messaging.twilio!.inboundCredential });
  });

  it('a lead gets one SMS as Twilio\'s template (no From, no custom text) with a StatusCallback URL that carries no password; the log keeps the real wording and says why', () => {
    expect(xpost(lead())).toMatchObject({ status: 200, body: { stage: 'Contacted', acknowledgement: { status: 'Sent', channel: 'SMS' } } });
    expect(xt.sent).toHaveLength(1);
    const call = xt.calls.find((c) => c.method === 'POST')!;
    expect(call.body).toEqual({ To: '+61400000201', Body: 'sms_appointment_reminders', StatusCallback: `${TRIAL.n8n.baseUrl}/webhook/${TRIAL.replies.webhookPath}?event=status` });
    expect(call.credentials).toEqual({ twilioApi: TRIAL.messaging.twilio!.credential });
    expect(ack('201')).toMatchObject({ Status: 'Sent', 'Provider Message ID': xt.sent[0]!.sid, Body: expect.stringMatching(/^Hi Emma, thanks for contacting ZZ Example Plumbing/) as unknown,
      Reason: 'Twilio trial: sent as the Twilio template sms_appointment_reminders (a trial account cannot send this text)' });
  });

  it('an allowlisted number that is not a verified trial recipient is refused by Twilio: nothing sent, logged Failed with a plain reason', () => {
    expect(xpost(lead({ name: 'ZZ Lite Demo Fiction Test', first_name: 'Sam', phone: '0491 570 156', email: 'fiction@example.test' })))
      .toMatchObject({ body: { stage: 'New Lead', acknowledgement: { status: 'Failed', reason: 'trial account: the number is not a verified recipient (not sent)' } } });
    expect(xlog().find((m) => String(m['Dedupe Key']).startsWith('lead-ack:0491570156'))).toMatchObject({ Status: 'Failed', 'Error Code': '572002' });
    expect(xt.sent).toHaveLength(1);
  });

  it('a retry never resends a message that Twilio already sent as its template text (the log holds Lite\'s wording, Twilio holds the template)', () => {
    xt.rules.set('+61400000202', 'timeout-after-send');
    expect(xpost(lead({ name: 'ZZ Lite Demo Chloe Hart', first_name: 'Chloe', phone: '0400 000 202', email: 'chloe.hart@example.test' })))
      .toMatchObject({ body: { acknowledgement: { status: 'Unknown' } } });
    expect(xt.sent.filter((m) => m.to === '+61400000202')).toHaveLength(1);
    const row = ack('202');
    xa.http({ method: 'PATCH', url: `https://api.airtable.com/v0/${TRIAL.airtable.baseId}/${encodeURIComponent(TRIAL.airtable.tables.messages)}`, query: {}, body: { records: [{ id: row.id, fields: { 'Retry Requested': true } }] } });
    expect(runNow(x.monitor, xhttp).summary).toMatchObject({ retry_held: 1, retried: 0 });
    expect(xt.sent.filter((m) => m.to === '+61400000202')).toHaveLength(1);
  });

  it('with Basic Auth on the webhook, a STOP reply and a delivery receipt are processed without any Variable; a request for another account changes nothing', () => {
    const sid = String(ack('201')['Provider Message ID']);
    expect(xsms(xt.statusCallback(sid, 'delivered'), true)).toMatchObject({ status: 200 });
    expect(ack('201').Status).toBe('Delivered');
    const stop = xt.inbound('+61400000201', '+61491570006', 'STOP');
    expect(xsms({ ...stop, AccountSid: 'AC11111111111111111111111111111111' })).toMatchObject({ status: 403, body: 'request is not for this Twilio account' });
    expect(xsms(stop)).toEqual({ status: 200, body: '<?xml version="1.0" encoding="UTF-8"?><Response></Response>' });
    expect(xa.all('contacts').find((c) => c.fields['Phone Normalized'] === '0400000201')!.fields).toMatchObject({ 'Opted Out': true });
  });

  it('a relay that checks Twilio\'s signature can sit in front: the reply webhook then requires the n8n Header Auth credential, and receipts go to the relay', async () => {
    const relay = structuredClone(TRIAL);
    const fn = 'https://lite-relay-0000.twil.io/reply?event=status';
    Object.assign(relay.messaging.twilio!, { inboundAuth: 'header-auth', inboundCredential: { id: 'ZZExampleRelay01', name: 'ZZ reply relay key' }, statusCallbackUrl: fn });
    expect(configProblems(relay)).toEqual([]);
    expect(configProblems({ ...relay, messaging: { ...relay.messaging, twilio: { ...relay.messaging.twilio!, statusCallbackUrl: 'https://user:pw@lite-relay.twil.io/reply?event=status' } } }).join())
      .toMatch(/statusCallbackUrl must be an https URL ending in \?event=status, with no credentials in it/);
    await buildAll(relay, 'relay');
    const hook = imports('relay', 'inbound-replies').nodes.find((n) => n.name === 'Reply Webhook')!;
    expect(hook.parameters).toMatchObject({ authentication: 'headerAuth' });
    expect(hook.credentials).toEqual({ httpHeaderAuth: relay.messaging.twilio!.inboundCredential });
    const send = imports('relay', 'lead-follow-up').nodes.find((n) => n.name === 'Send SMS (Twilio)')!;
    expect(((send.parameters as R).bodyParameters as { parameters: { name: string; value: string }[] }).parameters).toContainEqual({ name: 'StatusCallback', value: fn });
  }, 60_000);

  it('the relay (lite/twilio/reply-relay.js) forwards Twilio\'s parameters to n8n with the secret header and answers empty TwiML; if n8n refuses, it tells Twilio (502)', async () => {
    const src = readFileSync('lite/twilio/reply-relay.js', 'utf8');
    const posts: { url: string; init: RequestInit }[] = [];
    let answer = 200;
    class TwilioResponse { status = 200; body: unknown = null; setStatusCode(s: number) { this.status = s; } setBody(b: unknown) { this.body = b; } }
    class MessagingResponse { toString() { return '<?xml version="1.0" encoding="UTF-8"?><Response/>'; } }
    const mod = { exports: {} as { handler?: (c: R, e: R, cb: (err: unknown, r: unknown) => void) => Promise<void> } };
    runInNewContext(src, { exports: mod.exports, module: mod, URLSearchParams, Object, String,
      fetch: (url: string, init: RequestInit) => { posts.push({ url, init }); return Promise.resolve({ ok: answer >= 200 && answer < 300 }); },
      Twilio: { Response: TwilioResponse, twiml: { MessagingResponse } } });
    const ctx = { N8N_REPLY_URL: 'https://zz-example.app.n8n.cloud/webhook/zz-plumbing/sms', RELAY_HEADER_NAME: 'X-Lite-Relay-Key', RELAY_SECRET: 'zz-relay-secret' };
    const call = (e: R) => new Promise<unknown>((ok) => { void mod.exports.handler!(ctx, e, (_err, r) => { ok(r); }); });
    const sms = { AccountSid: 'AC00000000000000000000000000000000', From: '+61491570156', Body: 'STOP', request: { headers: { 'x-twilio-signature': 'abc' } } };
    expect(await call(sms)).toBeInstanceOf(MessagingResponse);
    expect(posts[0]!.url).toBe(ctx.N8N_REPLY_URL);
    expect(posts[0]!.init.headers).toMatchObject({ 'X-Lite-Relay-Key': 'zz-relay-secret', 'content-type': 'application/x-www-form-urlencoded' });
    expect(Object.fromEntries(new URLSearchParams(posts[0]!.init.body as string))).toEqual({ AccountSid: sms.AccountSid, From: sms.From, Body: 'STOP' });
    expect(await call({ AccountSid: sms.AccountSid, MessageSid: 'SM' + '0'.repeat(32), MessageStatus: 'delivered', event: 'status' })).toBe('');
    expect(posts[1]!.url).toBe(`${ctx.N8N_REPLY_URL}?event=status`);
    answer = 401;
    expect(await call(sms)).toMatchObject({ status: 502 });
  });
});

describe('H. a new client is installed from its config alone (no workflow source edits)', () => {
  let x: Wfs;
  beforeAll(async () => { x = await buildAll(base, 'example'); }, 60_000);

  it('the example plumbing client builds from lite/config/example-plumbing-twilio.json: its base, tables, Twilio account, paths, timezone and error workflow; nothing of the demo client', () => {
    for (const w of WORKFLOWS) {
      const j = imports('example', w);
      const text = JSON.stringify(j);
      expect(j.active, w).toBe(false);
      expect(j.settings, w).toMatchObject({ timezone: 'Australia/Sydney', ...(w === 'monitor' ? {} : { errorWorkflow: 'ZZExampleMonitr1' }) });
      if (w === 'monitor') expect(j.settings).not.toHaveProperty('errorWorkflow');
      expect(text, w).not.toMatch(/Harbourside|Lite%20Contacts|appMc8V0Wm29tEeHQ|roofops-lite/);
      for (const n of j.nodes.filter((y) => y.type === 'n8n-nodes-base.httpRequest')) {
        const twilio = ['Send SMS (Twilio)', 'Alert Operator', 'Check Delivery'].includes(String(n.name));
        expect(n.credentials, `${w} ${String(n.name)}`).toEqual(twilio ? { httpBasicAuth: base.messaging.twilio!.credential } : { airtableTokenApi: base.airtable.credential });
        if (twilio && n.name !== 'Check Delivery') expect(String((n.parameters as R).url)).toBe(`https://api.twilio.com/2010-04-01/Accounts/${base.messaging.twilio!.accountSid}/Messages.json`);
      }
    }
    expect(JSON.stringify(imports('example', 'lead-follow-up'))).toContain('Plumbing%20Contacts');
    expect(imports('example', 'inbound-replies').nodes.find((n) => n.type === 'n8n-nodes-base.webhook')!.parameters).toMatchObject({ path: 'zz-plumbing/sms' });
    const form = readFileSync(join(OUT, 'example', 'lead-form.html'), 'utf8');
    expect(form).toContain('https://zz-example.app.n8n.cloud/webhook/zz-plumbing/lead');
    for (const s of ['ZZ Example Plumbing (test client)', 'Blocked drain', base.consent.wording.marketing]) expect(form).toContain(s);
    expect(form).toMatch(/name="website"/);                                             // the honeypot
  });

  it('the tables are created under the client\'s names (setup), and the workflows run on them unchanged', async () => {
    const { apply } = await import('../lite/airtable/setup.js');
    const calls: { method: string; path: string; body?: string }[] = [];
    let n = 0;
    const meta = (path: string, init: { method: string; body?: string }) => {
      calls.push({ method: init.method, path, ...(init.body ? { body: init.body } : {}) });
      if (init.method === 'GET') return Promise.resolve({ status: 200, json: { tables: [] } });
      return Promise.resolve({ status: 200, json: { id: `tblZZ${String(++n).padStart(12, '0')}`, options: { inverseLinkFieldId: `fldZZ${String(n).padStart(12, '0')}` } } });
    };
    await apply(base.airtable.baseId, meta, () => undefined, base.airtable.tables);
    const created = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/tables')).map((c) => (JSON.parse(c.body!) as { name: string }).name);
    expect(created).toEqual(['Plumbing Contacts', 'Plumbing Sites', 'Plumbing Jobs', 'Plumbing Quotes', 'Plumbing Messages', 'Plumbing Alerts']);
    expect(calls.filter((c) => c.method === 'PATCH').map((c) => JSON.parse(c.body!) as unknown)).toEqual([{ name: 'Lite Jobs' }]);   // the back-link the workflows read
    const a = new FakeAirtable(base.airtable.baseId, base.airtable.tables); seed(a);
    const t = new FakeTwilio(base.messaging.twilio!.accountSid);
    const r = runWebhook(x['lead-follow-up'], route(t, a.http), lead({ phone: '0491 570 156', name: 'ZZ Lite Demo New Client Lead', service: 'blocked drain' })).response!;
    expect(r).toMatchObject({ status: 200, body: { stage: 'Contacted', acknowledgement: { status: 'Sent' } } });
    expect(t.sent.map((m) => [m.to, m.from])).toEqual([['+61491570156', '+61491570006']]);
    expect(t.sent[0]!.body).toMatch(/^Hi Emma, thanks for contacting ZZ Example Plumbing \(test client\) about Blocked drain\. A plumber will call you today\./);
    expect(a.requests.every((q) => q.url.startsWith(`https://api.airtable.com/v0/${base.airtable.baseId}/Plumbing%20`))).toBe(true);
  });

  it('no credential value, token or secret is in any generated file (only credential ids and names)', () => {
    for (const dir of ['demo', 'example', 'twilio']) for (const w of WORKFLOWS) {
      const s = readFileSync(join(OUT, dir, `${w}.json`), 'utf8') + readFileSync(join(OUT, dir, `${w}.sdk.ts`), 'utf8');
      expect(s, `${dir}/${w}`).not.toMatch(/zz-test-auth-token|\bpat[A-Za-z0-9]{14}\.[a-f0-9]{20,}|\bSK[0-9a-f]{32}\b|Bearer [A-Za-z0-9]/);
    }
  });
});

describe('Airtable setup (lite/airtable/setup.ts), against a scripted Meta API', () => {
  it('dry run: six tables first, then link fields; the "Lite Jobs" back-link is left to Airtable', async () => {
    const { plan } = await import('../lite/airtable/setup.js');
    const p = plan('appZZZZZZZZZZZZZZ');
    expect(p.slice(0, 6).map((c) => (c.body as { name: string }).name)).toEqual(['Lite Contacts', 'Lite Properties', 'Lite Jobs', 'Lite Quotes', 'Lite Message Log', 'Lite Alerts']);
    expect(p.slice(6).map((c) => c.note)).toEqual(['link Lite Properties.Contact -> Lite Contacts', 'link Lite Jobs.Contact -> Lite Contacts', 'link Lite Jobs.Property -> Lite Properties',
      'link Lite Quotes.Job -> Lite Jobs', 'link Lite Message Log.Job -> Lite Jobs', 'link Lite Message Log.Contact -> Lite Contacts']);
    const log = (p[4]!.body as { fields: { name: string; options?: { choices?: { name: string }[] } }[] }).fields;
    expect(log.find((f) => f.name === 'Status')!.options!.choices!.map((c) => c.name)).toEqual(['Simulated Sent', 'Sending', 'Sent', 'Delivered', 'Skipped', 'Failed', 'Unknown', 'Received', 'Opt-Out']);
  });

  it('apply creates only (refuses when a Lite table exists, before any write); verify reports what is missing', async () => {
    const { apply, verify } = await import('../lite/airtable/setup.js');
    const calls: string[] = [];
    let n = 0;
    const fake = (existing: string[]) => (path: string, init: { method: string }) => {
      calls.push(`${init.method} ${path}`);
      if (init.method === 'GET') return Promise.resolve({ status: 200, json: { tables: existing.map((name) => ({ id: 'tblX', name, fields: [] })) } });
      return Promise.resolve({ status: 200, json: { id: `tblZZZZZZZZZZZZ${String(++n).padStart(2, '0')}` } });
    };
    await expect(apply('appZZZZZZZZZZZZZZ', fake(['Quotes', 'Lite Jobs']), () => undefined)).rejects.toThrow(/Lite Jobs already exist[\s\S]*Nothing was changed/);
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
    const made = await apply('appZZZZZZZZZZZZZZ', fake(['Customers', 'Quotes']), () => undefined);
    expect(Object.keys(made)).toEqual(['contacts', 'properties', 'jobs', 'quotes', 'messages', 'alerts']);
    expect(calls.filter((c) => c.startsWith('POST'))).toHaveLength(12);
    expect(calls.some((c) => /DELETE|PATCH/.test(c))).toBe(false);
    expect((await verify('appZZZZZZZZZZZZZZ', fake(['Customers']))).slice(0, 2)).toEqual(['missing table Lite Contacts', 'missing table Lite Properties']);
  });

  it('upgrade (a base from the first Lite version): only adds the missing table and fields, never changes one; lists the select options to add by hand', async () => {
    const { upgrade, SCHEMA } = await import('../lite/airtable/setup.js');
    const NEW: Record<string, string[]> = { contacts: ['Review Opt-In', 'Consent Source', 'Consent Recorded At', 'Consent Wording'],
      messages: ['Purpose', 'Provider Message ID', 'Error Code', 'Attempts', 'Retry Requested', 'Retry Of', 'On Success'] };
    const old = SCHEMA.filter((t) => t.key !== 'alerts').map((t, i) => ({ id: `tblOLD0000000000${i}`, name: t.name, fields: t.fields.filter((f) => !(NEW[t.key] ?? []).includes(f.name))
      .map((f) => ({ name: f.name, type: f.type, options: f.options ? { choices: (t.key === 'messages' && f.name === 'Status' ? ['Simulated Sent', 'Skipped', 'Failed', 'Received', 'Opt-Out'] : f.options).map((name) => ({ name })) } : undefined })) }));
    const calls: { method: string; path: string; body?: string }[] = [];
    const meta = (path: string, init: { method: string; body?: string }) => {
      calls.push({ method: init.method, path, ...(init.body ? { body: init.body } : {}) });
      return Promise.resolve(init.method === 'GET' ? { status: 200, json: { tables: old } } : { status: 200, json: { id: 'tblNEWALERTS00001' } });
    };
    const r = await upgrade('appZZZZZZZZZZZZZZ', meta, () => undefined);
    expect(r.created).toEqual(['table Lite Alerts', ...NEW.contacts!.map((f) => `Lite Contacts.${f}`), ...NEW.messages!.map((f) => `Lite Message Log.${f}`)]);
    expect(r.manual).toEqual(['Sending', 'Sent', 'Delivered', 'Unknown'].map((o) => `Lite Message Log.Status: add the option "${o}"`));
    expect(calls.every((c) => c.method === 'GET' || c.method === 'POST')).toBe(true);
  });
});

describe('demo data for real Airtable (lite/airtable/seed-demo.ts), against the schema-enforcing Airtable', () => {
  it('creates contacts, properties, jobs and quotes in link order with real ids; refuses a second load before writing', async () => {
    const { seedDemo } = await import('../lite/airtable/seed-demo.js');
    const target = new FakeAirtable(config.airtable.baseId, config.airtable.tables);
    const fetchJson = (path: string, init: { method: string; body?: string }) => {
      const u = new URL(`https://api.airtable.com${path}`);
      const r = target.http({ method: init.method, url: `${u.origin}${u.pathname}`, query: Object.fromEntries(u.searchParams), ...(init.body ? { body: JSON.parse(init.body) as unknown } : {}) });
      return Promise.resolve({ status: r.statusCode, json: r.body });
    };
    expect(await seedDemo(config.airtable.baseId, config.airtable.tables, fetchJson, () => undefined)).toEqual({ contacts: 14, properties: 15, jobs: 15, quotes: 2 });
    expect(target.all('jobs').every((j) => target.get('contacts', (j.fields.Contact as string[])[0]!))).toBe(true);
    const n = target.requests.filter((r) => r.method === 'POST').length;
    await expect(seedDemo(config.airtable.baseId, config.airtable.tables, fetchJson, () => undefined)).rejects.toThrow(/already holds Demo Data/);
    expect(target.requests.filter((r) => r.method === 'POST').length).toBe(n);
    expect(runNow(wf['review-requests'], target.http).summary).toMatchObject({ sent: 2, skipped: 3, not_due_yet: 1 });
  });
});

describe('webhook protection', () => {
  it('lead webhook: with webhookAuth set it requires that Header Auth credential; Twilio replies: Basic Auth mode uses its credential and no signature secret', async () => {
    const secured = structuredClone(config); secured.webhookAuth = { id: 'HeaderAuthZZZ001', name: 'ZZ Lite webhook key' };
    await buildAll(secured, 'auth');
    for (const w of ['lead-follow-up', 'inbound-replies']) {
      const hook = imports('auth', w).nodes.find((n) => n.type === 'n8n-nodes-base.webhook')!;
      expect(hook.parameters, w).toMatchObject({ authentication: 'headerAuth' });
      expect(hook.credentials, w).toEqual({ httpHeaderAuth: secured.webhookAuth });
    }
    expect(imports('demo', 'lead-follow-up').nodes.find((n) => n.type === 'n8n-nodes-base.webhook')!.parameters).not.toHaveProperty('authentication');
    const basic = structuredClone(base); basic.messaging.twilio!.inboundAuth = 'basic-auth'; basic.messaging.twilio!.inboundCredential = { id: 'BasicAuthZZZZ001', name: 'ZZ Twilio webhook login' };
    await buildAll(basic, 'basic');
    const hook = imports('basic', 'inbound-replies').nodes.find((n) => n.type === 'n8n-nodes-base.webhook')!;
    expect(hook).toMatchObject({ parameters: { authentication: 'basicAuth' }, credentials: { httpBasicAuth: basic.messaging.twilio!.inboundCredential } });
    expect(JSON.stringify(imports('basic', 'lead-follow-up'))).not.toContain('StatusCallback');   // receipts are set in the Twilio console (with the login)
    const bad = structuredClone(config); bad.webhookAuth = { id: 'x', name: '' };
    expect(configProblems(bad).join()).toMatch(/webhookAuth/);
  });

  it('a workflow whose webhook needs a login saves no production executions: n8n keeps the request headers, login included, in saved executions', () => {
    const NO_SAVE = { saveDataSuccessExecution: 'none', saveDataErrorExecution: 'none' };
    for (const w of ['lead-follow-up', 'inbound-replies']) expect(imports('auth', w).settings, w).toMatchObject(NO_SAVE);
    expect(imports('basic', 'inbound-replies').settings).toMatchObject(NO_SAVE);
    expect(imports('basic', 'lead-follow-up').settings).not.toHaveProperty('saveDataSuccessExecution');
    for (const w of WORKFLOWS) expect(imports('demo', w).settings, w).not.toHaveProperty('saveDataSuccessExecution');
  });
});

// ---- Factory review (2026-10-21): eleven reproduced runtime defects, each written to fail before its fix --------------
describe('Factory review: the eleven reproduced defects stay fixed', () => {
  beforeAll(async () => { if (!(twf as Wfs | undefined)) twf = await buildAll(TW, 'twilio'); }, 60_000);   // also when run on its own (-t)
  const FROM = () => TW.messaging.twilio!.from!;
  const tpatch = (table: 'messages' | 'jobs' | 'contacts', id: string, fields: R) => tat.http({ method: 'PATCH',
    url: `https://api.airtable.com/v0/${TW.airtable.baseId}/${encodeURIComponent(TW.airtable.tables[table])}`, query: {}, body: { records: [{ id, fields }] } });
  const person = (n: string, o: R = {}) => lead({ name: `ZZ Lite Demo Test ${n}`, first_name: 'Sam', phone: `0400 000 ${n}`, email: `test${n}@example.test`, ...o });
  const ackOf = (n: string) => tlog().find((x) => String(x['Dedupe Key']).startsWith(`lead-ack:0400000${n}:${today()}:`))!;
  const to = (n: string) => tw.sent.filter((m) => m.to === `+61400000${n}`);
  const jobOf = (row: R) => tat.get('jobs', (row.Job as string[])[0]!)!.fields;

  it('1 (P1). a retry is never sent once the consent it needs has been withdrawn: SMS consent for an acknowledgement, review permission for a review request', () => {
    tfresh();
    tw.rules.set('+61400000301', 'invalid');
    tpost(person('301'));
    const row = ackOf('301');
    expect(row).toMatchObject({ Status: 'Failed' });
    tw.rules.delete('+61400000301');
    tpatch('contacts', (row.Contact as string[])[0]!, { 'Consent SMS': false });
    tpatch('messages', row.id, { 'Retry Requested': true });
    expect(monitor()).toMatchObject({ retried: 0 });
    expect(to('301')).toHaveLength(0);
    expect(tlog().find((x) => x.id === row.id)).toMatchObject({ 'Retry Requested': false, Reason: 'not retried: no SMS consent' });
    tw.rules.set('+61400000101', 'invalid');
    runNow(twf['review-requests'], http);
    const rv = tlog().find((x) => x.Workflow === 'Review Request' && x.Status === 'Failed')!;
    tw.rules.delete('+61400000101');
    tpatch('contacts', tids.contacts.olivia!, { 'Review Opt-In': false, 'Marketing Opt-In': false });
    tpatch('messages', rv.id, { 'Retry Requested': true });
    expect(monitor()).toMatchObject({ retried: 0 });
    expect(to('101')).toHaveLength(0);
    expect(tlog().find((x) => x.id === rv.id)).toMatchObject({ Reason: 'not retried: no permission for review requests' });
  });

  it('2 (P1). service consent on a form never makes marketing usable: an old unrecorded marketing tick stays unusable, and earlier evidence is kept, not overwritten', () => {
    tfresh();
    tpost(lead({ name: 'ZZ Lite Demo Zoe Park', first_name: 'Zoe', phone: '0400 000 113', email: 'zoe.park@example.test', consent_sms: true, consent_email: true, marketing_opt_in: false }));
    expect(tat.get('contacts', tids.contacts.zoe!)!.fields).toMatchObject({ 'Consent Email': true, 'Marketing Opt-In': true });   // the old tick is left as it was
    expect(to('113')).toHaveLength(1);                                                   // the acknowledgement
    runNow(twf['lead-reactivation'], http);
    expect(to('113')).toHaveLength(1);                                                   // no marketing follow-up
    tpost(lead({ name: 'ZZ Lite Demo Sophie Turner', first_name: 'Sophie', phone: '0400 000 107', email: '', consent_sms: true, consent_reviews: true }));
    const sophie = tat.get('contacts', tids.contacts.sophie!)!.fields;
    expect(String(sophie['Consent Wording'])).toMatch(/^service\n/);                     // the earlier record is kept
    expect(String(sophie['Consent Wording'])).toContain(`${TW.consent.wording.reviews} [reviews]`);
    expect(String(sophie['Consent Source'])).toMatch(/^Synthetic demo fixture \(website form\) \(recorded [^)]+\); Website form/);   // with its own date
    // Website-form evidence counts for marketing when it says so ([marketing], even under wording the business has since
    // changed), and only then: a form that gave service consent alone does not.
    const quiet = (n: string, wording: string) => {
      const c = tat.insert('contacts', { Name: `ZZ Lite Demo Form ${n}`, Phone: `0400 000 ${n}`, 'Phone Normalized': `0400000${n}`, 'Consent SMS': true, 'Marketing Opt-In': true,
        'Consent Source': 'Website form (https://example.test/contact)', 'Consent Recorded At': daysAgo(200), 'Consent Wording': wording, 'Demo Data': true });
      tat.insert('jobs', { 'Job Ref': `LJ-DEMO-F${n}`, Contact: [c.id], Stage: 'Quoted', 'Lead Received At': daysAgo(200), 'Last Activity At': daysAgo(190), 'Demo Data': true });
    };
    quiet('304', 'Contact me about this enquiry. [SMS]\nOld wording: send me specials. [marketing]');
    quiet('305', 'Contact me about this enquiry. [SMS]');
    runNow(twf['lead-reactivation'], http);
    expect(to('304')).toHaveLength(1);
    expect(to('305')).toHaveLength(0);
  });

  it('3 (P1). STOP opts out every contact with that number, so a duplicate record cannot be messaged', () => {
    tfresh();
    const dup = tat.insert('contacts', { Name: 'ZZ Lite Demo Daniel Brooks (duplicate)', 'First Name': 'Daniel', Phone: '0400 000 106', 'Phone Normalized': '0400000106', 'Consent SMS': true,
      'Marketing Opt-In': true, 'Consent Source': 'Synthetic demo fixture (website form)', 'Consent Recorded At': daysAgo(130), 'Consent Wording': 'service, marketing', 'Demo Data': true });
    tat.insert('jobs', { 'Job Ref': 'LJ-DEMO-DUP', Contact: [dup.id], Stage: 'Quoted', 'Lead Received At': daysAgo(150), 'Last Activity At': daysAgo(140), 'Demo Data': true });
    sms(tw.inbound('+61400000106', FROM(), 'STOP'));
    expect(tat.get('contacts', tids.contacts.daniel!)!.fields['Opted Out']).toBe(true);
    expect(tat.get('contacts', dup.id)!.fields['Opted Out']).toBe(true);
    runNow(twf['lead-reactivation'], http);
    expect(to('106')).toHaveLength(0);
  });

  it('4 (P1). after a phone change STOP still works: from the new number (Phone Normalized not updated) and from the old number Lite messaged', () => {
    tfresh();
    tpatch('contacts', tids.contacts.daniel!, { Phone: '0400 000 202' });              // edited in the Interface; Phone Normalized keeps the old number
    sms(tw.inbound('+61400000202', FROM(), 'STOP'));
    expect(tat.get('contacts', tids.contacts.daniel!)!.fields['Opted Out']).toBe(true);
    tfresh();
    runNow(twf['lead-reactivation'], http);
    expect(to('106')).toHaveLength(1);                                                   // Daniel was messaged at 0400 000 106
    tpatch('contacts', tids.contacts.daniel!, { Phone: '0400 000 202', 'Phone Normalized': '0400000202' });
    sms(tw.inbound('+61400000106', FROM(), 'STOP'));                                     // and replies STOP to that message
    expect(tat.get('contacts', tids.contacts.daniel!)!.fields['Opted Out']).toBe(true);
  });

  it('5 (P1). a send that timed out while Twilio still had it queued is seen by the retry check and not sent again', () => {
    tfresh();
    tw.rules.set('+61400000303', 'timeout-queued');
    expect(tpost(person('303'))).toMatchObject({ body: { acknowledgement: { status: 'Unknown' } } });
    expect(to('303')).toHaveLength(1);
    tw.rules.delete('+61400000303');
    tpatch('messages', ackOf('303').id, { 'Retry Requested': true });
    expect(monitor()).toMatchObject({ retry_held: 1, retried: 0 });
    expect(to('303')).toHaveLength(1);
  });

  it('6 (P1). reactivation counts earlier follow-ups from any month: an unresolved attempt holds the job, a sent one keeps its cooldown', () => {
    tfresh();
    const period = daysAgo(40).slice(0, 7);
    tat.insert('messages', { 'Log Ref': 'RA-OLD-UNKNOWN', Workflow: 'Reactivation', Purpose: 'Marketing', Channel: 'SMS', To: '0400000106', Status: 'Unknown',
      'Dedupe Key': `reactivation:${tids.jobs.A1!}:${period}`, Job: [tids.jobs.A1!], Contact: [tids.contacts.daniel!], 'Attempted At': daysAgo(40), 'Demo Data': true });
    tat.insert('messages', { 'Log Ref': 'RA-OLD-SENT', Workflow: 'Reactivation', Purpose: 'Marketing', Channel: 'SMS', To: '0400000109', Status: 'Sent',
      'Dedupe Key': `reactivation:${tids.jobs.A4!}:${period}`, Job: [tids.jobs.A4!], Contact: [tids.contacts.ava!], 'Attempted At': daysAgo(40), 'Demo Data': true });
    tpatch('jobs', tids.jobs.A4!, { 'Reactivation Sent At': null });                     // its CRM update never landed
    expect(runNow(twf['lead-reactivation'], http).summary).toMatchObject({ exclusion_reasons: expect.objectContaining({ 'earlier attempt awaits a retry decision': 1, 'followed up within the cooldown': 1 }) as unknown });
    expect(to('106')).toHaveLength(0);
    expect(to('109')).toHaveLength(0);
  });

  it('7 (P1). a delivery receipt that arrives before Lite has recorded the message is not dropped: it is raised as an alert (and, per release gate FIX 3, never applied by number alone)', () => {
    tfresh();
    tw.rules.set('+61400000303', 'timeout-after-send');
    tpost(person('303'));
    const unknown = ackOf('303');
    expect(unknown).toMatchObject({ Status: 'Unknown' });
    const sid = to('303')[0]!.sid;
    expect(sms(tw.statusCallback(sid, 'delivered'), { status: true })).toMatchObject({ status: 200 });
    expect(tlog().find((x) => x.id === unknown.id)).toMatchObject({ Status: 'Unknown' });   // it may be this one, but only its SID could prove it
    expect(tat.all('alerts').map((a) => a.fields).find((a) => a['Record Ref'] === sid)).toMatchObject({ Kind: 'Delivery Unknown', Status: 'Open' });
    tpost(person('201'));
    const sent = ackOf('201');
    const sid2 = String(sent['Provider Message ID']);
    tpatch('messages', sent.id, { Status: 'Sending', 'Provider Message ID': null });      // as if the receipt overtook the "Sent" write
    expect(sms(tw.statusCallback(sid2, 'undelivered', '30003'), { status: true })).toMatchObject({ status: 200 });
    expect(tat.all('alerts').map((a) => a.fields).find((a) => a['Record Ref'] === sid2)).toMatchObject({ Kind: 'Delivery Failed', Status: 'Open' });
  });

  it('8 (P2). reconciling or resending an old acknowledgement never moves a Paid job back to Contacted', () => {
    tfresh();
    tw.rules.set('+61400000303', 'timeout-after-send');
    tpost(person('303'));
    const row = ackOf('303');
    tpatch('jobs', (row.Job as string[])[0]!, { Stage: 'Paid', 'Invoice Status': 'Paid' });
    tpatch('messages', row.id, { 'Retry Requested': true });
    expect(monitor()).toMatchObject({ retry_held: 1 });
    expect(jobOf(row).Stage).toBe('Paid');
    tw.rules.set('+61400000304', 'invalid');                                             // refused by Twilio: proof it was not sent
    tpost(person('304'));
    const r4 = ackOf('304');
    tw.rules.delete('+61400000304');
    tpatch('jobs', (r4.Job as string[])[0]!, { Stage: 'Paid', 'Invoice Status': 'Paid' });
    tpatch('messages', r4.id, { 'Retry Requested': true });
    expect(monitor()).toMatchObject({ retried: 1, resent: 1 });
    expect(jobOf(r4).Stage).toBe('Paid');
  });

  it('9 (P2). a past customer\'s enquiry on the day of an earlier acknowledgement is never marked Lost: the same form again, hours after its job was paid, stays a New Lead without a second text (a different enquiry: release gate FIX 4)', () => {
    tfresh();
    tpost(lead());
    const first = ackOf('201');
    tat.get('messages', first.id)!.createdTime = new Date(Date.now() - 3 * 3600_000).toISOString();   // this morning
    tpatch('jobs', (first.Job as string[])[0]!, { Stage: 'Paid', 'Invoice Status': 'Paid' });
    expect(tpost(lead())).toMatchObject({ status: 200, body: { duplicate: false, stage: 'New Lead', acknowledgement: { status: 'Skipped' } } });
    const second = tlog().filter((x) => x['Dedupe Key'] === first['Dedupe Key']).find((x) => x.id !== first.id)!;
    expect(second).toMatchObject({ Status: 'Skipped', Reason: expect.stringMatching(/already sent this message earlier today$/) as unknown });
    expect(jobOf(second).Stage).toBe('New Lead');
    expect(to('201')).toHaveLength(1);
  });

  it("10 (P2). an apostrophe in an email address matches exactly that address, never a similar one", () => {
    fresh();
    at.insert('contacts', { Name: 'ZZ Lite Demo Ryan OBrien', Email: 'ryan.obrien@example.test', 'Consent Email': true, 'Demo Data': true });
    expect(post('lead-follow-up', lead({ name: "ZZ Lite Demo Ryan O'Brien", first_name: 'Ryan', phone: '', email: "ryan.o'brien@example.test" }))).toMatchObject({ status: 200, body: { new_contact: true } });
    expect(post('inbound-replies', { from: "Ryan.O'Brien@example.test", text: 'Thanks' })).toMatchObject({ body: { known_contact: true } });
    expect(messages('Inbound Reply').at(-1)!.Contact).toEqual([at.all('contacts').find((c) => c.fields.Email === "ryan.o'brien@example.test")!.id]);
  });

  it('11 (P2). consent given with a new phone number goes with that number: the acknowledgement goes to the new number only, and the existing record is not changed by a web form', () => {
    tfresh();
    expect(tpost(lead({ name: 'ZZ Lite Demo Olivia Chen', first_name: 'Olivia', phone: '0400 000 202', email: 'olivia.chen@example.test', consent_sms: true })))
      .toMatchObject({ body: { acknowledgement: { status: 'Sent' } } });
    expect(to('202')).toHaveLength(1);
    expect(to('101')).toHaveLength(0);
    expect(tat.get('contacts', tids.contacts.olivia!)!.fields.Phone).toBe('0400 000 101');
  });
});

// ---- Factory release gate (2026-10-21): four confirmed blockers, each written to fail before its fix ------------------
describe('Factory release gate: the four confirmed blockers stay fixed', () => {
  beforeAll(async () => { if (!(twf as Wfs | undefined)) twf = await buildAll(TW, 'twilio'); }, 60_000);
  const FROM = () => TW.messaging.twilio!.from!;
  const CONTACTS = encodeURIComponent(TW.airtable.tables.contacts);
  const tpatch = (table: 'messages' | 'jobs' | 'contacts', id: string, fields: R) => tat.http({ method: 'PATCH',
    url: `https://api.airtable.com/v0/${TW.airtable.baseId}/${encodeURIComponent(TW.airtable.tables[table])}`, query: {}, body: { records: [{ id, fields }] } });
  const person = (n: string, o: R = {}) => lead({ name: `ZZ Lite Demo Test ${n}`, first_name: 'Sam', phone: `0400 000 ${n}`, email: `test${n}@example.test`, ...o });
  const ackOf = (n: string) => tlog().find((x) => String(x['Dedupe Key']).startsWith(`lead-ack:0400000${n}:${today()}`))!;
  const to = (n: string) => tw.sent.filter((m) => m.to === `+61400000${n}`);
  const quietJob = (contact: string, ref: string) => tat.insert('jobs', { 'Job Ref': ref, Contact: [contact], Stage: 'Quoted', 'Lead Received At': daysAgo(200), 'Last Activity At': daysAgo(190), 'Demo Data': true });
  const signed = (params: Record<string, string>) => ({ vars: VARS, headers: { 'X-Twilio-Signature': tw.sign(hookUrl(false), params) } });

  it("FIX 1. Factory's case: a legacy import's marketing tick (\"Legacy CSV import\", no date) never becomes usable through a service-only form; staff evidence counts only for what it names", () => {
    tfresh();
    const legacy = (n: string, wording?: string) => {
      const c = tat.insert('contacts', { Name: `ZZ Lite Demo Legacy ${n}`, 'First Name': 'Lee', Phone: `0400 000 ${n}`, 'Phone Normalized': `0400000${n}`, 'Marketing Opt-In': true, 'Review Opt-In': true,
        'Consent Source': 'Legacy CSV import', ...(wording ? { 'Consent Wording': wording } : {}), 'Demo Data': true });
      quietJob(c.id, `LJ-DEMO-L${n}`);
      tat.insert('jobs', { 'Job Ref': `LJ-DEMO-LC${n}`, Contact: [c.id], Stage: 'Completed', 'Lead Received At': daysAgo(30), 'Last Activity At': daysAgo(5), 'Completed At': daysAgo(5), 'Demo Data': true });
      return c;
    };
    legacy('121');
    const named = legacy('122', `${TW.consent.wording.marketing} ${TW.consent.wording.reviews}`);   // names both purposes, but has no date
    for (const n of ['121', '122']) expect(tpost(lead({ name: `ZZ Lite Demo Legacy ${n}`, first_name: 'Lee', phone: `0400 000 ${n}`, email: '', consent_sms: true })))
      .toMatchObject({ body: { acknowledgement: { status: 'Sent' } } });                  // a service-only form: acknowledged
    runNow(twf['lead-reactivation'], http);
    runNow(twf['review-requests'], http);
    expect(to('121')).toHaveLength(1);                                                     // the acknowledgement only:
    expect(to('122')).toHaveLength(1);                                                     // no follow-up, no review request
    const f = tat.get('contacts', named.id)!.fields;
    expect(f).toMatchObject({ 'Marketing Opt-In': true, 'Consent Source': 'Website form (zz-plumbing/lead)' });   // the tick is left; the evidence is this form's alone
    expect(String(f.Notes)).toContain('Legacy CSV import');                                // the old record is kept, word for word, and not used
    expect(String(f.Notes)).toContain(TW.consent.wording.marketing);
    // Evidence recorded by staff (with a source and a date) counts only for the purpose it names.
    const staff = (n: string, wording: string) => quietJob(tat.insert('contacts', { Name: `ZZ Lite Demo Staff ${n}`, 'First Name': 'Kim', Phone: `0400 000 ${n}`, 'Phone Normalized': `0400000${n}`,
      'Consent SMS': true, 'Marketing Opt-In': true, 'Consent Source': 'Phone call with staff', 'Consent Recorded At': daysAgo(300), 'Consent Wording': wording, 'Demo Data': true }).id, `LJ-DEMO-S${n}`);
    staff('123', 'Agreed by phone to SMS about the job. [SMS]');
    staff('124', 'Agreed by phone to occasional offers. [marketing]');
    tpost(lead({ name: 'ZZ Lite Demo Staff 124', first_name: 'Kim', phone: '0400 000 124', email: 'staff124@example.test', consent_sms: true, consent_email: true }));   // a later service-only form
    expect(String(tat.all('contacts').find((c) => c.fields.Name === 'ZZ Lite Demo Staff 124')!.fields['Consent Source'])).toMatch(/^Phone call with staff \(recorded [^)]+\); Website form/);
    runNow(twf['lead-reactivation'], http);
    expect(to('123')).toHaveLength(0);                                                     // service consent does not cover marketing
    expect(to('124')).toHaveLength(2);                                                     // the acknowledgement and one follow-up: the phone consent still stands
  });

  it("FIX 2. Factory's case: STOP opts out all 11 contacts sharing a number, and all 150 (more than one Airtable page), in batches of at most 10; a failed batch fails the run with the reason", () => {
    tfresh();
    const dupes = (n: string, count: number) => Array.from({ length: count }, (_x, k) => tat.insert('contacts', { Name: `ZZ Lite Demo Dup ${n}-${k}`, Phone: `0400 000 ${n}`, 'Phone Normalized': `0400000${n}`,
      'Consent SMS': true, 'Marketing Opt-In': true, 'Consent Source': 'Phone call with staff', 'Consent Recorded At': daysAgo(300), 'Consent Wording': 'Agreed by phone to occasional offers. [marketing]', 'Demo Data': true }).id);
    const left = (list: string[]) => list.filter((id) => !tat.get('contacts', id)!.fields['Opted Out']);
    const eleven = dupes('131', 11);
    quietJob(eleven[10]!, 'LJ-DEMO-DUP11');                                                // the eleventh has a quiet enquiry
    expect(sms(tw.inbound('+61400000131', FROM(), 'STOP'))).toMatchObject({ status: 200 });
    expect(left(eleven)).toEqual([]);
    runNow(twf['lead-reactivation'], http);
    expect(to('131')).toHaveLength(0);                                                     // so no follow-up reaches the eleventh
    const many = dupes('132', 150);
    expect(sms(tw.inbound('+61400000132', FROM(), 'STOP'))).toMatchObject({ status: 200 });
    expect(left(many)).toEqual([]);
    const sizes = tat.requests.filter((r) => r.method === 'PATCH' && r.url.endsWith(CONTACTS)).map((r) => (r.body as { records: unknown[] }).records.length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(10);
    // On n8n the batches are paced within Airtable's 5 requests per second, and the pages are read 250 ms apart.
    const node = (name: string) => imports('twilio', 'inbound-replies').nodes.find((x) => x.name === name)!.parameters as { options: R };
    expect(node('Opt Out Contact').options.batching).toEqual({ batch: { batchSize: 4, batchInterval: 1000 } });
    expect(node('Find Sender').options.pagination).toMatchObject({ pagination: { paginationMode: 'updateAParameterInEachRequest', limitPagesFetched: true, maxRequests: 20, requestInterval: 250 } });
    // A batch that Airtable refuses: the run fails with the reason (n8n's error workflow, [Lite] Monitor, raises it), never a quiet partial opt-out.
    const some = dupes('133', 25);
    let patches = 0;
    const flaky = (r: HttpReq) => (r.method === 'PATCH' && r.url.endsWith(CONTACTS) && ++patches === 2 ? { statusCode: 503, body: { error: { message: 'service unavailable' } } } : http(r));
    const p = tw.inbound('+61400000133', FROM(), 'STOP');
    let err: Error | null = null;
    try { runWebhook(twf['inbound-replies'], flaky, p, signed(p)); } catch (e) { err = e as Error; }
    expect(err?.message).toMatch(/STOP from 0400000133 is saved and the number is suppressed, but 1 of 3 contact updates failed/);
    expect(left(some)).toHaveLength(10);
    runError(twf.monitor, http, { execution: { id: '9301', lastNodeExecuted: 'After Contact', error: { message: err!.message }, mode: 'webhook' }, workflow: { id: 'wfIn', name: '[Lite] Inbound Replies' } }, { vars: VARS });
    expect(tat.all('alerts').find((a) => a.fields.Kind === 'Workflow Failed')!.fields.Detail).toMatch(/1 of 3 contact updates failed/);
  });

  it("FIX 3. Factory's case: message B's early failure receipt is never bound to unrelated Unknown message A by its number, and A (still queued at Twilio) is not resent", () => {
    tfresh();
    tw.rules.set('+61400000141', 'timeout-queued');
    tpost(person('141'));                                                                  // A: Twilio has it queued; Lite has no Message SID
    tw.rules.delete('+61400000141');
    const a = ackOf('141');
    expect(a).toMatchObject({ Status: 'Unknown' });
    // B: another Lite message to the same person is accepted; its failure receipt arrives before Lite records B's SID.
    tat.insert('messages', { 'Log Ref': 'RV-B', Workflow: 'Review Request', Purpose: 'Review', Channel: 'SMS', To: '0400000141', Status: 'Sending', 'Dedupe Key': 'review:b', 'Attempted At': new Date().toISOString() });
    const b = tw.http({ method: 'POST', url: `https://api.twilio.com/2010-04-01/Accounts/${tw.accountSid}/Messages.json`, query: {}, contentType: 'form-urlencoded',
      body: { To: '+61400000141', From: FROM(), Body: 'B: a review request' }, credentials: { httpBasicAuth: {} } }).body as { sid: string };
    expect(sms(tw.statusCallback(b.sid, 'undelivered', '30003'), { status: true })).toMatchObject({ status: 200 });
    expect(tlog().find((x) => x.id === a.id)).toMatchObject({ Status: 'Unknown' });          // A is untouched
    expect(tlog().find((x) => x.id === a.id)!['Provider Message ID']).toBeFalsy();
    expect(tat.all('alerts').map((x) => x.fields).find((x) => x['Record Ref'] === b.sid)).toMatchObject({ Kind: 'Delivery Failed', Status: 'Open',
      Detail: expect.stringContaining('no message in the Message Log has this Message SID') as unknown });
    // Staff ask for A to be retried: Twilio shows a message to this number that cannot be proven to be A, so nothing is sent or linked.
    tpatch('messages', a.id, { 'Retry Requested': true });
    expect(monitor()).toMatchObject({ retried: 0, retry_held: 1 });
    expect(to('141')).toHaveLength(2);                                                     // A (queued) and B: no third
    expect(tlog().find((x) => x.id === a.id)).toMatchObject({ Status: 'Unknown', 'Retry Requested': false, Reason: expect.stringMatching(/^not resent: /) as unknown });
    expect(tlog().find((x) => x.id === a.id)!['Provider Message ID']).toBeFalsy();
    // A send whose fate Twilio cannot show (a timeout, no message to the number since) is not resent either, even once a
    // person sets it Failed (release gate 2: a local edit is not proof).
    tw.rules.set('+61400000142', 'timeout');
    tpost(person('142'));
    tw.rules.delete('+61400000142');
    const c = ackOf('142');
    tpatch('messages', c.id, { 'Retry Requested': true });
    expect(monitor()).toMatchObject({ retried: 0, retry_held: 1 });
    tpatch('messages', c.id, { Status: 'Failed', 'Retry Requested': true });
    expect(monitor()).toMatchObject({ retried: 0, retry_held: 1 });
    expect(to('142')).toHaveLength(0);
    // A receipt for a recorded message (by its SID) still updates it, and never backwards.
    tpost(person('143'));
    const d = ackOf('143');
    const sid = String(d['Provider Message ID']);
    sms(tw.statusCallback(sid, 'delivered'), { status: true });
    sms(tw.statusCallback(sid, 'sent'), { status: true });
    expect(tlog().find((x) => x.id === d.id)).toMatchObject({ Status: 'Delivered' });
  });

  it("FIX 4. Factory's case: a different enquiry two minutes after a paid job is its own job (acknowledged, not Lost); an identical form arriving twice is still one enquiry", () => {
    tfresh();
    tpost(lead());                                                                         // Emma: roof leak repair
    const first = ackOf('201');
    tpatch('jobs', (first.Job as string[])[0]!, { Stage: 'Paid', 'Invoice Status': 'Paid', 'Completed At': new Date().toISOString() });
    tat.get('messages', first.id)!.createdTime = new Date(Date.now() - 2 * 60_000).toISOString();   // two minutes ago
    expect(tpost(lead({ service: 'gutter replacement', message: 'A different job: the gutters' })))
      .toMatchObject({ status: 200, body: { duplicate: false, stage: 'Contacted', acknowledgement: { status: 'Sent' } } });
    expect(tat.get('jobs', (first.Job as string[])[0]!)!.fields.Stage).toBe('Paid');
    const jobs = tat.all('jobs').filter((j) => (j.fields.Contact as string[] | undefined)?.[0] === (first.Contact as string[])[0]);
    expect(jobs.map((j) => j.fields.Stage).sort()).toEqual(['Contacted', 'Paid']);
    // The same form twice, together (another request is already sending its acknowledgement): one SMS, one enquiry.
    const chloe = lead({ name: 'ZZ Lite Demo Chloe Hart', first_name: 'Chloe', phone: '0400 000 202', email: 'chloe.hart@example.test' });
    const key = ackKey(chloe);
    tat.insert('messages', { 'Log Ref': 'LM-OTHER-RUN', Workflow: 'Lead Follow-Up', Purpose: 'Operational', Status: 'Sending', 'Dedupe Key': key, 'Attempted At': new Date().toISOString() });
    expect(tpost(chloe)).toMatchObject({ body: { duplicate: true } });
    expect(to('202')).toHaveLength(0);
    const mine = tlog().find((x) => x['Dedupe Key'] === key && x['Log Ref'] !== 'LM-OTHER-RUN')!;
    expect(mine).toMatchObject({ Status: 'Skipped', Reason: 'duplicate: LM-OTHER-RUN already handles this message' });
    expect(tat.get('jobs', (mine.Job as string[])[0]!)!.fields.Stage).toBe('Lost');
  });
});

// ---- Factory release gate 2 (2026-10-21): three SMS safety failures, each written to fail before its fix ---------------
describe('Factory release gate 2: the three SMS safety failures stay fixed', () => {
  beforeAll(async () => { if (!(twf as Wfs | undefined)) twf = await buildAll(TW, 'twilio'); }, 60_000);
  const FROM = () => TW.messaging.twilio!.from!;
  const table = (t: 'messages' | 'contacts') => encodeURIComponent(TW.airtable.tables[t]);
  const tpatch = (t: 'messages' | 'jobs' | 'contacts', id: string, fields: R) => tat.http({ method: 'PATCH',
    url: `https://api.airtable.com/v0/${TW.airtable.baseId}/${encodeURIComponent(TW.airtable.tables[t])}`, query: {}, body: { records: [{ id, fields }] } });
  const person = (n: string, o: R = {}) => lead({ name: `ZZ Lite Demo Test ${n}`, first_name: 'Sam', phone: `0400 000 ${n}`, email: `test${n}@example.test`, ...o });
  const ackOf = (n: string) => tlog().find((x) => String(x['Dedupe Key']).startsWith(`lead-ack:0400000${n}:${today()}:`))!;
  const to = (n: string) => tw.sent.filter((m) => m.to === `+61400000${n}`);
  const signed = (params: Record<string, string>) => ({ vars: VARS, headers: { 'X-Twilio-Signature': tw.sign(hookUrl(false), params) } });
  const dupes = (n: string, count: number) => Array.from({ length: count }, (_x, k) => tat.insert('contacts', { Name: `ZZ Lite Demo Dup ${n}-${k}`, Phone: `0400 000 ${n}`, 'Phone Normalized': `0400000${n}`,
    'Consent SMS': true, 'Marketing Opt-In': true, 'Review Opt-In': true, 'Consent Source': 'Phone call with staff', 'Consent Recorded At': daysAgo(300),
    'Consent Wording': 'Agreed by phone to occasional offers [marketing] and review requests [reviews].', 'Demo Data': true }).id);
  const left = (list: string[]) => list.filter((id) => !tat.get('contacts', id)!.fields['Opted Out']);
  const run = (w: 'inbound-replies', h: (r: HttpReq) => { statusCode: number; body: unknown }, p: Record<string, string>) => {
    try { runWebhook(twf[w], h, p, signed(p)); return null; } catch (e) { return e as Error; }
  };

  it("SMS FIX 1. Factory's case: STOP to 11 contacts whose second contact update gets a 503: no workflow messages that number again (it is suppressed first, by number)", () => {
    tfresh();
    const eleven = dupes('131', 11);
    tat.insert('jobs', { 'Job Ref': 'LJ-DEMO-S11Q', Contact: [eleven[10]!], Stage: 'Quoted', 'Lead Received At': daysAgo(200), 'Last Activity At': daysAgo(190), 'Demo Data': true });
    tat.insert('jobs', { 'Job Ref': 'LJ-DEMO-S11C', Contact: [eleven[10]!], Stage: 'Completed', 'Lead Received At': daysAgo(30), 'Last Activity At': daysAgo(5), 'Completed At': daysAgo(5), 'Demo Data': true });
    let patches = 0;
    const flaky = (r: HttpReq) => (r.method === 'PATCH' && r.url.endsWith(table('contacts')) && ++patches === 2 ? { statusCode: 503, body: { error: { message: 'service unavailable' } } } : http(r));
    const before = tat.requests.length;
    const err = run('inbound-replies', flaky, tw.inbound('+61400000131', FROM(), 'STOP'));
    expect(err).not.toBeNull();                                                            // the failed contact update is raised
    expect(left(eleven)).toEqual([eleven[10]]);                                            // the eleventh contact's record was not updated
    // The eleventh contact still looks messageable on its own record; its follow-up and review request are stopped by the number.
    expect(runNow(twf['lead-reactivation'], http).summary).toMatchObject({ blocked: 1 });   // (Daniel, also due, is followed up)
    runNow(twf['review-requests'], http);
    const stoppedRows = tlog().filter((x) => String(x.Reason).startsWith('not sent: this number replied STOP'));
    expect(stoppedRows.map((x) => x.Workflow).sort()).toEqual(['Reactivation', 'Review Request']);
    expect(tpost(lead({ name: 'ZZ Lite Demo Dup 131-10', first_name: 'Dee', phone: '0400 000 131', email: '', consent_sms: true })))
      .toMatchObject({ body: { acknowledgement: { status: 'Skipped' } } });
    expect(to('131')).toHaveLength(0);                                                     // no follow-up, no review request, no acknowledgement
    // The suppression is the STOP's Opt-Out record in the Message Log, saved before any contact update.
    const writes = tat.requests.slice(before).filter((r) => r.method !== 'GET');
    expect(writes[0]).toMatchObject({ method: 'POST', url: expect.stringContaining(table('messages')) as unknown });
    expect(err!.message).toMatch(/STOP from 0400000131 is saved and the number is suppressed, but 1 of 2 contact updates failed/);
    // Saving the suppression is retried once; if Airtable refuses both, the run fails saying so (the contacts are still opted out).
    const three = dupes('132', 3);
    const down = (r: HttpReq) => (r.method === 'POST' && r.url.endsWith(table('messages')) ? { statusCode: 503, body: { error: { message: 'service unavailable' } } } : http(r));
    expect(run('inbound-replies', down, tw.inbound('+61400000132', FROM(), 'STOP'))?.message).toMatch(/STOP from 0400000132 could not be saved/);
    expect(left(three)).toEqual([]);
    let posts = 0;
    const once = (r: HttpReq) => (r.method === 'POST' && r.url.endsWith(table('messages')) && ++posts === 1 ? { statusCode: 503, body: { error: { message: 'busy' } } } : http(r));
    const two = dupes('133', 2);
    expect(run('inbound-replies', once, tw.inbound('+61400000133', FROM(), 'STOP'))).toBeNull();   // saved on the second try
    expect(tlog().filter((x) => x.To === 'from 0400000133' && x.Status === 'Opt-Out')).toHaveLength(1);
    expect(left(two)).toEqual([]);
    // A repeated STOP is recorded again and changes nothing else.
    expect(run('inbound-replies', http, tw.inbound('+61400000133', FROM(), 'STOP'))).toBeNull();
    expect(tlog().filter((x) => x.To === 'from 0400000133' && x.Status === 'Opt-Out')).toHaveLength(2);
  });

  it("SMS FIX 2. Factory's case: an unconfirmed follow-up at history record 101, or 150, holds the job; a failed history page sends nothing", () => {
    const history = (key: string, status: string, attempted: string, job?: string) => tat.insert('messages', { 'Log Ref': `RA-H-${tat.all('messages').length}`, Workflow: 'Reactivation', Purpose: 'Marketing',
      Channel: 'SMS', To: '0400000106', Status: status, 'Dedupe Key': key, ...(job ? { Job: [job] } : {}), 'Attempted At': attempted, 'Demo Data': true });
    const period = (k: number) => daysAgo(400 + k).slice(0, 7);
    // 101: a hundred follow-ups for other jobs come first, then Daniel's unconfirmed one.
    tfresh();
    for (let k = 0; k < 100; k++) history(`reactivation:recOTHERJOB${String(k).padStart(5, '0')}:${period(k)}`, 'Sent', daysAgo(400 + k));
    history(`reactivation:${tids.jobs.A1!}:${daysAgo(40).slice(0, 7)}`, 'Unknown', daysAgo(40), tids.jobs.A1);
    expect(runNow(twf['lead-reactivation'], http).summary).toMatchObject({ exclusion_reasons: expect.objectContaining({ 'earlier attempt awaits a retry decision': 1 }) as unknown });
    expect(to('106')).toHaveLength(0);
    // 150: Daniel's own history is 149 old follow-ups (outside the cooldown) and then the unconfirmed one: a second page.
    tfresh();
    for (let k = 0; k < 149; k++) history(`reactivation:${tids.jobs.A1!}:${period(k)}-${k}`, 'Sent', daysAgo(400 + k), tids.jobs.A1);
    history(`reactivation:${tids.jobs.A1!}:${daysAgo(40).slice(0, 7)}`, 'Unknown', daysAgo(40), tids.jobs.A1);
    expect(runNow(twf['lead-reactivation'], http).summary).toMatchObject({ exclusion_reasons: expect.objectContaining({ 'earlier attempt awaits a retry decision': 1 }) as unknown });
    expect(to('106')).toHaveLength(0);
    // A history page that cannot be read: the run stops before sending anything; with the page readable, Daniel (due) is followed up.
    tfresh();
    for (let k = 0; k < 149; k++) history(`reactivation:${tids.jobs.A1!}:${period(k)}-${k}`, 'Sent', daysAgo(400 + k), tids.jobs.A1);
    const page2Down = (r: HttpReq) => (r.method === 'GET' && r.url.endsWith(table('messages')) && r.query.offset ? { statusCode: 503, body: { error: { message: 'service unavailable' } } } : http(r));
    expect(() => runNow(twf['lead-reactivation'], page2Down)).toThrow(/find earlier follow-ups: Airtable HTTP 503/);
    expect(tw.sent).toHaveLength(0);
    runNow(twf['lead-reactivation'], http);
    expect(to('106')).toHaveLength(1);
  });

  it("SMS FIX 3. Factory's case: an accepted SMS (its Twilio record on the second history page) is not resent because staff changed it from Unknown to Failed; only proof of non-delivery allows a resend", () => {
    tfresh();
    tw.rules.set('+61400000141', 'timeout-after-send');                                   // Twilio accepted and sent it; Lite got no answer
    tpost(person('141'));
    tw.rules.delete('+61400000141');
    const a = ackOf('141');
    expect(a).toMatchObject({ Status: 'Unknown' });
    for (let k = 0; k < 60; k++) tw.http({ method: 'POST', url: `https://api.twilio.com/2010-04-01/Accounts/${tw.accountSid}/Messages.json`, query: {}, contentType: 'form-urlencoded',
      body: { To: '+61400000141', From: FROM(), Body: `another message ${k}` }, credentials: { httpBasicAuth: {} } });   // pushes it to Twilio's second page
    tpatch('messages', a.id, { Status: 'Failed', 'Retry Requested': true });              // a local status edit
    expect(monitor()).toMatchObject({ retried: 0, retry_held: 1 });
    expect(to('141')).toHaveLength(61);                                                    // no second copy
    expect(tlog().find((x) => x.id === a.id)).toMatchObject({ 'Retry Requested': false, Reason: expect.stringMatching(/^not resent: no proof it was not delivered/) as unknown });
    expect(tat.all('alerts').map((x) => x.fields).find((x) => x['Dedupe Key'] === `msg:${a.id}:retry-held`)).toMatchObject({ Kind: 'Delivery Unknown', Status: 'Open' });
    tpatch('messages', a.id, { 'Retry Requested': true });                                 // asking again changes nothing
    expect(monitor()).toMatchObject({ retried: 0, retry_held: 1 });
    expect(to('141')).toHaveLength(61);
    // Proof of non-delivery: Twilio refused it when it was sent (no message was created) ...
    tw.rules.set('+61400000142', 'invalid');
    tpost(person('142'));
    tw.rules.delete('+61400000142');
    tpatch('messages', ackOf('142').id, { 'Retry Requested': true });
    expect(monitor()).toMatchObject({ retried: 1, resent: 1 });
    expect(to('142')).toHaveLength(1);
    // ... or Twilio reports the message, by its own Message SID, as undelivered.
    tpost(person('143'));
    const c = ackOf('143');
    sms(tw.statusCallback(String(c['Provider Message ID']), 'undelivered', '30003'), { status: true });
    tpatch('messages', c.id, { 'Retry Requested': true });
    const twilioDown = (r: HttpReq) => (r.method === 'GET' && r.url.startsWith('https://api.twilio.com/') ? { statusCode: 503, body: {} } : http(r));
    expect(runNow(twf.monitor, twilioDown, { vars: VARS }).summary).toMatchObject({ retried: 0, retry_postponed: 1 });   // Twilio cannot be asked: held
    expect(to('143')).toHaveLength(1);
    expect(monitor()).toMatchObject({ retried: 1, resent: 1 });
    expect(to('143')).toHaveLength(2);
  });
});

// ---- Monitor heartbeat (docs/master-plan.md Task L5) ----------------------------------------------------------------
describe('Monitor heartbeat: a missed ping means n8n or Monitor stopped (master plan L5)', () => {
  const BEAT = 'https://hc-ping.example.test/lite-monitor';
  let beat: Wfs;
  beforeAll(async () => {
    const c = structuredClone(config);
    c.monitoring.heartbeatUrl = BEAT;
    beat = await buildAll(c, 'heartbeat');
  }, 60_000);

  it('is built only when configured, is pinged from the schedule only (not Run Now), and must be an https address', () => {
    const m = imports('heartbeat', 'monitor');
    expect(m.nodes.find((n) => n.name === 'Heartbeat')).toMatchObject({ type: 'n8n-nodes-base.httpRequest', onError: 'continueRegularOutput',
      parameters: { method: 'GET', url: BEAT } });
    const into = Object.entries(m.connections).filter(([, c]) => c.main.flat().some((t) => t.node === 'Heartbeat')).map(([from]) => from);
    expect(into).toEqual([`Every ${String(config.monitoring.everyHours)} Hours`]);
    expect(imports('demo', 'monitor').nodes.some((n) => n.name === 'Heartbeat')).toBe(false);
    const bad = structuredClone(config);
    bad.monitoring.heartbeatUrl = 'http://hc-ping.example.test/lite-monitor';
    expect(configProblems(bad)).toContain('monitoring.heartbeatUrl must be an https address (an uptime or heartbeat ping), or null');
  });

  it('a scheduled run pings once and still does all its checks; a ping that cannot be sent does not stop Monitor', () => {
    fresh();
    const pings: HttpReq[] = [];
    const ok = runSchedule(beat.monitor, (req) => (req.url === BEAT ? (pings.push(req), { statusCode: 200, body: 'OK' }) : at.http(req)));
    expect(pings).toHaveLength(1);
    expect(ok.run.executed).toEqual(expect.arrayContaining(['Heartbeat', 'Find Message Problems', 'Plan Health', 'Plan Retries']));
    fresh();
    const down = runSchedule(beat.monitor, (req) => { if (req.url === BEAT) throw new Error('getaddrinfo ENOTFOUND hc-ping.example.test'); return at.http(req); });
    expect(down.run.executed).toEqual(expect.arrayContaining(['Heartbeat', 'Find Message Problems', 'Plan Health', 'Plan Retries']));
  });
});

describe('Review of 15 Nov, items 7-9: the form cannot choose the words, an opt-out is read by sentence, a message resends once', () => {
  beforeAll(async () => { if (!(twf as Wfs | undefined)) twf = await buildAll(TW, 'twilio'); }, 60_000);
  const tpatch = (id: string, fields: R) => tat.http({ method: 'PATCH',
    url: `https://api.airtable.com/v0/${TW.airtable.baseId}/${encodeURIComponent(TW.airtable.tables.messages)}`, query: {}, body: { records: [{ id, fields }] } });
  const person = (n: string, o: R = {}) => lead({ name: `ZZ Lite Demo Test ${n}`, first_name: 'Sam', phone: `0400 000 ${n}`, email: `test${n}@example.test`, ...o });
  const to = (n: string) => tw.sent.filter((m) => m.to === `+61400000${n}`);
  const contactOf = (n: string) => tat.all('contacts').find((c) => c.fields['Phone Normalized'] === `0400000${n}`)!;
  const jobOf = (n: string) => tat.all('jobs').find((j) => (j.fields.Contact as string[] | undefined)?.[0] === contactOf(n).id)!.fields;
  const ackOf = (n: string) => tlog().find((x) => String(x['Dedupe Key']).startsWith(`lead-ack:0400000${n}:${today()}:`))!;

  it('7. only a configured service and a first name that is a name reach the text; anything else stays in the enquiry for staff', () => {
    tfresh();
    expect(tpost(person('303', { name: 'www.evil.example.test claim your $500', first_name: 'http://evil.example.test/claim',
      service: 'FREE PRIZE: reply YES at evil.example.test' }))).toMatchObject({ body: { acknowledgement: { status: 'Sent' } } });
    expect(to('303')).toHaveLength(1);
    expect(to('303')[0]!.body).toMatch(/^Hi there, thanks for contacting ZZ Example Plumbing \(test client\) about your plumbing job\./);
    expect(to('303')[0]!.body).not.toMatch(/evil|prize|\$500|claim/i);
    expect(contactOf('303').fields['First Name']).toBeUndefined();
    expect(jobOf('303').Service).toBeUndefined();
    expect(jobOf('303')['Enquiry Message']).toBe('Service asked for: FREE PRIZE: reply YES at evil.example.test');   // kept for staff, word for word
    // A listed service, however it is typed, goes out in its configured spelling; an accented, hyphenated name is a name.
    tpost(person('304', { first_name: 'Zoë-Anne', service: 'HOT WATER' }));
    expect(to('304')[0]!.body).toMatch(/^Hi Zoë-Anne, thanks for contacting ZZ Example Plumbing \(test client\) about Hot water\./);
    expect(jobOf('304').Service).toBe('Hot water');
  });

  it('7. past leadIntake.maxAcknowledgementsPerDay (30 by default) a lead is saved but not texted, and stays a New Lead for staff to call', () => {
    tfresh();
    const row = (k: string, status: string) => tat.insert('messages', { 'Log Ref': `LM-ZZ-${k.slice(9, 25)}`, Workflow: 'Lead Follow-Up', Purpose: 'Operational', Channel: 'SMS',
      To: '0400900000', Status: status, 'Dedupe Key': k, 'Demo Data': true });
    const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    for (let k = 0; k < 29; k++) row(`lead-ack:04009${String(k).padStart(5, '0')}:${today()}:zz`, k % 2 ? 'Sent' : 'Delivered');
    for (let k = 0; k < 5; k++) row(`lead-ack:04008${String(k).padStart(5, '0')}:${yesterday}:zz`, 'Sent');            // another day
    for (let k = 0; k < 5; k++) row(`lead-ack:04007${String(k).padStart(5, '0')}:${today()}:zz:skipped`, 'Skipped');    // never went out
    expect(tpost(person('305'))).toMatchObject({ body: { stage: 'Contacted', acknowledgement: { status: 'Sent' } } });   // the 30th today
    expect(tpost(person('121'))).toMatchObject({ body: { stage: 'New Lead', acknowledgement: { status: 'Skipped',
      reason: 'not sent: 30 acknowledgements already went out today, the most allowed (leadIntake.maxAcknowledgementsPerDay 30); the form may be being misused. Call this lead' } } });
    expect(to('121')).toHaveLength(0);
    expect(jobOf('121').Stage).toBe('New Lead');                                            // so Monitor raises it as a Stuck Lead
    const bad = structuredClone(TW); bad.leadIntake.maxAcknowledgementsPerDay = 0;
    expect(configProblems(bad)).toContain('leadIntake.maxAcknowledgementsPerDay must be a whole number from 1 to 100');
  });

  it('9. a message resends once: ticked again after its resend it sends nothing and names the resend; a resend that failed is retried from its own row', () => {
    tfresh();
    tw.rules.set('+61400000131', 'invalid');
    tpost(person('131'));
    const orig = ackOf('131');
    expect(orig).toMatchObject({ Status: 'Failed', 'Error Code': '21211' });
    tpatch(orig.id, { 'Retry Requested': true });                                           // the number is still wrong: the resend fails too
    expect(monitor()).toMatchObject({ retried: 1, resend_failed: 1 });
    const first = tlog().find((x) => x['Retry Of'] === orig['Log Ref'])!;
    expect(first).toMatchObject({ Status: 'Failed', 'Error Code': '21211' });
    tpatch(orig.id, { 'Retry Requested': true });                                           // the original again: it has a resend
    expect(monitor()).toMatchObject({ retry_requests: 1, retried: 0, resent: 0 });
    expect(tlog().find((x) => x.id === orig.id)).toMatchObject({ 'Retry Requested': false,
      Reason: `not retried: it was already resent as ${String(first['Log Ref'])} (Failed). If that one failed too, tick Retry Requested on it instead` });
    tpatch(first.id, { To: '0400000132', 'Retry Requested': true });                       // fixed and ticked on the resend's own row
    expect(monitor()).toMatchObject({ retried: 1, resent: 1 });
    expect(to('132')).toHaveLength(1);
    // The review's case: after a resend went out, ticking the original (or the failed resend) again sends no second copy.
    tpatch(orig.id, { 'Retry Requested': true }); tpatch(first.id, { 'Retry Requested': true });
    expect(monitor()).toMatchObject({ retry_requests: 2, retried: 0, resent: 0 });
    expect(to('132')).toHaveLength(1);
    expect(to('131')).toHaveLength(0);
  });
});

describe('Review of 15 Nov, item 8: an opt-out is read by sentence (test sink)', () => {
  beforeAll(fresh);

  it('8. a reply asking for no more messages opts out however it is worded; an opt-out word that only starts a sentence about the job does not', () => {
    const optedOut = (text: string) => (post('inbound-replies', { from: '0400 999 901', text }).body as R).opted_out;
    const stop = ['STOP', ' stop ', 'Stop!', 'Please stop', 'Stop it thanks', 'STOP texting me', 'Please stop texting me', 'Can you stop sending these',
      'unsubscribe me please', 'UNSUBSCRIBE', 'Opt out', 'End', 'Cancel.', 'Stop. We went with someone else', 'Don\'t text me again', 'No more messages thanks',
      'Remove me', 'Thanks for the quote. STOP', 'stop all'];
    const keep = ['End of the month suits', 'Cancel Tuesday, can you do Wed?', 'Can you stop by on Tuesday?', 'The leak won\'t stop', 'It stopped raining, come today?',
      'Quit worrying, all good', 'Remove the old gutters too', 'Yes please call me', 'Ok thanks'];
    expect(stop.filter((t) => optedOut(t) !== true)).toEqual([]);
    expect(keep.filter((t) => optedOut(t) !== false)).toEqual([]);
    const bad = structuredClone(config); bad.replies.optOutKeywords = [...bad.replies.optOutKeywords, 'opt-out'];
    expect(configProblems(bad)).toContain('replies.optOutKeywords must be words in capitals, letters and single spaces only (e.g. "OPT OUT"): a reply is matched on its letters');
  });
});
