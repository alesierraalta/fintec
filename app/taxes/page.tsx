import type { Metadata } from 'next';
import { MainLayout } from '@/components/layout/main-layout';
import { requireAuthenticatedUser } from '@/app/_lib/require-authenticated-user';
import { TaxesPageClient } from '@/components/taxes/taxes-page-client';

export const metadata: Metadata = {
  title: 'Impuestos | FinTec',
  description:
    'Cuánto te cobraron en impuestos y comisiones bancarias por año, y una estimación del IGTF de tus pagos en divisas.',
};

export default async function TaxesPage() {
  await requireAuthenticatedUser();

  return (
    <MainLayout>
      <TaxesPageClient />
    </MainLayout>
  );
}
