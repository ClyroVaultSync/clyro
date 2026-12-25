'use client';

import React from 'react';
import { usePathname, useRouter } from 'next/navigation';
import GooeyNav from './GooeyNav';
import MetallicPaint from './MetallicPaint';

const NAV_ITEMS = [
  { label: 'Home', href: '/' },
  {
    label: (
      <>
        {/* Left out on phones, where the full name doesn't fit next to the others. */}
        <span className="hidden sm:inline">Password </span>Generator
      </>
    ),
    href: '/password-generator'
  },
  { label: 'Dashboard', href: '/dashboard' }
];

export default function Header() {
  const pathname = usePathname();
  const router = useRouter();
  // A section's subpages (e.g. /dashboard/setup/local) highlight that section.
  const activeIndex = NAV_ITEMS.findIndex(item =>
    item.href === '/' ? pathname === '/' : pathname === item.href || pathname.startsWith(`${item.href}/`)
  );

  return (
    // Clipped sideways because the navigation's particles fly past the edge of a phone's screen.
    <header className="relative z-50 grid grid-cols-[1fr_auto] items-center overflow-x-clip px-4 py-4 sm:grid-cols-[1fr_auto_1fr] sm:px-6">
      <div className="h-10 w-10">
        <MetallicPaint imageSrc="/monogram.svg" />
      </div>
      <GooeyNav
        items={NAV_ITEMS}
        initialActiveIndex={Math.max(activeIndex, 0)}
        onNavigate={router.push}
      />
      <div className="hidden sm:block" />
    </header>
  );
}
