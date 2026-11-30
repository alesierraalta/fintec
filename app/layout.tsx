import type { Metadata } from 'next';
import { Inter } from 'next/font/google';
import { Toaster } from 'sonner';
import { Analytics } from '@vercel/analytics/next';
import { SpeedInsights } from '@vercel/speed-insights/next';
import { RouteAwareProviders } from './route-aware-providers';
import { NativeBackNavigation } from '@/components/providers/native-back-navigation';
import { AppNavigationProvider } from '@/components/providers/app-navigation-provider';
import { ServiceWorkerRegistration } from './service-worker-registration';
import { getAdminVisibility } from '@/lib/admin/guard';
import './globals.css';

const inter = Inter({
  subsets: ['latin'],
  display: 'swap',
});

export const metadata: Metadata = {
  // The share target lives in this manifest: without the link the phone never
  // fetches it and "share to FinTec" does not exist.
  manifest: '/manifest.json',
  metadataBase: new URL(
    process.env.NEXT_PUBLIC_APP_URL || 'https://fintec.vercel.app'
  ),
  title: 'FinTec - Tu Plataforma de Finanzas Personales',
  description:
    'Gestiona tus finanzas de forma inteligente y moderna. Control de gastos, presupuestos, inversiones, metas de ahorro y más.',
  keywords:
    'finanzas personales, presupuesto, gastos, ingresos, ahorro, fintec, fintech, inversiones',
  authors: [{ name: 'FinTec App' }],
  other: {
    'theme-color': '#000000',
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'FinTec',
  },
  formatDetection: {
    telephone: false,
  },
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover', // For iOS safe areas
  interactiveWidget: 'resizes-visual', // Ajusta viewport cuando aparece el teclado
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const isAdmin = await getAdminVisibility();
  return (
    <html lang="es" suppressHydrationWarning>
      <head></head>
      <body className={`${inter.className} overflow-x-hidden`}>
        <AppNavigationProvider>
          <NativeBackNavigation>
            <RouteAwareProviders isAdmin={isAdmin}>
              <div
                id="root"
                className="h-dynamic-screen w-full overflow-x-hidden"
              >
                {children}
              </div>
            </RouteAwareProviders>
          </NativeBackNavigation>
        </AppNavigationProvider>
        <Analytics />
        <SpeedInsights />
        <Toaster position="top-right" richColors />
        <ServiceWorkerRegistration />
        <div id="modal-root" />
      </body>
    </html>
  );
}
