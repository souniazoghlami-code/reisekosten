import { createClient } from 'npm:@supabase/supabase-js@2.112.1';
import { timingSafeEqual } from 'node:crypto';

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
          subject: 'LADE.ZEIT Reisekosten · Eingang bestätigt',
          text: 'Eine Reisekostenabrechnung ist eingegangen. Du kannst den Stand in der LADE.ZEIT Reisekosten-App einsehen.',
        }),
      });
      if (!response.ok) return;
      const { error: updateError } = await db.from('reisekosten_mail')
        .update({ delivered_at: new Date().toISOString() }).eq('id', message.id);
      if (!updateError) sent++;
    } catch { /* The lease expires and the scheduler retries. */ }
  }));
  return Response.json({ claimed: messages.length, sent }, { status: sent === messages.length ? 200 : 503 });
});
