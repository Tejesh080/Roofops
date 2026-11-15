import { workflow, node, trigger, ifElse, expr } from '@n8n/workflow-sdk';
// @include common
// @include send
// [Lite] Monitor. Uses n8n's own error handling and the Airtable CRM; no other monitoring system.
// - Workflow Failed (Error Trigger): set this workflow as the "Error workflow" of the other four (n8n.errorWorkflowId).
//   Every failed production run becomes a Lite Alerts row (workflow, execution, the node that failed, the error).
// - Every few hours (and Run Now): messages stuck in Sending become Unknown; Failed and Unknown messages, leads nobody
//   contacted are raised as alerts (once each). A Completed job without a Completed At date gets today's date (staff
//   usually just drag the card), so its review request still goes out.
// - Retry Requested (ticked by staff on a Failed or Unknown message): Lite first asks Twilio. By Message SID: delivered or
//   sent, the row is corrected and nothing is resent. Without a SID, a message Twilio has to the same number since the
//   attempt may be this one: nothing is sent or linked, a person checks. A Failed message is otherwise sent again once,
//   through the same reserve-and-confirm pipeline, so two runs cannot both resend it. An Unknown one is never resent by
//   itself (a person sets it Failed to send it again). Opted-out contacts, Twilio "unsubscribed" (21610) errors,
//   messages that cannot be checked and messages already resent (their resend is retried instead) are never resent.
// - New alerts can also be texted to the operator (monitoring.operatorPhone).

const failed = trigger({ type: 'n8n-nodes-base.errorTrigger', version: 1, config: { name: 'Workflow Failed', parameters: {} }, output: [{ execution: {}, workflow: {} }] });
const every = trigger({ type: 'n8n-nodes-base.scheduleTrigger', version: 1.3, config: { name: `Every ${CONFIG.monitoring.everyHours} Hours`,
  parameters: { rule: { interval: [{ field: 'hours', hoursInterval: CONFIG.monitoring.everyHours }] } } }, output: [{}] });
const manual = trigger({ type: 'n8n-nodes-base.manualTrigger', version: 1, config: { name: 'Run Now', parameters: {} }, output: [{}] });

const failureAlert = code('Failure Alert', `
const e = $input.first().json; const x = e.execution || {}; const w = e.workflow || {};
return [{ json: { alerts: [{ 'Alert Ref': logRef('AL'), Kind: 'Workflow Failed', Status: 'Open', Workflow: clean(w.name) || clean(w.id), Execution: clean(x.url || x.id),
  Detail: 'Stopped at "' + clean(x.lastNodeExecuted) + '": ' + clean((x.error || {}).message).slice(0, 2000) + (x.retryOf ? ' (retry of execution ' + x.retryOf + ')' : ''),
  'Dedupe Key': 'exec:' + clean(x.id), 'Raised At': iso(NOW), 'Demo Data': false }] } }];`);

const findProblems = airtableList('Find Message Problems', T.messages, "OR({Status}='Sending',{Status}='Failed',{Status}='Unknown',{Retry Requested})");
const contactFormula = code('Retry Contacts Formula', `
const msgs = records($input.first().json, 'find message problems');
const retry = msgs.filter((m) => (m.fields || {})['Retry Requested']);
const anyOf = (list) => (list.length ? 'OR(' + list.map((i) => "RECORD_ID()='" + formulaText(i) + "'").join(',') + ')' : 'FALSE()');
const ids = Array.from(new Set(retry.map((m) => ((m.fields || {}).Contact || [])[0]).filter(Boolean)));
const jobIds = Array.from(new Set(retry.map((m) => ((m.fields || {}).Job || [])[0]).filter(Boolean)));
// Resends made earlier of the messages ticked now (their Retry Of is the message's Log Ref).
const refs = retry.map((m) => clean((m.fields || {})['Log Ref']) || m.id);
const resendFormula = refs.length ? 'OR(' + refs.map((r) => "{Retry Of}='" + formulaText(r) + "'").join(',') + ')' : 'FALSE()';
return [{ json: { formula: anyOf(ids), jobFormula: anyOf(jobIds), resendFormula: resendFormula } }];`);
const findContacts = airtableList('Find Retry Contacts', T.contacts, '{{ $json.formula }}');
// The current stage of the jobs being retried: a message's CRM updates never move a job backwards.
const findRetryJobs = airtableList('Find Retry Jobs', T.jobs, "{{ $('Retry Contacts Formula').first().json.jobFormula }}");
const findResends = airtableListAll('Find Earlier Resends', T.messages, "{{ $('Retry Contacts Formula').first().json.resendFormula }}");
const findJobs = airtableList('Find Stale Jobs', T.jobs, "OR({Stage}='New Lead',AND({Stage}='Completed',{Completed At}=BLANK()))");
const planHealth = code('Plan Health', `
const msgs = records($('Find Message Problems').first().json, 'find message problems');
const contacts = {}; records($('Find Retry Contacts').first().json, 'find retry contacts').forEach((c) => { contacts[c.id] = c; });
const resends = allRecords($('Find Earlier Resends').all(), 'find earlier resends');
const jobs = records($input.first().json, 'find stale jobs');
const M = CFG.monitoring; const alerts = []; const updates = []; const retries = [];
const summary = { problem_messages: msgs.length, stuck_sending: 0, failed: 0, unknown: 0, retry_requests: 0, retry_held: 0, stale_leads: 0, completed_at_recorded: 0 };
const recent = (f, m) => NOW.getTime() - (Date.parse(f['Attempted At'] || m.createdTime) || 0) < days(14);   // older problems were raised already
const alert = (kind, ref, key, detail, demo, wf) => alerts.push({ 'Alert Ref': logRef('AL'), Kind: kind, Status: 'Open', Detail: detail, Workflow: wf || '', 'Record Ref': clean(ref),
  'Dedupe Key': key, 'Raised At': iso(NOW), 'Demo Data': !!demo });
for (const m of msgs) {
  const f = m.fields || {}; let status = f.Status; let reason = f.Reason; const ref = f['Log Ref'] || m.id;
  if (status === 'Sending' && NOW.getTime() - (Date.parse(f['Attempted At'] || m.createdTime) || 0) > M.stuckSendingMinutes * 60000) {
    summary.stuck_sending++; status = 'Unknown';   // the alert below reports the reason written now, not the empty one read
    reason = 'no result recorded ' + M.stuckSendingMinutes + ' minutes after sending started: it may have been sent; check before retrying';
    updates.push({ table: 'messages', id: m.id, fields: { Status: 'Unknown', 'Error Code': 'stuck', Reason: reason } });
  }
  if (status === 'Failed') { summary.failed++; if (recent(f, m)) alert('Delivery Failed', ref, 'msg:' + m.id + ':failed', f.Workflow + ' message to ' + clean(f.To) + ' failed: ' + clean(reason || f['Error Code']) + '. Fix the cause, then tick Retry Requested.', f['Demo Data'], f.Workflow); }
  if (status === 'Unknown') { summary.unknown++; if (recent(f, m)) alert('Delivery Unknown', ref, 'msg:' + m.id + ':unknown', f.Workflow + ' message to ' + clean(f.To) + ' has no confirmed result: ' + clean(reason || f['Error Code']) + '. It may have arrived: Lite never resends it. Check with the person, and send it by hand if it did not.', f['Demo Data'], f.Workflow); }
  if (f['Retry Requested']) {
    summary.retry_requests++;
    const c = contacts[(f.Contact || [])[0]];
    let why = null;
    // A message resends once. The original stays Failed (its history), so a second tick on it would send a second copy;
    // a resend that failed too is retried from its own row.
    const resent = resends.filter((x) => clean((x.fields || {})['Retry Of']) === ref && ATTEMPTED.indexOf((x.fields || {}).Status) >= 0);
    if (status !== 'Failed' && status !== 'Unknown') why = 'not retried: the message is ' + status;
    else if (resent.length) why = 'not retried: it was already resent as ' + resent.map((x) => (x.fields['Log Ref'] || x.id) + ' (' + x.fields.Status + ')').join(', ')
      + '. If that one failed too, tick Retry Requested on it instead';
    else if (f['Error Code'] === '21610') why = 'not retried: the person unsubscribed from this number (Twilio 21610)';
    else if (!c) why = 'not retried: the message has no contact whose permission can be checked';
    else if (CHANNELS.indexOf(f.Channel) < 0 || (f.Channel === 'SMS' && !normPhone(f.To))) why = 'not retried: no usable ' + (f.Channel || 'channel');
    else {
      // Consent can be withdrawn after the first attempt: it is checked again, for this message's purpose and channel.
      const cf = c.fields || {};
      const lost = permission(cf, f.Purpose || 'Operational') || (f.Channel === 'SMS' && !cf['Consent SMS'] ? 'no SMS consent' : f.Channel === 'Email' && !cf['Consent Email'] ? 'no email consent' : null);
      if (lost) why = 'not retried: ' + (lost === 'opted out' ? 'the contact has opted out' : lost);
      // Only proof that it did not arrive allows a resend: Twilio refused it when it was sent (its error code, and no
      // Message SID: no message was created), or Twilio reports it failed by its Message SID (asked below). A status
      // changed by hand is not proof, and neither is a message Twilio does not list.
      else if (!/^(SM|MM)[0-9a-f]{32}$/.test(clean(f['Provider Message ID'])) && !(status === 'Failed' && /^([0-9]{4,6}|http_4[0-9][0-9])$/.test(clean(f['Error Code'])))) {
        why = 'not resent: no proof it was not delivered (' + (clean(f['Error Code']) || status) + '); it may have arrived. Check with the person, and send it by hand if it did not';
        summary.retry_held++;
        alert('Delivery Unknown', ref, 'msg:' + m.id + ':retry-held', f.Workflow + ' message to ' + clean(f.To) + ': a retry was asked for but not sent, because nothing proves it did not arrive. Check with the person; send it by hand if needed.', f['Demo Data'], f.Workflow);
      }
    }
    if (why) updates.push({ table: 'messages', id: m.id, fields: { 'Retry Requested': false, Reason: why } });
    else retries.push({ id: m.id, ref: ref, fields: f });
  }
}
for (const j of jobs) {
  const f = j.fields || {};
  if (f.Stage === 'New Lead' && NOW.getTime() - (Date.parse(f['Lead Received At'] || j.createdTime) || 0) > M.staleLeadHours * 3600000) {
    summary.stale_leads++; alert('Stuck Lead', f['Job Ref'], 'job:' + j.id + ':stale', 'New Lead for more than ' + M.staleLeadHours + ' hours: nobody has contacted them yet.', f['Demo Data']); }
  if (f.Stage === 'Completed' && !f['Completed At']) { summary.completed_at_recorded++; updates.push({ table: 'jobs', id: j.id, fields: { 'Completed At': iso(NOW) } }); }
}
return [{ json: { alerts: alerts, updates: updates, retries: retries, summary: summary } }];`);

const alertKeys = code('Alert Keys', `
const alerts = $input.first().json.alerts || [];
return [{ json: { alerts: alerts, none: !alerts.length, formula: alerts.length ? 'OR(' + alerts.map((a) => "{Dedupe Key}='" + formulaText(a['Dedupe Key']) + "'").join(',') + ')' : 'FALSE()' } }];`);
const anyKeys = OK_IF('Any Alerts?', '{{ $json.none !== true }}');
const findAlerts = airtableList('Find Existing Alerts', T.alerts, '{{ $json.formula }}');
const newAlerts = code('New Alerts', `
const a = $('Alert Keys').first().json;
const seen = new Set($('Find Existing Alerts').isExecuted ? records($('Find Existing Alerts').first().json, 'find existing alerts').map((r) => (r.fields || {})['Dedupe Key']) : []);
const fresh = a.alerts.filter((x) => !seen.has(x['Dedupe Key']));   // raised once, even after someone resolved it
const b = chunk(fresh.map((f) => ({ fields: f })), 10);
return b.length ? b.map((x) => ({ json: { request: { typecast: false, records: x } } })) : [{ json: { none: true } }];`);
const anyNew = OK_IF('Alerts To Save?', '{{ $json.none !== true }}');
const saveAlerts = airtableWrite('Save Alerts', 'POST', T.alerts);
const operatorMessage = code('Operator Message', `
const saved = $('Save Alerts').isExecuted ? [].concat(...$('Save Alerts').all().map((i) => records(i.json, 'save alerts'))) : [];
const phone = CFG.monitoring.operatorPhone;
const TW = CFG.messaging.mode === 'twilio' ? CFG.messaging.twilio : null;
const allowed = !TW || TW.allowAllRecipients === true || TW.allowedRecipients.indexOf(phone) >= 0;
if (!saved.length || !phone || !allowed) return [{ json: { none: true, raised: saved.length } }];
const kinds = {}; saved.forEach((r) => { const k = (r.fields || {}).Kind; kinds[k] = (kinds[k] || 0) + 1; });
return [{ json: { raised: saved.length, to164: phone, body: CFG.business.name + ' (Lite): ' + saved.length + ' new alert' + (saved.length > 1 ? 's' : '') + ': '
  + Object.keys(kinds).map((k) => kinds[k] + ' ' + k).join(', ') + '. See Lite Alerts in Airtable.' } }];`);
const notify = OK_IF('Notify Operator?', '{{ $json.none !== true }}');
const alertOperator = TWILIO
  ? twilioCall('Alert Operator', 'POST', `${TWILIO_API}/Messages.json`, smsForm('{{ $json.body }}', false))
  : code('Alert Operator', `
// TEST sink: the alert text is not sent anywhere; the Lite Alerts rows are the record.
return $input.all().map((i) => ({ json: { statusCode: 201, body: { sid: 'SIM-operator', status: 'simulated' }, text: i.json.body } }));`);

const retryChecks = code('Retry Checks', `
if (!$('Plan Health').isExecuted) return [{ json: { none: true } }];
const h = $('Plan Health').first().json;
// Before a resend, Twilio is asked about a message it accepted, by that message's own Message SID. A message Twilio
// refused when it was sent has no SID and needs no check: no message was created.
const bySid = h.retries.filter((r) => /^(SM|MM)[0-9a-f]{32}$/.test(clean(r.fields['Provider Message ID'])));
if (!bySid.length || CFG.messaging.mode !== 'twilio') return [{ json: { none: true } }];
const API = 'https://api.twilio.com/2010-04-01/Accounts/' + CFG.messaging.twilio.accountSid;
return bySid.map((r) => ({ json: { id: r.id, checkUrl: API + '/Messages/' + clean(r.fields['Provider Message ID']) + '.json' } }));`);
const planRetries = code('Plan Retries', `
const h = $('Plan Health').isExecuted ? $('Plan Health').first().json : { retries: [], updates: [], summary: {} };
const checks = CFG.messaging.mode === 'twilio' && $('Check Delivery').isExecuted ? $('Check Delivery').all().map((i) => i.json) : [];
const updates = h.updates.slice(); const sends = [];
const summary = Object.assign({}, h.summary, { retried: 0, found_already_sent: 0, retry_postponed: 0, retry_held: h.summary.retry_held || 0 });
// A message's CRM updates were planned when it was first sent; a job that has moved on since (Paid, Lost...) keeps its stage.
const stageOf = {}; ($('Find Retry Jobs').isExecuted ? records($('Find Retry Jobs').first().json, 'find retry jobs') : []).forEach((j) => { stageOf[j.id] = (j.fields || {}).Stage; });
const STAGES = ['New Lead', 'Contacted', 'Quoted', 'Accepted', 'Job In Progress', 'Completed', 'Invoiced', 'Paid'];
const forward = (list) => list.filter((u) => u.table !== 'jobs' || !(u.fields || {}).Stage
  || (stageOf[u.id] !== 'Lost' && STAGES.indexOf(stageOf[u.id]) < STAGES.indexOf(u.fields.Stage)));
// Plan Health passed only messages with proof they did not arrive, or a Message SID to ask Twilio about. Twilio answers
// for that SID: failed/undelivered/canceled is proof (resend); anything else means it went (corrected, not resent).
// No answer, or no such SID, is not proof: held.
const hold = (r, why) => { summary.retry_held++; updates.push({ table: 'messages', id: r.id, fields: { 'Retry Requested': false, Reason: 'not resent: ' + why } }); };
const NOT_DELIVERED = ['failed', 'undelivered', 'canceled'];
const withSid = h.retries.filter((r) => /^(SM|MM)[0-9a-f]{32}$/.test(clean(r.fields['Provider Message ID'])));
h.retries.forEach((r) => {
  const f = r.fields;
  const k = withSid.indexOf(r);
  let found = null;
  if (CFG.messaging.mode === 'twilio' && k >= 0) {
    const c = checks[k] || {}; const b = c.body || {};
    if (c.statusCode === 200) found = NOT_DELIVERED.indexOf(b.status) < 0 ? b : null;
    else if (c.statusCode === 404) { hold(r, 'Twilio has no message with its Message SID (' + clean(f['Provider Message ID']) + '), which does not prove it failed; check the Twilio account'); return; }
    else {   // could not check (no answer, refused, test credentials): never resend blind
      summary.retry_postponed++;
      updates.push({ table: 'messages', id: r.id, fields: { Reason: 'retry postponed: could not check with Twilio (' + (c.statusCode || 'no answer') + '); Lite will try again on the next run' } });
      return;
    }
  }
  if (found) {
    summary.found_already_sent++;
    updates.push({ table: 'messages', id: r.id, fields: { Status: found.status === 'delivered' ? 'Delivered' : 'Sent', 'Provider Message ID': found.sid, 'Error Code': null,
      'Retry Requested': false, Reason: 'found at Twilio (' + found.status + '): not resent' } });
    forward(JSON.parse(f['On Success'] || '[]')).forEach((u) => updates.push(u));
    return;
  }
  const attempt = (Number(f.Attempts) || 1) + 1;
  summary.retried++;
  updates.push({ table: 'messages', id: r.id, fields: { 'Retry Requested': false, Attempts: attempt, Reason: (f.Reason ? f.Reason + '; ' : '') + 'resent as attempt ' + attempt } });
  const body = String(f.Body || '').replace(/^Subject: [^\\n]*\\n\\n/, '');
  const m = outMessage({ prefix: 'RT', workflow: f.Workflow, purpose: f.Purpose || 'Operational', key: f['Dedupe Key'] + ':retry:' + attempt, jobId: (f.Job || [])[0], contactId: (f.Contact || [])[0],
    demo: f['Demo Data'], channel: f.Channel, to: f.To, subject: null, body: body, onSuccess: forward(JSON.parse(f['On Success'] || '[]')) });
  m.fields['Retry Of'] = r.ref;
  sends.push(m);
});
return [{ json: { sends: sends, logs: [], updates: updates, summary: summary } }];`);
const summary = code('Monitor Summary', `
if ($('Write Updates').isExecuted) $('Write Updates').all().forEach((i) => records(i.json, 'write updates'));
const p = $('Plan Retries').first().json;
const o = $('Record Results').first().json.outcome;
return [{ json: Object.assign({ ok: true, ran_at: iso(NOW), mode: CFG.messaging.mode, alerts_raised: $('Operator Message').first().json.raised }, p.summary,
  { resent: o.sent, resend_failed: o.failed, resend_unknown: o.unknown }) }];`);
const send = sendPipeline('Plan Retries', summary);

let w = workflow('roofops-lite-monitor', '[Lite] Monitor')
  .add(failed).to(failureAlert).to(alertKeys)
  .add(every).to(findProblems)
  .add(manual).to(findProblems)
  .add(findProblems).to(contactFormula).to(findContacts).to(findRetryJobs).to(findResends).to(findJobs).to(planHealth).to(alertKeys)
  .add(alertKeys).to(anyKeys.onTrue(findAlerts.to(newAlerts)).onFalse(newAlerts))
  .add(newAlerts).to(anyNew.onTrue(saveAlerts.to(operatorMessage)).onFalse(operatorMessage))
  .add(operatorMessage).to(notify.onTrue(alertOperator.to(retryChecks)).onFalse(retryChecks));
if (TWILIO) {
  const anyChecks = OK_IF('Checks To Run?', '{{ $json.none !== true }}');
  const checkDelivery = twilioCall('Check Delivery', 'GET', expr('{{ $json.checkUrl }}'));
  w = w.add(retryChecks).to(anyChecks.onTrue(checkDelivery.to(planRetries)).onFalse(planRetries));
} else w = w.add(retryChecks).to(planRetries);
w = w.add(planRetries).to(send.chain);
for (const [from, to] of send.links) w = w.add(from).to(to);
// Liveness (master plan Task L5): every scheduled run also pings monitoring.heartbeatUrl, so an uptime service alerts
// when the pings stop (n8n down, Monitor unpublished). Run Now does not ping, and a ping that fails never stops Monitor.
if (CONFIG.monitoring.heartbeatUrl) {
  const heartbeat = node({ type: 'n8n-nodes-base.httpRequest', version: 4.5, config: { name: 'Heartbeat', onError: 'continueRegularOutput',
    parameters: { method: 'GET', url: CONFIG.monitoring.heartbeatUrl, options: { timeout: 10000, response: { response: { fullResponse: true, neverError: true } } } } },
  output: [{ statusCode: 200, body: 'OK' }] });
  w = w.add(every).to(heartbeat);
}
export default w;
