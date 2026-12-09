import { createClient } from '@supabase/supabase-js';

export const supabase = createClient(
  import.meta.env.VITE_SUPABASE_URL,
  import.meta.env.VITE_SUPABASE_ANON_KEY,
);

export const storage = {
  async list() {
    const trips = [];
    for (let offset = 0; ; offset += 500) {
      const { data, error } = await supabase.from('reisekosten_trips')
        .select('data,revision').order('id').range(offset, offset + 499);
      if (error) throw error;
      trips.push(...data.map(row => ({ ...row.data, revision: row.revision })));
      if (data.length < 500) return trips;
    }
  },

  async save(previous, next) {
    const before = new Map(previous.map(trip => [trip.id, trip]));
    const changes = [];
    for (const trip of next) {
      const old = before.get(trip.id);
      before.delete(trip.id);
      if (old === trip) continue;
      const { revision, ...data } = trip;
      changes.push({ id: trip.id, revision: old?.revision ?? null, data });
    }
    for (const trip of before.values()) {
      changes.push({ id: trip.id, revision: trip.revision, data: null });
    }
    if (!changes.length) return next;
    const { error } = await supabase.rpc('reisekosten_save', { changes });
    if (error) throw error;
    const revisions = new Map(changes.map(change => [change.id, (change.revision ?? 0) + 1]));
    return next.map(trip => revisions.has(trip.id) ? { ...trip, revision: revisions.get(trip.id) } : trip);
  },

  async profiles() {
    const { data, error } = await supabase.from('reisekosten_profiles')
      .select('email,name,administrator,active').order('name');
    if (error) throw error;
    return data;
  },

  async addEmployee(email, name) {
    const { error } = await supabase.rpc('reisekosten_add_employee', { employee_email: email, employee_name: name });
    if (error) throw error;
  },
};

export const receiptStorage = {
  async upload(expenseId, blob) {
    const { data, error: authError } = await supabase.auth.getUser();
    if (authError) throw authError;
    const extension = blob.type === 'application/pdf' ? 'pdf' : 'jpg';
    const filePath = data.user.id + '/' + expenseId + '.' + extension;
    const { error } = await supabase.storage.from('reisekosten-belege').upload(filePath, blob, {
      contentType: blob.type,
      upsert: false,
    });
    if (error) throw error;
    return filePath;
  },

  async downloadBlob(reference) {
    const path = /\.(jpg|pdf)$/i.test(reference) ? reference : reference + '.jpg';
    const bucket = path.includes('/') ? 'reisekosten-belege' : 'receipts';
    const { data, error } = await supabase.storage.from(bucket).download(path);
    if (error) throw error;
    return data;
  },

  async download(reference) {
    return URL.createObjectURL(await this.downloadBlob(reference));
  },
};
