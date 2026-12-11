'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useLive } from './useLive';

const ITEMS = [
  { href: '/dashboard', label: 'Dashboard' },
  { href: '/orders', label: 'Orders' },
  { href: '/accounts', label: 'Accounts' },
  { href: '/funding', label: 'Funding' },
  { href: '/vps', label: 'VPS' },
  { href: '/clients', label: 'Clients' },
  { href: '/settings', label: 'Settings' },
];

export function SideNav() {
  const path = usePathname();
  // Live count of orders that need attention — drives the red badge on the Orders item.
  const { data: attention } = useLive<number>('dd_ops_attention_count', undefined, 0, '', 30000);
  return (
    <nav aria-label="Console" className="-mx-3 flex flex-row gap-1 overflow-x-auto px-3 [scrollbar-width:none] md:mx-0 md:flex-col md:overflow-visible md:px-0 [&::-webkit-scrollbar]:hidden">
      {ITEMS.map((item) => {
        const active = path === item.href || path.startsWith(item.href + '/');
        const attn = item.href === '/orders' ? Number(attention) || 0 : 0;
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? 'page' : undefined}
            className={`flex min-h-[40px] shrink-0 items-center rounded-lg px-3 font-mono text-[14px] no-underline md:min-h-[44px] md:px-3.5 ${
              active ? 'bg-raised text-strong' : 'text-muted hover:bg-raised/60 hover:text-strong'
            }`}
          >
            <span aria-hidden="true" className={`mr-2 inline-block h-1.5 w-1.5 rounded-full md:mr-2.5 ${active ? 'bg-accent' : 'hidden bg-transparent md:inline-block'}`} />
            {item.label.toLowerCase()}
            {attn > 0 ? (
              <span
                className="ml-2 inline-flex min-w-[18px] items-center justify-center rounded-full px-1.5 text-[11px] font-bold leading-[18px] text-white"
                style={{ background: '#dc2626' }}
                title={`${attn} order${attn === 1 ? '' : 's'} need attention`}
                aria-label={`${attn} orders need attention`}
              >
                {attn}
              </span>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}
