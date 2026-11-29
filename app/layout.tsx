import type { Metadata } from 'next';
import { Plus_Jakarta_Sans, Inter } from 'next/font/google';
import './globals.css';
import HeaderNav from './components/HeaderNav';
import { SiteFooter } from './components/SiteFooter';
import { AuthProvider } from './context/AuthContext';
import { LocaleProvider } from './context/LocaleContext';

const plusJakartaSans = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700', '800'],
  display: 'swap',
  variable: '--font-jakarta',
});

const inter = Inter({
  subsets: ['latin'],
  weight: ['300', '400', '500', '600', '700'],
  display: 'swap',
  variable: '--font-inter',
});

export const metadata: Metadata = {
  metadataBase: new URL('https://pndigi.site'),
  title: 'POOLNET | AI Multi-Rail Trading & SocialFi Launchpad on Base',
  description:
    'Claim your Free-Mint Genesis Pioneer SBT (10,000 cap, +200 Welcome Credits). Fair-launch bonding curves, 0x v2 + Bankr + Binance multi-rail AI execution, and GoPlus anti-honeypot guards on pndigi.site.',
  openGraph: {
    type: 'website',
    siteName: 'POOLNET',
    url: 'https://pndigi.site',
    title: 'POOLNET | Free-Mint Genesis Pioneer SBT & AI Trading on Base',
    description:
      'Claim your Free-Mint Genesis Pioneer SBT (+200 Credits & +50 cr/invite). 100% Non-Custodial AI Trading, Bonding Curve Launchpad, and Prop Trading Cup.',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'POOLNET | Free-Mint Genesis Pioneer SBT (10,000 Cap)',
    description:
      '100% Non-Custodial AI Multi-Rail Trading & Fair-Launch Launchpad on Base. Claim your Genesis SBT free (+200 Welcome Credits).',
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={`${plusJakartaSans.variable} ${inter.variable}`}>
      <body>
        <LocaleProvider>
          <AuthProvider>
            <HeaderNav />
            <main>
              {children}
            </main>
            <SiteFooter />
          </AuthProvider>
        </LocaleProvider>
      </body>
    </html>
  );
}



