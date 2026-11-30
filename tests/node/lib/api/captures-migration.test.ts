import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MIGRATION_PATH = join(
  process.cwd(),
  'supabase/migrations/20261204120000_capture_inbox.sql'
);

const sql = readFileSync(MIGRATION_PATH, 'utf8');

const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
const normalized = normalize(sql);

describe('capture inbox migration contract (T5, #150)', () => {
  it('declares the private captures bucket with a size limit and image/audio mime types', () => {
    expect(normalized).toContain('INSERT INTO storage.buckets');
    expect(normalized).toMatch(/'captures',\s*'captures',\s*false/);
    expect(normalized).toContain('file_size_limit');
    expect(normalized).toContain('allowed_mime_types');
  });

  it('keeps storage objects readable, insertable and deletable only by their owner', () => {
    expect(normalized).toContain('Capture objects are readable by their owner');
    expect(normalized).toContain(
      'Capture objects are insertable by their owner'
    );
    expect(normalized).toContain(
      'Capture objects are deletable by their owner'
    );
    expect(sql.match(/auth\.uid\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
  });

  it('creates the capture_inbox table with owner scoping and the source/kind/status domains', () => {
    expect(normalized).toContain(
      'CREATE TABLE IF NOT EXISTS public.capture_inbox'
    );
    expect(normalized).toContain(
      "CHECK (source IN ('terminal', 'gmail', 'share'))"
    );
    expect(normalized).toContain("CHECK (kind IN ('image', 'audio', 'text'))");
    expect(normalized).toContain(
      "CHECK (status IN ('received', 'extracted', 'failed', 'confirmed'))"
    );
    expect(normalized).toMatch(
      /user_id uuid not null references auth\.users\(id\) on delete cascade/i
    );
  });

  it('quotes media only through storage_path so no binary lives in the table', () => {
    expect(normalized).toContain('capture_inbox_media_storage');
    expect(normalized).toMatch(/storage_path text/);
    expect(normalized).not.toMatch(/\bbytea\b/i);
  });

  it('enables row level security and scopes every policy to the owner', () => {
    expect(normalized).toContain(
      'ALTER TABLE public.capture_inbox ENABLE ROW LEVEL SECURITY'
    );
    expect(normalized).toContain('Users can view own captures');
    expect(normalized).toContain('Users can insert own captures');
    expect(normalized).toContain('Users can update own captures');
    expect(normalized).toContain('Users can delete own captures');
    expect(normalized).toMatch(
      /WITH CHECK \(\(select auth\.uid\(\)\) = user_id\)/
    );
  });

  it('indexes the queries the inbox actually runs', () => {
    expect(normalized).toContain('idx_capture_inbox_user_created');
    expect(normalized).toContain('idx_capture_inbox_user_status');
    expect(normalized).toContain('idx_capture_inbox_pending_item');
  });

  it('links the capture to the pending item it produced', () => {
    expect(normalized).toMatch(
      /pending_item_id uuid \s*references public\.pending_items/i
    );
    expect(normalized).toContain('public.pending_items');
  });
});
