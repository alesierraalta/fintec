import type { Metadata } from 'next';
import { requireAuthenticatedUser } from '@/app/_lib/require-authenticated-user';
import CapturesPageClient from './captures-page-client';

/**
 * `/capturas` — the confirmation screen the phone share target redirects to.
 *
 * The share route (`app/share/route.ts`) answers a 303 to this path, so a
 * screenshot shared from the gallery lands here with its proposed movements
 * ready to confirm in one tap. Auth is the normal session; the client surface
 * reads the inbox through the browser client, so RLS still scopes every row to
 * `auth.uid()`.
 */

export const metadata: Metadata = {
  title: 'Capturas | FinTec',
  description:
    'Capturas, audios y notas que llegan desde el teléfono, Gmail o la terminal, listas para confirmar.',
};

export default async function CapturesPage() {
  await requireAuthenticatedUser();

  return <CapturesPageClient />;
}
