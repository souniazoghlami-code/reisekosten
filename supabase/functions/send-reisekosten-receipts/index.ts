import { createClient } from 'npm:@supabase/supabase-js@2.112.1';
import { timingSafeEqual } from 'node:crypto';

type Summary = {
  month: string;
  total: number;
  trips: { destination: string; status: string; amount: number; date: string }[];
};

const appUrl = 'https://reisekosten-theta.vercel.app/';
const currency = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
const statusLabels: Record<string, string> = {
  pending: 'Zur Genehmigung',
  approved: 'Genehmigt',
  rejected: 'Zur Korrektur zurückgegeben',
  draft: 'In Bearbeitung',
};
const dateLabel = (iso: string) => iso.split('-').reverse().join('.');

function mailContent(summary?: Summary) {
  if (!summary) {
    return {
      subject: 'LADE.ZEIT Reisekosten · Eingang bestätigt',
      text: 'Eine Reisekostenabrechnung ist eingegangen. Du kannst den Stand in der LADE.ZEIT Reisekosten-App einsehen.\n' + appUrl,
    };
  }
  const month = new Intl.DateTimeFormat('de-DE', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(summary.month + '-01T00:00:00Z'));
  const details = summary.trips.map(trip => {
    const destination = trip.destination.replace(/[\r\n]+/g, ' ');
    return [dateLabel(trip.date), destination, statusLabels[trip.status] || 'Status in der App', currency.format(trip.amount)].join(' · ');
  });
  return {
    subject: 'LADE.ZEIT Reisekosten · Monatsübersicht ' + month,
    text: [
      'Deine eingereichten Reisekosten für ' + month,
      '',
      ...(details.length ? details : ['Für diesen Monat liegt keine eingereichte Reisekostenabrechnung vor.']),
      '',
      'Insgesamt eingereicht: ' + currency.format(summary.total),
      'Den aktuellen Stand findest du in der Reisekosten-App.',
      appUrl,
    ].join('\n'),
  };
}

Deno.serve(async request => {
  const schedulerSecret = Deno.env.get('REISEKOSTEN_SCHEDULER_SECRET');
  const presented = new TextEncoder().encode(request.headers.get('x-reisekosten-scheduler') || '');
  const expected = new TextEncoder().encode(schedulerSecret || '');
  if (request.method !== 'POST' || expected.length < 32 || expected.length !== presented.length ||
      !timingSafeEqual(expected, presented)) {
    return new Response(null, { status: 401 });
  }

  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const resendKey = Deno.env.get('RESEND_API_KEY');
  const sender = Deno.env.get('REISEKOSTEN_MAIL_FROM');
  if (!url || !serviceKey || !resendKey || !sender) return new Response(null, { status: 503 });

  const db = createClient(url, serviceKey, { auth: { persistSession: false } });
  const firstMonth = Deno.env.get('REISEKOSTEN_MONTHLY_START');
  let summaryFailed = false;
  if (firstMonth && /^\d{4}-(0[1-9]|1[0-2])$/.test(firstMonth)) {
    const monthly = await db.rpc('reisekosten_queue_monthly_mail', { first_month: firstMonth + '-01' });
    summaryFailed = Boolean(monthly.error);
  } else if (firstMonth) {
    summaryFailed = true;
  }
  const { data: messages, error } = await db.rpc('reisekosten_claim_mail');
  if (error) return new Response(null, { status: 503 });

  let sent = 0;
  await Promise.all(messages.map(async message => {
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: 'Bearer ' + resendKey,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'ladezeit-reisekosten-' + message.id,
        },
        body: JSON.stringify({
          from: sender,
          to: [message.recipient],
          ...mailContent(message.summary),
        }),
      });
      if (!response.ok) return;
      const { error: updateError } = await db.from('reisekosten_mail')
        .update({ delivered_at: new Date().toISOString() }).eq('id', message.id);
      if (!updateError) sent++;
    } catch { /* The lease expires and the scheduler retries. */ }
  }));
  return Response.json({ claimed: messages.length, sent, summaryFailed }, { status: sent === messages.length && !summaryFailed ? 200 : 503 });
});
