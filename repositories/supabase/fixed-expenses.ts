import type { SupabaseClient } from '@supabase/supabase-js';

// The service role bypasses RLS, so every query below names the owner.

const TABLE = 'fixed_expenses';
const COLUMNS =
  'id, name, cadence, amount_base_minor, category_id, match_texts, note, active';

export const FIXED_EXPENSE_CADENCES = [
  'monthly',
  'yearly',
  'occasional',
] as const;
export type FixedExpenseCadence = (typeof FIXED_EXPENSE_CADENCES)[number];

export interface FixedExpenseInput {
  name: string;
  cadence: FixedExpenseCadence;
  amountBaseMinor: number;
  categoryId: string | null;
  matchTexts: string[];
  note: string | null;
  active: boolean;
}

export interface FixedExpense extends FixedExpenseInput {
  id: string;
}

interface FixedExpenseRow {
  id: string;
  name: string;
  cadence: FixedExpenseCadence;
  amount_base_minor: number;
  category_id: string | null;
  match_texts: string[];
  note: string | null;
  active: boolean;
}

function fromRow(row: FixedExpenseRow): FixedExpense {
  return {
    id: row.id,
    name: row.name,
    cadence: row.cadence,
    amountBaseMinor: Number(row.amount_base_minor),
    categoryId: row.category_id,
    matchTexts: row.match_texts,
    note: row.note,
    active: row.active,
  };
}

function toRow(input: Partial<FixedExpenseInput>): Partial<FixedExpenseRow> {
  const row: Partial<FixedExpenseRow> = {};
  if (input.name !== undefined) row.name = input.name;
  if (input.cadence !== undefined) row.cadence = input.cadence;
  if (input.amountBaseMinor !== undefined) {
    row.amount_base_minor = input.amountBaseMinor;
  }
  if (input.categoryId !== undefined) row.category_id = input.categoryId;
  if (input.matchTexts !== undefined) row.match_texts = input.matchTexts;
  if (input.note !== undefined) row.note = input.note;
  if (input.active !== undefined) row.active = input.active;
  return row;
}

/** Every entry of the owner, inactive ones included, in creation order. */
export async function listFixedExpenses(
  supabase: SupabaseClient,
  userId: string
): Promise<FixedExpense[]> {
  const { data, error } = await supabase
    .from(TABLE)
    .select(COLUMNS)
    .eq('user_id', userId)
    .order('created_at')
    .order('id');

  if (error) {
    throw new Error(`Could not load the fixed expenses: ${error.message}`);
  }
  return (data as FixedExpenseRow[]).map(fromRow);
}

export async function createFixedExpense(
  supabase: SupabaseClient,
  userId: string,
  input: FixedExpenseInput
): Promise<FixedExpense> {
  const { data, error } = await supabase
    .from(TABLE)
    .insert({ ...toRow(input), user_id: userId })
    .select(COLUMNS)
    .single();

  if (error) {
    throw new Error(`Could not create the fixed expense: ${error.message}`);
  }
  return fromRow(data as FixedExpenseRow);
}

export async function updateFixedExpense(
  supabase: SupabaseClient,
  userId: string,
  id: string,
  changes: Partial<FixedExpenseInput>
): Promise<FixedExpense> {
  const { data, error } = await supabase
    .from(TABLE)
    .update({ ...toRow(changes), updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('user_id', userId)
    .select(COLUMNS)
    .single();

  if (error) {
    throw new Error(`Could not update the fixed expense: ${error.message}`);
  }
  return fromRow(data as FixedExpenseRow);
}
